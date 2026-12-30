// Two js-libp2p peers behind one relay, which a page listens on. One sends far more than the limits into streams that the page doesn't
// read. The other one keeps its connection, its data and new streams, and the page keeps the relay.
import { networkInterfaces } from 'node:os'
import { withPages } from './pages.mjs'
import { circuitRelayServer, circuitRelayTransport } from '@libp2p/circuit-relay-v2'
import { webRTCDirect } from '@libp2p/webrtc'
import { multiaddr } from '@multiformats/multiaddr'
import { createLibp2p, noise, yamux, webSockets, identify } from './reference.js'

const MB = 1048576
const ip = Object.values(networkInterfaces()).flat().find(a => a.family === 'IPv4' && !a.internal).address
const listen = { ws: '/ip4/127.0.0.1/tcp/0/ws', direct: `/ip4/${ip}/udp/0/webrtc-direct` }
const common = { connectionEncrypters: [noise()], streamMuxers: [yamux()], connectionGater: { denyDialMultiaddr: () => false } }
// The peers reach the relay over a WebSocket, whatever the page takes.
const startRelay = kind => createLibp2p({
  ...common, addresses: { listen: [...new Set([listen.ws, listen[kind]])] }, transports: [webSockets(), webRTCDirect()],
  services: { identify: identify(), relay: circuitRelayServer({ reservations: { applyDefaultLimit: false } }) }
})
const startPeer = () => createLibp2p({ ...common, transports: [webSockets(), circuitRelayTransport()], services: { identify: identify() } })

async function start (relay) {
  const api = await import('/index.js')
  const node = globalThis.node = await api.createLibp2p({
    addresses: { listen: [relay + '/p2p-circuit'] }, transports: [api.webSockets(), api.webRTCDirect(), api.circuitRelayTransport()],
    connectionEncrypters: [api.noise()], streamMuxers: [api.yamux()], connectionGater: { denyDialMultiaddr: () => false },
    services: { identify: api.identify() }
  })
  globalThis.hoarded = []
  const opts = { maxInboundStreams: 1000 }
  for (let i = 0; i < 4; i++) {
    await node.handle('/hoard/' + i, stream => {
      stream.pause()
      hoarded.push(stream)
    }, opts)
  }
  await node.handle('/echo', async stream => {
    for await (const buf of stream) if (!stream.send(buf)) await stream.onDrain()
    await stream.close()
  }, opts)
  globalThis.first = node.getConnections().map(c => c.id)
  globalThis.ends = []
  node.addEventListener('connection:close', ({ detail }) => ends.push([String(detail.remoteAddr).includes('p2p-circuit') ? 'relayed' : 'relay', detail.status]))
  return String(node.peerId)
}

async function echo (conn, size, chunk = 65536) {
  const stream = await conn.newStream('/echo', { signal: AbortSignal.timeout(10000) })
  const send = (async () => {
    for (let sent = 0; sent < size; sent += chunk) if (!stream.send(new Uint8Array(chunk).fill(sent / chunk))) await stream.onDrain({ signal: AbortSignal.timeout(20000) })
    await stream.close()
  })()
  let got = 0
  for await (const buf of stream) {
    for (const b of buf.subarray()) if (b !== (Math.floor(got++ / chunk) & 255)) throw Error('Other data')
  }
  await send
  return got === size
}

// How the first peer sends: one stream, or more of them than the page's memory has room for at 256 KiB each, which is what they may send unread
const cases = [['one stream', 1, 48], ['400 streams', 400, 1]]
await withPages(async (browser, open) => {
  for (const kind of (process.env.KINDS ?? 'ws,direct').split(',')) for (const [name, count, size] of cases) {
    const nodes = []
    const page = await open()
    try {
      const relay = await startRelay(kind)
      nodes.push(relay)
      const addrs = relay.getMultiaddrs().map(String)
      const through = addrs.find(a => a.includes('/ws'))
      const id = await page.evaluate(start, kind === 'ws' ? through : addrs.find(a => a.includes('/webrtc-direct')))
      const [greedy, other] = await Promise.all([startPeer(), startPeer()])
      nodes.push(greedy, other)
      const target = multiaddr(through + '/p2p-circuit/p2p/' + id)
      const bad = await greedy.dial(target)
      const good = await other.dial(target)
      const long = echo(good, 24 * MB)
      long.catch(() => {})
      const result = { sent: 0, cut: 0, short: 0, longest: 0 }
      const stop = new AbortController()
      const flood = Promise.all(Array.from({ length: count }, async (_, i) => {
        try {
          const stream = await bad.newStream('/hoard/' + i % 4, { signal: AbortSignal.timeout(20000), maxOutboundStreams: 1000 })
          for (let sent = 0; sent < size * MB; sent += 65536) {
            if (!stream.send(new Uint8Array(65536))) await stream.onDrain({ signal: stop.signal })
            result.sent += 65536
          }
        } catch { if (!stop.signal.aborted) result.cut++ }
      }))
      const end = Date.now() + 15000
      while (Date.now() < end) {
        const t = Date.now()
        if (!await echo(good, 1000, 1000)) throw Error('Short')
        result.short++
        result.longest = Math.max(result.longest, Date.now() - t)
        await new Promise(resolve => setTimeout(resolve, 100))
      }
      result.long = await long
      stop.abort()
      await flood
      result.sent = Math.round(result.sent / MB)
      result.connections = [bad.status, good.status]
      Object.assign(result, await page.evaluate(() => ({
        relay: node.getConnections().some(c => first.includes(c.id) && c.status === 'open'), ends, hoarded: hoarded.length, reset: hoarded.filter(s => s.status !== 'open').length
      })))
      // Beyond the limit the peer that sends too much loses streams, and nobody else loses anything.
      const ok = result.long && result.short > 20 && result.longest < 8000 && result.relay && !result.ends.length && good.status === 'open' && (count === 1 || result.reset > 0)
      console.log(ok ? 'PASS' : 'FAIL', browser, kind, name, JSON.stringify(result))
      if (!ok) process.exitCode = 1
    } catch (err) {
      console.log('FAIL', browser, kind, name, err.stack)
      process.exitCode = 1
    } finally { await Promise.all([page.close(), ...nodes.map(n => n.stop())]) }
  }
})
