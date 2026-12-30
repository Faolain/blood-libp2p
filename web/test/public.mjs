// Chrome trusts a temporary CA in a disposable NSS database. No global trust
// changes, TLS exceptions, browser security switches or private DHT mode.
import { withPages } from './pages.mjs'
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { createServer } from 'node:tls'
import { connect } from 'node:net'
import { once } from 'node:events'
import assert from 'node:assert/strict'
import { createLibp2p, webSockets, noise, yamux, identify, ping, kadDHT, multiaddr } from './reference.js'

const dir = mkdtempSync('/tmp/browser-trust-')
const run = (cmd, args) => execFileSync(cmd, args.split(' '), { cwd: dir, stdio: 'pipe' })
const protocol = '/test/kad/1.0.0'
const peers = []
const server = async () => {
  const node = await createLibp2p({
    addresses: { listen: ['/ip4/127.0.0.1/tcp/0/ws'] },
    transports: [webSockets()], connectionEncrypters: [noise()], streamMuxers: [yamux()],
    services: {
      identify: identify(), ping: ping(),
      dht: kadDHT({ protocol, clientMode: false, peerInfoMapper: peer => {
        const remote = peers.find(p => p.node.peerId.equals(peer.id))
        return remote ? { ...peer, multiaddrs: [multiaddr(remote.name)] } : peer
      } })
    }
  })
  const local = node.getMultiaddrs()[0]
  const endpoint = { node, local, hits: 0 }
  const proxy = createServer({ key: readFileSync(dir + '/key'), cert: readFileSync(dir + '/cert') }, client => {
    endpoint.hits++
    const backend = connect(Number(local.getComponents()[1].value), '127.0.0.1')
    client.on('error', () => backend.destroy()).on('close', () => backend.destroy())
    backend.on('error', () => client.destroy()).on('close', () => client.destroy())
    client.pipe(backend).pipe(client)
  })
  proxy.listen(0, '127.0.0.1')
  await once(proxy, 'listening')
  endpoint.name = '/dns4/node.test/tcp/' + proxy.address().port + '/wss'
  endpoint.proxy = proxy
  peers.push(endpoint)
  return endpoint
}
try {
  run('openssl', 'req -new -x509 -nodes -newkey rsa:2048 -subj /CN=BrowserTestCA -days 1 -keyout root.key -out root.pem')
  run('openssl', 'req -new -nodes -newkey rsa:2048 -subj /CN=node.test -addext subjectAltName=DNS:node.test -keyout key -out csr')
  run('openssl', 'x509 -req -in csr -CA root.pem -CAkey root.key -CAcreateserial -days 1 -copy_extensions copy -out cert')
  for (const suffix of ['/.pki/nssdb', '/.local/share/pki/nssdb']) {
    mkdirSync(dir + suffix, { recursive: true })
    run('certutil', '-N --empty-password -d sql:' + dir + suffix)
    run('certutil', '-A -n BrowserTestCA -t C,, -i root.pem -d sql:' + dir + suffix)
  }
  const seed = await server()
  const next = await server()
  await seed.node.dial(next.local)
  for (let i = 0; i < 100 && !seed.node.services.dht.routingTable.size; i++) await new Promise(resolve => setTimeout(resolve, 50))
  assert.ok(seed.node.services.dht.routingTable.size)
  await withPages(async (_, open) => {
    const page = await open()
    const results = await page.evaluate(async ([addr, protocol]) => {
      const api = await import('/index.js')
      const node = await api.createLibp2p({ transports: [api.webSockets()], services: {
        identify: api.identify(), ping: api.ping(), dht: api.kadDHT({ protocol })
      } })
      const opts = { signal: AbortSignal.timeout(12000) }
      try {
        for (const host of ['/ip4/127.0.0.1', '/ip4/10.0.0.1', '/ip6/::1', '/ip4/169.254.1.1', '/ip4/203.0.113.1', '/dns4/node.test']) {
          const bad = host + '/tcp/1234/' + (host.startsWith('/dns') ? 'ws' : 'wss')
          const denied = await node.dial(api.multiaddr(bad), opts).then(() => false, err => err.name === 'DialDeniedError')
          if (!denied) throw Error('Did not deny ' + bad)
        }
        const c = await node.dial(api.multiaddr(addr), opts)
        await node.services.identify.identify(c, opts)
        const found = []
        for await (const p of node.peerRouting.getClosestPeers(node.peerId.toMultihash().bytes, opts)) found.push(String(p.id))
        return found
      } finally { await node.stop() }
    }, [seed.name + '/p2p/' + seed.node.peerId, protocol])
    if (process.env.VERBOSE) console.log(results, seed.hits, next.hits, String(next.node.peerId))
    assert.ok(next.hits > 0, 'second WSS endpoint never dialed')
    assert.ok(results.includes(String(next.node.peerId)), 'second peer did not answer the lookup')
    const before = next.hits
    const rejected = await page.evaluate(async ([seed, protocol]) => {
      const api = await import('/index.js')
      const checked = []
      const node = await api.createLibp2p({
        transports: [api.webSockets()], services: { identify: api.identify(), ping: api.ping(), dht: api.kadDHT({ protocol }) },
        connectionGater: { async denyDialPeer (peer) {
          await Promise.resolve()
          checked.push(String(peer))
          return !seed.endsWith('/p2p/' + peer)
        } }
      })
      try {
        const opts = { signal: AbortSignal.timeout(12000) }
        const c = await node.dial(api.multiaddr(seed), opts)
        await node.services.identify.identify(c, opts)
        for await (const p of node.peerRouting.getClosestPeers(node.peerId.toMultihash().bytes, opts)) {
          if (!c.remotePeer.equals(p.id)) throw Error('Rejected peer answered')
        }
        return checked
      } finally { await node.stop() }
    }, [seed.name + '/p2p/' + seed.node.peerId, protocol])
    assert.ok(rejected.includes(String(next.node.peerId)), 'missing gate on discovered peer')
    assert.equal(next.hits, before, 'rejected peer still received a connection')
    console.log('Trusted DNS WSS, 6 refusals, second-hop DHT and async discovered-peer refusal PASS')
  }, { env: { ...process.env, HOME: dir }, args: ['--host-resolver-rules=MAP node.test 127.0.0.1', '--no-proxy-server'] })
} finally {
  for (const { node, proxy } of peers) { proxy.close(); await node.stop() }
  rmSync(dir, { recursive: true })
}
