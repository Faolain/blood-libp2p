// DCUtR and AutoNAT in a page, as far as they can work there: the same page with js-libp2p and with ours.
// Both leave private addresses alone, so this needs an address of this machine that counts as public: PUBLIC_IP, or
// `sudo ip addr add 5.5.5.5/32 dev lo`.
import { withPages } from './pages.mjs'
import * as js from './reference.js'
import { circuitRelayServer } from '@libp2p/circuit-relay-v2'
import assert from 'node:assert/strict'
import { networkInterfaces } from 'node:os'

const at = process.env.PUBLIC_IP ?? '5.5.5.5'
if (!Object.values(networkInterfaces()).flat().some(a => a.address === at)) {
  console.error('No public address ' + at + ' on this machine')
  process.exit(1)
}
let port = 20000 + Math.floor(Math.random() * 20000)
// js-libp2p announces a public address only if it is told to, or once AutoNAT has confirmed it.
const make = (ip, services, listen = [`/ip4/${ip}/tcp/${port++}/ws`]) => js.createLibp2p({
  addresses: { listen, announce: listen }, transports: [js.webSockets(), js.circuitRelayTransport()], connectionEncrypters: [js.noise()], streamMuxers: [js.yamux()],
  connectionManager: { reconnectRetries: 0 }, connectionGater: { denyDialMultiaddr: () => false }, services: { identify: js.identify(), ping: js.ping(), ...services }
})
const wait = async (ok, ms = 15000) => {
  for (let i = 0; i < ms / 50; i++) { if (await ok()) return true; await new Promise(resolve => setTimeout(resolve, 50)) }
  return false
}

const field = (n, data) => [n << 3 | 2, data.length, ...data]
const numbers = []
/** Sends a message behind its length, and answers with all that comes until the other side ends. */
async function exchange (stream, message) {
  const got = []
  stream.send(Uint8Array.of(message.length, ...message))
  for await (const part of stream) got.push(...part.subarray())
  await stream.close()
  return got
}

async function start ([module, listen, services]) {
  const api = await import(module)
  globalThis.node = await api.createLibp2p({
    addresses: { listen }, connectionGater: { denyDialMultiaddr: () => false }, connectionManager: { reconnectRetries: 0 },
    transports: [api.webSockets(), api.circuitRelayTransport()], connectionEncrypters: [api.noise()], streamMuxers: [api.yamux()],
    services: { identify: api.identify(), ...Object.fromEntries(services.map(name => [name, api[name]()])) }
  })
  return String(node.peerId)
}
const paths = page => page.evaluate(() => node.getConnections().map(c => [String(c.remotePeer), String(c.remoteAddr).includes('/p2p-circuit'), c.direction]))

await withPages(async (browser, open) => {
  for (const module of ['/reference.js', '/index.js']) {
    // A caller with a public address comes through a relay. The page dials it directly, and the relayed connection goes.
    const relay = await make('127.0.0.1', { relay: circuitRelayServer() })
    for (const place of [at, '127.0.0.1']) {
      const caller = await make(place, { dcutr: js.dcutr() })
      const page = await open()
      const id = await page.evaluate(start, [module, [relay.getMultiaddrs()[0] + '/p2p-circuit'], ['dcutr', 'ping']])
      await caller.dial(js.multiaddr(relay.getMultiaddrs()[0] + '/p2p-circuit/p2p/' + id))
      const mine = async () => (await paths(page)).filter(([peer]) => peer === String(caller.peerId))
      const direct = async () => { const all = await mine(); return all.length === 1 && !all[0][1] && all[0][2] === 'outbound' }
      const done = await wait(direct, place === at ? 20000 : 4000)
      assert.equal(done, place === at, module + ' ' + place + ' ' + JSON.stringify(await mine()))
      if (done) assert.ok(await caller.services.ping.ping(js.peerIdFromString(id)) >= 0)
      await page.close()
      await caller.stop()
    }
    const relayed = relay.getMultiaddrs()[0]
    console.log('PASS', browser, module, 'DCUtR dials the caller directly')

    // A node that asks whether it can be reached gets the page to dial it, and hears that it can. js-libp2p takes the
    // connection there is for the dial and closes it before it has answered. The page itself has no address that anybody
    // could dial, so ours asks nobody, while js-libp2p asks about the port that its own WebSocket comes from.
    let asked = 0
    const asker = await make(at, {})
    await asker.handle('/libp2p/autonat/1.0.0', async stream => { asked++; await stream.close() })
    await asker.handle('/libp2p/autonat/2/dial-back', async stream => {
      const [size, tag, ...nonce] = await exchange(stream, [])
      numbers.push([size, tag, ...nonce])
    })
    const page = await open()
    const id = js.peerIdFromString(await page.evaluate(start, [module, [relayed + '/p2p-circuit'], ['autoNAT', 'ping']]))
    await page.evaluate(async addr => { await node.dial((await import('/index.js')).multiaddr(addr)) }, String(asker.getMultiaddrs()[0]))
    const mine = () => asker.getConnections().find(c => c.remotePeer.equals(id))
    assert.ok(await wait(async () => (await asker.peerStore.get(id).catch(() => null))?.protocols.includes('/libp2p/autonat/1.0.0')))
    let dials = 0
    asker.addEventListener('connection:open', () => dials++)
    const addr = asker.getMultiaddrs()[0].decapsulate('/p2p').bytes
    const open1 = [8, 0, ...field(2, field(1, [...field(1, asker.peerId.toMultihash().bytes), ...field(2, addr)]))]
    const [, ...answer] = await exchange(await mine().newStream('/libp2p/autonat/1.0.0'), open1)
    if (module === '/reference.js') console.log('SEEN', browser, module, 'AutoNAT v1 answers', answer, 'after', dials, 'new connections, and the connection is lost:', await wait(() => !mine(), 2000))
    else {
      // Type 1 is a DIAL_RESPONSE, and status 0 in it is OK, followed by the address.
      assert.deepEqual(answer, [8, 1, ...field(3, [8, 0, ...field(3, addr)])])
      assert.ok(await wait(() => dials > 0, 3000))
      console.log('PASS', browser, module, 'AutoNAT v1 dials back and says that it worked')
      const nonce = [1, 2, 3, 4, 5, 6, 7, 8]
      const [, ...told] = await exchange(await mine().newStream('/libp2p/autonat/2/dial-request'), field(1, [...field(1, addr), 17, ...nonce]))
      assert.deepEqual(numbers.splice(0), [[9, 9, ...nonce]])
      assert.deepEqual(told, field(2, [8, 200, 1, 24, 200, 1]))
      console.log('PASS', browser, module, 'AutoNAT v2 dials back and brings the number')
    }
    await new Promise(resolve => setTimeout(resolve, 3000))
    if (module === '/index.js') assert.equal(asked, 0)
    console.log(module === '/index.js' ? 'PASS' : 'SEEN', browser, module, 'the page asked about itself', asked, 'times')
    await page.close()
    await asker.stop()
    await relay.stop()
  }
})
