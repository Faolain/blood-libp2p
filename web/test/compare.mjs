import assert from 'node:assert/strict'
import { isDeepStrictEqual } from 'node:util'
import { withPages, withPeer } from './pages.mjs'
import { differential } from './known.mjs'

// What known.mjs lists has to differ just as it says there, and nothing else may.
function judge (reference, index) {
  const flat = ({ errors, ...rest }) => ({ ...rest, ...Object.fromEntries(Object.entries(errors).map(([k, v]) => ['errors.' + k, v])) })
  const [js, ours] = [flat(reference), flat(index)]
  const names = [...new Set([...Object.keys(js), ...Object.keys(ours)])]
  const { answers, known } = differential
  const same = names.filter(k => isDeepStrictEqual(js[k], ours[k]))
  const listed = Object.keys(known).filter(k => isDeepStrictEqual([js[k], ours[k]], [known[k].js, known[k].ours]))
  const show = value => value === Infinity ? 'Infinity' : JSON.stringify(value)
  const problems = Object.keys(known).filter(k => !listed.includes(k)).map(k => same.includes(k)
    ? `no longer differs, so take it off the list: ${k}`
    : `differs in another way: ${k}, js-libp2p ${show(js[k])}, ours ${show(ours[k])}`)
  for (const k of names) if (!same.includes(k) && !known[k]) problems.push(`new difference: ${k}, js-libp2p ${show(js[k])}, ours ${show(ours[k])}`)
  if (names.length !== answers) problems.push(`${names.length} answers instead of ${answers}`)
  console.log(`${same.length} the same, ${listed.length} known differences`)
  for (const k of listed) console.log(`  ${k}: js-libp2p ${show(js[k])}, ours ${show(ours[k])}\n    ${known[k].why}`)
  for (const problem of problems) console.log('PROBLEM ' + problem)
  if (problems.length) process.exitCode = 1
}

