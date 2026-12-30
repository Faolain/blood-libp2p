// A message on a stream of its own, the way bitswap sends them: the sender stops reading at once, the receiver stops writing at
// once and listens only then. Between two pages over WebRTC, in every combination of js-libp2p and ours.
import { withPages } from './pages.mjs'
import { circuitRelayServer } from '@libp2p/circuit-relay-v2'
import { createLibp2p, noise, yamux, webSockets, identify, ping } from './reference.js'
import assert from 'node:assert/strict'

const relay = await createLibp2p({
  addresses: { listen: ['/ip4/127.0.0.1/tcp/0/ws'] }, transports: [webSockets()],
  connectionEncrypters: [noise()], streamMuxers: [yamux()],
  services: { identify: identify(), ping: ping(), relay: circuitRelayServer({ reservations: { maxReservations: Infinity } }) }
})
async function start ([module, relay]) {
  const api = globalThis.api = await import(module)
  const node = globalThis.node = await api.createLibp2p({
    addresses: { listen: ['/p2p-circuit', '/webrtc'] }, connectionGater: { denyDialMultiaddr: () => false },
    transports: [api.webSockets(), api.webRTC({ rtcConfiguration: { iceServers: [] } }), api.circuitRelayTransport()],
    connectionEncrypters: [api.noise()], streamMuxers: [api.yamux()], services: { identify: api.identify() }
  })
  globalThis.received = []
  await node.handle('/example/one-way/1.0.0', async stream => {
    const result = { bytes: 0, end: null, closed: null }
    stream.addEventListener('close', ({ error }) => {
      result.end = stream.remoteWriteStatus
      result.closed = error?.name ?? 'cleanly'
    })
    await stream.close()
    // What came before is kept until somebody listens.
    stream.addEventListener('message', ({ data }) => { result.bytes += data.byteLength })
    received.push(result)
  })
  const signal = AbortSignal.timeout(15_000)
  await node.dial(api.multiaddr(relay), { signal })
  const address = () => node.getMultiaddrs().map(String).find(a => a.includes('/p2p-circuit/webrtc'))
  while (!address() && !signal.aborted) await new Promise(resolve => setTimeout(resolve, 20))
  return address()
}
async function send ([address, size]) {
  const opts = { signal: AbortSignal.timeout(15_000) }
  const connection = await node.dial(api.multiaddr(address), opts)
  const stream = await connection.newStream('/example/one-way/1.0.0', opts)
  await stream.closeRead(opts)
  for (let left = size; left > 0; left -= 60_000) {
    if (!stream.send(new Uint8Array(Math.min(left, 60_000)))) await stream.onDrain(opts)
  }
  await stream.close(opts)
  return String(connection.remoteAddr).includes('/webrtc')
}
const modules = { js: '/reference.js', ours: '/index.js' }
try {
  await withPages(async (browser, open) => {
    for (const pair of (process.env.PAIRS ?? 'js-js,ours-ours,ours-js,js-ours').split(',').map(pair => pair.split('-'))) {
      const pages = [await open(), await open()]
      const [, address] = await Promise.all(pages.map((page, i) => page.evaluate(start, [modules[pair[i]], String(relay.getMultiaddrs()[0])])))
      const got = []
      for (const size of [100, 500_000]) {
        assert.ok(await pages[0].evaluate(send, [address, size]))
        await pages[1].waitForFunction(() => received.at(-1)?.closed, null, { timeout: 10_000 })
        got.push(await pages[1].evaluate(() => received.pop()))
      }
      console.log(browser, pair.join(' to '), JSON.stringify(got))
      assert.deepEqual(got, [100, 500_000].map(bytes => ({ bytes, end: 'closed', closed: 'cleanly' })))
      await Promise.all(pages.map(page => page.close()))
    }
  })
} finally { await relay.stop() }
