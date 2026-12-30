import { withPages, withPeer } from './pages.mjs'
import { watchChannels } from './channels.mjs'

// 32 MiB between two pages over WebRTC, whose reader stops after 1 MiB, for each of PAUSES ms and until a second stream has passed 8 MiB.
// So if the first one held up the other, neither would ever end. How long the 8 MiB take says little: from Chrome to Chrome it is 1 to 6 s, also
// for js-libp2p and for plain data channels. "down" has the caller read, "up" the one called. A run that takes 30 s longer than the pause has
// failed, and both pages say where they stand.
async function start (page, relay) {
  return page.evaluate(async relay => {
    const { createLibp2p, webSockets, circuitRelayTransport, webRTC, noise, yamux, identify } = await import('/index.js')
    const node = globalThis.node = await createLibp2p({
      addresses: { listen: relay ? [relay + '/p2p-circuit', '/webrtc'] : [] },
      transports: [webSockets(), circuitRelayTransport(), webRTC({ rtcConfiguration: { iceServers: [] } })],
      connectionEncrypters: [noise()], streamMuxers: [yamux()],
      connectionGater: { denyDialMultiaddr: () => false }, services: { identify: identify() }
    })
    const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
    globalThis.write = async (stream, size) => {
      const chunk = new Uint8Array(65536).fill(61)
      for (let sent = 0; sent < size; sent += chunk.length) {
        if (!stream.send(chunk)) await stream.onDrain()
        if (size === 33554432) globalThis.sent = sent
      }
      await stream.close()
    }
    const passed = new Promise(resolve => { globalThis.pass = resolve })
    globalThis.count = async (stream, pause) => {
      let got = 0, stopped = !pause
      for await (const buf of stream) {
        got += buf.byteLength
        if (!stopped && got >= 1048576) { stopped = true; await Promise.all([wait(pause), passed]) }
      }
      return got
    }
    const results = globalThis.results = {}
    await node.handle('/slow/take', async stream => { results.take = await count(stream, Number(globalThis.pause)).catch(e => e.name) })
    await node.handle('/slow/give', stream => write(stream, 33554432).catch(e => { results.give = e.name }))
    await node.handle('/slow/beside', stream => write(stream, 8388608).catch(e => { results.beside = e.name }))
    await node.handle('/slow/passed', async stream => { globalThis.pass(); await stream.close() })
    if (!relay) return
    for (let i = 0; i < 120; i++) {
      const address = node.getMultiaddrs().map(String).find(a => a.includes('/webrtc/'))
      if (address) return address
      await wait(50)
    }
    throw Error('No WebRTC address')
  }, relay)
}

// Also ends the wait for a page that no longer runs at all.
const within = (ms, promise) => {
  let timer
  const late = new Promise(resolve => { timer = setTimeout(() => resolve({ error: 'The page does not answer' }), ms) })
  return Promise.race([promise, late]).finally(() => clearTimeout(timer))
}
const pauses = (process.env.PAUSES ?? '2000,10000').split(',').map(Number)
const destinations = (process.env.DESTINATIONS ?? process.env.BROWSERS ?? 'chrome').split(',')
await withPages(async (browser, open) => {
  for (const other of destinations) for (const pause of pauses) for (const way of ['down', 'up']) {
    const caller = await open(browser, watchChannels)
    const called = await open(other, watchChannels)
    try {
      await withPeer(['--transport', 'ws', '--do', 'relay'], async relay => {
        const address = await start(called, relay)
        await start(caller)
        await called.evaluate(pause => { globalThis.pause = pause }, pause)
        const result = await within(40000 + pause, caller.evaluate(async ([address, pause, way]) => {
          const { multiaddr } = await import('/index.js')
          const opts = { signal: AbortSignal.timeout(30000 + pause) }
          const late = new Promise((resolve, reject) => opts.signal.addEventListener('abort', () => reject(Error('Too late'))))
          late.catch(() => {})
          const conn = await node.dial(multiaddr(address), opts)
          const stream = await conn.newStream('/slow/' + (way === 'down' ? 'give' : 'take'), opts)
          const main = way === 'down' ? count(stream, pause) : write(stream, 33554432)
          main.catch(() => {})
          await new Promise(resolve => setTimeout(resolve, 1000))
          const t = performance.now()
          const result = { direct: conn.direct }
          try {
            result.beside = await Promise.race([count(await conn.newStream('/slow/beside', opts), 0), late])
            Object.assign(result, { besideMs: Math.round(performance.now() - t), waiting: globalThis.sent })
            if (way === 'down') globalThis.pass()
            else await (await conn.newStream('/slow/passed', opts)).close(opts)
            result.got = await Promise.race([main, late])
          } catch (e) { result.error = e.name + ' ' + e.message }
          result.status = conn.status
          return result
        }, [address, pause, way]))
        if (way === 'up') {
          await called.waitForFunction(() => 'take' in results, null, { timeout: 10000 }).catch(() => {})
          result.got = await called.evaluate(() => results.take)
        }
        const ok = result.direct && result.got === 33554432 && result.beside === 8388608 && (way === 'down' || result.waiting < 8388608) && result.status === 'open'
        console.log(ok ? 'PASS' : 'FAIL', browser, other, way, pause, JSON.stringify(result))
        if (!ok) {
          process.exitCode = 1
          for (const [name, page] of Object.entries({ caller, called })) console.log(' ', name, JSON.stringify(await within(5000, page.evaluate(() => [standing(node), results])), null, 1))
        }
      })
    } finally { await caller.close(); await called.close() }
  }
})