// Playwright serializes this one function unchanged for every run.
async function scenario ([module, addr, benchmark]) {
  const memories = new Set()
  const stats = { wasmMs: 0, hostMs: 0, calls: 0, copies: 0, sends: 0, tasks: 0, chunks: 0 }
  let measuring = false
  if (benchmark) {
    const enqueue = queueMicrotask
    globalThis.queueMicrotask = fn => { if (measuring) stats.tasks++; enqueue(fn) }
    WebAssembly.Instance = new Proxy(WebAssembly.Instance, {
      construct (type, args) {
        const env = args[1]?.env
        if (env?.web_wait) for (const key of ['web_input', 'web_result', 'web_recv', 'web_send']) {
          const original = env[key]
          env[key] = (...a) => {
            if (!measuring) return original(...a)
            const t = performance.now()
            const r = original(...a)
            stats.hostMs += performance.now() - t
            if (key === 'web_send' && r > 0) stats.sends++
            stats.copies += key === 'web_result' ? a[1] : Math.max(0, r)
            return r
          }
        }
        const instance = new type(...args)
        if (instance.exports.memory) memories.add(instance.exports.memory)
        const run = instance.exports.web_run
        if (run && env?.web_wait) return { exports: { ...instance.exports, web_run () {
          if (!measuring) return run()
          const t = performance.now()
          const r = run()
          stats.wasmMs += performance.now() - t
          stats.calls++
          return r
        } } }
        return instance
      }
    })
  }
  const start = performance.now()
  const { createLibp2p, webSockets, noise, yamux, identify, ping, generateKeyPair, peerIdFromPrivateKey, multiaddr } = await import(module)
  const loaded = performance.now()
  const node = await createLibp2p({
    start: false, transports: [webSockets()], connectionEncrypters: [noise()], streamMuxers: [yamux()],
    services: { identify: identify(), ping: ping() }, connectionGater: { denyDialMultiaddr: () => false }
  })
  const results = { events: [], stream: [], errors: {} }
  const opts = { signal: AbortSignal.timeout(30000) }
  const failure = async (name, run) => {
    try { await run(); results.errors[name] = null } catch (err) { results.errors[name] = err.name }
  }
  for (const name of ['start', 'connection:open', 'peer:connect', 'peer:identify', 'connection:close', 'peer:disconnect', 'stop']) {
    node.addEventListener(name, () => results.events.push(name))
  }
  try {
    await node.start()
    const started = performance.now()
    const fields = obj => Object.keys(obj).filter(k => obj[k] != null).sort()
    const timeline = obj => [obj.status, fields(obj.timeline), obj.timeline.close == null || obj.timeline.close >= obj.timeline.open]
    if (!benchmark) {
      const id = peerIdFromPrivateKey(await generateKeyPair('Ed25519'))
      const store = node.peerStore
      results.updates = []
      for (const name of ['peer:update', 'peer:discovery']) node.addEventListener(name, ({ detail }) => {
        if (id.equals(detail.peer?.id ?? detail.id)) results.updates.push([name, fields(detail)])
      })
      await store.save(id, { protocols: ['/x'], tags: { temp: { value: 1, ttl: 50 }, keep: { value: 2 } } })
      await store.merge(id, { protocols: ['/y'] })
      results.tag = fields((await store.get(id)).tags.get('temp'))
      results.filter = (await store.all({ filters: [() => false] })).length
      await new Promise(resolve => setTimeout(resolve, 100))
      results.tags = [...(await store.get(id)).tags.keys()]
      await store.delete(id)
      await failure('missingPeer', () => store.get(id))
      results.payloads = {}
      for (const key of ['connection:open', 'connection:close', 'peer:connect', 'peer:disconnect', 'peer:identify']) {
        node.addEventListener(key, ({ detail }) => {
          results.payloads[key] = key === 'peer:identify' ? fields(detail) : key.startsWith('connection') ? timeline(detail) : String(detail) === addr.split('/').at(-1)
        })
      }
    }
    const target = multiaddr(addr)
    const conn = await node.dial(target, opts)
    const connected = performance.now()
    results.status = node.status
    results.identity = String(conn.remotePeer) === addr.split('/').at(-1)
    results.peers = node.getPeers().length
    results.ping = (await node.services.ping.ping(conn.remotePeer, opts)) >= 0
    const echo = async (length, observe) => {
      const stream = await node.dialProtocol(conn.remotePeer, '/interop/echo/1.0.0', opts)
      if (observe) {
        results.streamOpen = timeline(stream)
        results.timeout = stream.inactivityTimeout
        results.open = [stream.direction, stream.protocol, stream.status, stream.readStatus, stream.writeStatus]
        for (const type of ['drain', 'remoteCloseWrite', 'close']) stream.addEventListener(type, () => results.stream.push(type))
      }
      const payload = new Uint8Array(length).fill(83)
      const reading = (async () => {
        let count = 0
        for await (const chunk of stream) {
          const b = chunk.subarray()
          if (b.some(byte => byte !== 83)) throw Error('Bad echo')
          if (measuring) stats.chunks++
          count += b.length
        }
        if (count !== length) throw Error('Wrong echo length ' + count)
        return count
      })()
      const sent = stream.send(payload)
      if (observe) results.send = sent
      if (!sent) await stream.onDrain(opts)
      await stream.close(opts)
      const count = await reading
      if (observe) {
        results.echo = count
        results.streamClosed = timeline(stream)
        results.closed = [stream.status, stream.readStatus, stream.writeStatus]
        await failure('writeAfterClose', () => stream.send(payload))
      }
    }
    await echo(1024, true)
    if (benchmark) {
      const t0 = performance.now()
      measuring = true
      await echo(4194304, false)
      measuring = false
      const t1 = performance.now()
      for (let i = 0; i < 30; i++) await echo(64, false)
      const t2 = performance.now()
      globalThis.liveNode = node
      return { ...stats, linearBytes: [...memories].reduce((total, m) => total + m.buffer.byteLength, 0), importMs: loaded - start, startMs: started - loaded, dialMs: connected - started, MiBps: 4000 / (t1 - t0), rps: 30000 / (t2 - t1) }
    }
    const info = await node.services.identify.identify(conn, opts)
    results.identify = [fields(info), info.publicKey?.byteLength, !!info.observedAddr, info.connection === conn]
    const idle = await conn.newStream('/interop/echo/1.0.0', opts)
    idle.inactivityTimeout = 50
    idle.addEventListener('close', ev => { results.idleError = ev.error?.name })
    idle.send(Uint8Array.of(1))
    await new Promise(resolve => setTimeout(resolve, 250))
    results.idle = timeline(idle)
    if (idle.status === 'open') idle.abort(Error('cleanup'))
    await failure('unsupported', () => conn.newStream('/interop/no-such-protocol/1.0.0', opts))
    await failure('aborted', () => node.dial(target, { signal: AbortSignal.abort() }))
    await node.hangUp(conn.remotePeer, opts)
    await node.stop()
    results.stopped = node.status
    await failure('afterStop', () => node.dial(target, { signal: AbortSignal.timeout(500) }))
    return results
  } finally { if (!benchmark || !globalThis.liveNode) await node.stop() }
}

const trials = Number(process.env.TRIALS ?? 0)
if (trials && !process.env.SKIP_SIZE) {
  await import('./size.mjs')
}
await withPages(async (name, open, version) => {
  const samples = { reference: [], index: [] }
  for (let i = 0; i < Math.max(1, trials); i++) {
    for (const impl of i % 2 ? ['index', 'reference'] : ['reference', 'index']) {
      const page = await open()
      try {
        await withPeer(['--transport', 'ws', '--do', 'echo'], async addr => {
          const result = await page.evaluate(scenario, ['/' + impl + '.js', addr, !!trials])
          if (trials && name === 'chrome') {
            const client = await page.context().newCDPSession(page)
            await client.send('HeapProfiler.collectGarbage')
            const { usedSize, backingStorageSize } = await client.send('Runtime.getHeapUsage')
            Object.assign(result, { jsHeap: usedSize, backingStorage: backingStorageSize })
          }
          if (trials) await page.evaluate(() => liveNode.stop())
          else assert.ok(result.identity && result.ping && result.echo === 1024)
          samples[impl].push(result)
        })
      } finally { await page.close() }
    }
  }
  console.log(name, version)
  if (trials) {
    for (const [impl, rows] of Object.entries(samples)) {
      const median = key => rows.map(r => r[key]).sort((a, b) => a - b)[Math.floor(rows.length / 2)]
      console.log(impl, 'MiB/s per run', rows.map(r => r.MiBps.toFixed(2)).join(' '))
      console.log(impl, JSON.stringify(Object.fromEntries(Object.keys(rows[0]).map(k => [k, +median(k).toFixed(2)]))))
    }
  } else {
    const a = samples.reference[0]
    const b = samples.index[0]
    console.log('reference', JSON.stringify(a))
    console.log('index', JSON.stringify(b))
    judge(a, b)
  }
})
