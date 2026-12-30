import { networkInterfaces } from 'node:os'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { withPages } from './pages.mjs'

// WebRTC Direct with peers that know no credit. They read a whole upload and then send it back as fast as they can, to a page that reads nothing for PAUSE ms.
// PEERS=rust works too, but now and then rust doesn't answer on a channel whose number was just used, credit or not.
async function scenario ([module, addr, version, pause, sizes, limit, others]) {
  const api = await import(module)
  const node = await api.createLibp2p({
    transports: [api.webRTCDirect(module === '/index.js' ? { dialerVersion: version } : {})], services: { ping: api.ping() },
    connectionEncrypters: [api.noise()], streamMuxers: [api.yamux()], connectionGater: { denyDialMultiaddr: () => false }
  })
  const opts = { signal: AbortSignal.timeout(100000 + pause) }
  try {
    const conn = await node.dial(api.multiaddr(addr), opts)
    // Each stream of the other peer has a connection of its own.
    const more = []
    for (const _ of others?.sizes ?? []) more.push(await node.dial(api.multiaddr(others.addr), { ...opts, force: true }))
    const chunk = new Uint8Array(65536).fill(61)
    const streams = await Promise.all([...sizes, ...others?.sizes ?? []].map(async (size, i) => {
      const stream = await (more[i - sizes.length] ?? conn).newStream('/interop/echo/1.0.0', opts)
      stream.pause()
      if (limit) stream.maxReadBufferLength = limit * 1048576
      let failure
      stream.addEventListener('close', e => { failure = e.error?.name })
      // The other peer comes when the first one's data is there, which is then the largest part of any connection.
      if (more.length && i >= sizes.length) await new Promise(resolve => setTimeout(resolve, 4000))
      for (let sent = 0; sent < size * 16; sent++) if (!stream.send(chunk)) await stream.onDrain(opts)
      stream.close(opts).catch(() => {})
      return { size, stream, failure: () => failure }
    }))
    await new Promise(resolve => setTimeout(resolve, pause))
    globalThis.halfway = true
    while (!globalThis.measured) await new Promise(resolve => setTimeout(resolve, 20))
    // Streams that come next may get the numbers of those that were cut off, and have to work.
    const next = []
    for (let i = 0; i < 3; i++) next.push(await conn.newStream('/interop/echo/1.0.0', opts))
    const echoed = await Promise.all(next.map(async (stream, i) => {
      stream.send(Uint8Array.of(i))
      await stream.close(opts)
      const got = []
      for await (const buf of stream) got.push(...buf.subarray())
      return String(got) === String(i)
    }))
    const ping = await node.services.ping.ping(conn.remotePeer, opts) >= 0
    return { ping, echoed, open: conn.status, connections: 1 + new Set(more.map(c => c.id)).size, streams: await Promise.all(streams.map(async ({ size, stream, failure }) => {
      let received = 0
      try {
        if (stream.readStatus === 'paused') stream.resume()
        for await (const buf of stream) received += buf.byteLength
      } catch {}
      return [size, stream.status, failure() ?? null, received / 1048576]
    })) }
  } catch (err) { return { error: err.name, message: err.message } } finally { await node.stop() }
}

async function withOther (kind, ip, test, seed = '00') {
  const [file, ...args] = { go: ['./interop/webrtc/go/peer'], rust: ['./interop/webrtc/rust/target/release/peer'], js: [process.execPath, 'interop/webrtc/js/peer.js'] }[kind]
  const peer = spawn(file, [...args, '--listen', '/ip4/' + ip + '/udp/0/webrtc-direct', '--timeout', '200', '--seed', seed.repeat(32)], { env: { PATH: process.env.PATH, NODE_ENV: 'production' }, stdio: ['ignore', 'pipe', 'inherit'] })
  try {
    const [line] = await once(createInterface({ input: peer.stdout }), 'line')
    await test(JSON.parse(line).addr)
  } finally { peer.kill() }
}

const ip = Object.values(networkInterfaces()).flat().find(a => a.family === 'IPv4' && !a.internal).address
const pause = Number(process.env.PAUSE ?? 10000)
// MiB of each stream, its limit if set, and which of them have to come through whole.
const cases = [
  { sizes: [14], whole: [1] },
  { sizes: [20, 1], whole: [0, 1] },
  { sizes: [20], limit: 32, whole: [1] },
  { sizes: [4], limit: 1, whole: [0] },
  { sizes: [15, 14, 13, 12, 11], whole: [0, 1, 1, 1, 1] },
  // One peer with a single stream, and one with five connections, of which none holds as much
  { sizes: [15], others: [11, 11, 11, 11, 10], whole: [1], lost: 1 }
].filter((_, i) => !process.env.CASES || process.env.CASES.split(',').includes(String(i)))
await withPages(async (browser, open) => {
  for (const kind of (process.env.PEERS ?? 'go,js').split(',')) {
    for (const { sizes, limit, whole, others = [], lost = 0 } of cases) for (const module of (process.env.MODULES ?? '/index.js').split(',')) {
      const page = await open()
      try {
        const go = test => others.length ? withOther(kind, ip, addr => test({ addr, sizes: others }), '01') : test()
        await go(second => withOther(kind, ip, async addr => {
          const running = page.evaluate(scenario, [module, addr, kind === 'rust' ? 1 : 2, pause, sizes, limit, second])
          let heap
          if (browser === 'chrome') {
            await Promise.race([running, page.waitForFunction(() => globalThis.halfway, null, { timeout: 0 })])
            const client = await page.context().newCDPSession(page)
            await client.send('HeapProfiler.collectGarbage')
            const { usedSize, backingStorageSize } = await client.send('Runtime.getHeapUsage')
            heap = Math.round((usedSize + backingStorageSize) / 1048576)
          }
          await page.evaluate(() => { globalThis.measured = true })
          const result = await running
          const arrived = ([size, , failure, received]) => received === size && !failure
          const cut = ([, status, failure]) => status === 'aborted' && failure === 'StreamBufferError'
          const [mine, theirs] = [result.streams?.slice(0, sizes.length), result.streams?.slice(sizes.length)]
          const ok = result.ping && result.echoed.every(Boolean) && result.open === 'open' && result.connections === 1 + others.length && mine.every((st, i) => (whole[i] ? arrived : cut)(st)) &&
            theirs.filter(cut).length === lost && theirs.filter(arrived).length === others.length - lost
          console.log(ok ? 'PASS' : 'FAIL', browser, kind, module, sizes.join('+') + ' MiB', others.length ? 'and ' + others.join('+') + ' of one peer' : '', limit ? 'limit ' + limit : '', heap ? 'heap ' + heap + ' MiB' : '', JSON.stringify(result))
          if (!ok && module === '/index.js') process.exitCode = 1
        }))
      } finally { await page.close() }
    }
  }
})
