import { networkInterfaces } from 'node:os'
import { withPeer, withPages } from './pages.mjs'
import { watchChannels } from './channels.mjs'

// Echo of 32 MiB, whose reader stops for PAUSES ms. With `beside`, a second stream has to pass 8 MiB meanwhile.

async function scenario ([module, transport, addr, pause, beside]) {
  const memory = new Set()
  WebAssembly.Instance = new Proxy(WebAssembly.Instance, { construct (type, args) {
    const instance = new type(...args)
    if (instance.exports.memory) memory.add(instance.exports.memory)
    return instance
  } })
  const size = () => [...memory].reduce((sum, m) => sum + m.buffer.byteLength, 0)
  const api = await import(module)
  if (transport === 'webtransport' && !globalThis.WebTransport) return { unavailable: true }
  const node = await api.createLibp2p({
    transports: [api[({ ws: 'webSockets', webtransport: 'webTransport', 'webrtc-direct': 'webRTCDirect' })[transport]]()],
    services: { identify: api.identify() }, connectionEncrypters: [api.noise()], streamMuxers: [api.yamux()],
    connectionGater: { denyDialMultiaddr: () => false }
  })
  const opts = { signal: AbortSignal.timeout(28000 + pause) }
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
  const result = {}
  try {
    const stream = await node.dialProtocol(api.multiaddr(addr), '/interop/echo/1.0.0', opts)
    stream.pause()
    const chunk = new Uint8Array(65536).fill(61)
    const total = 32 * 1024 * 1024
    let sent = 0
    const writing = (async () => {
      while (sent < total) {
        const ok = stream.send(chunk)
        sent += chunk.length
        if (!ok) await stream.onDrain(opts)
      }
      await stream.close(opts)
    })().catch(e => { result.writerError = e.name })
    // A lost packet can hold a transfer up for a few tenths of a second.
    for (let t = 0, quiet = 0; t < 50 && quiet < 5; t++) {
      const start = sent
      await delay(100)
      if (result.writerError || sent === total) break
      quiet = sent === start && stream.readBufferLength ? quiet + 1 : 0
    }
    result.paused = size()
    const at = sent
    const stop = performance.now()
    if (beside) {
      const other = await node.dialProtocol(stream.connection?.remotePeer ?? node.getPeers()[0], '/interop/echo/1.0.0', opts)
      const sending = (async () => {
        for (let i = 0; i < 128; i++) if (!other.send(chunk)) await other.onDrain(opts)
        await other.close(opts)
      })()
      result.beside = 0
      const reading = (async () => { for await (const buf of other) result.beside += buf.byteLength })()
      const late = delay(pause).then(() => { throw Error('The other stream waits') })
      await Promise.race([Promise.all([sending, reading]), late])
      late.catch(() => {})
      result.besideMs = Math.round(performance.now() - stop)
      result.paused = size()
    }
    await delay(pause - (performance.now() - stop))
    Object.assign(result, { at, sent, held: size(), buffered: stream.readBufferLength, status: stream.status })
    if (result.writerError || stream.status !== 'open') return result
    stream.resume()
    const reading = (async () => {
      let received = 0
      for await (const buf of stream) {
        if (buf.subarray().some(v => v !== 61)) throw Error('corrupt echo')
        received += buf.byteLength
      }
      result.received = received
    })()
    await Promise.race([Promise.all([writing, reading]), new Promise((_, reject) => opts.signal.addEventListener('abort', () => reject(opts.signal.reason)))])
    result.ok = result.held === result.paused && at === result.sent && at > 0 && at < total && (!beside || result.beside === 8388608) && result.buffered > 0 && result.buffered <= 262144 && result.received === total
    return result
  } catch (err) { return { ...result, error: err.name, message: err.message, standing: globalThis.standing?.(node) } } finally { await node.stop() }
}

const pauses = (process.env.PAUSES ?? '2000,10000').split(',').map(Number)
const runs = [['/reference.js', pauses[0], false], ...pauses.flatMap(p => [false, true].map(beside => ['/index.js', p, beside]))]
// Firefox offers WebRTC no loopback address.
function listen (browser, transport) {
  if (browser !== 'firefox' || transport !== 'webrtc-direct') return []
  const own = Object.values(networkInterfaces()).flat().find(a => a.family === 'IPv4' && !a.internal)
  return ['--listen', '/ip4/' + own.address + '/udp/0/webrtc-direct']
}
await withPages(async (browser, open) => {
  for (const transport of (process.env.SLOW ?? 'ws,webtransport,webrtc-direct').split(',')) {
    for (const [module, pause, beside] of runs) {
      const page = await open(browser, watchChannels)
      try {
        await withPeer(['--transport', transport, '--do', 'echo', ...listen(browser, transport)], async addr => {
          const result = await page.evaluate(scenario, [module, transport, addr, pause, beside])
          console.log(browser, transport, module, pause, beside ? 'beside' : 'alone', JSON.stringify(result))
          if (module === '/index.js' && !result.ok && !result.unavailable) process.exitCode = 1
        })
      } finally { await page.close() }
    }
  }
})
