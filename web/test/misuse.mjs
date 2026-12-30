// Peers that misbehave, against a page of ours and nothing else: they stall, crawl, send too much, and send what is malformed, cut off or far
// too long, in WebSocket frames, multistream, Noise, yamux and the messages of each protocol. Then SECONDS (60) of random damage at every
// layer, from SEED. All along an honest peer has to be answered, the page has to stay within its limits, and in the end nothing may be left.
import { createServer, connect } from 'node:net'
import { WebSocketServer, WebSocket } from 'ws'
import assert from 'node:assert/strict'
import { circuitRelayServer } from '@libp2p/circuit-relay-v2'
import { withPages } from './pages.mjs'
import * as js from './reference.js'

const seconds = Number(process.env.SECONDS ?? 60)
const seed = Number(process.env.SEED ?? Date.now() % 1e9)
const MiB = 1048576
// What the page may take at most, without its code
const MOST = { wasm: 96 * MiB, heap: 64 * MiB }
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
const time = ms => AbortSignal.timeout(ms)
const listening = async server => { if (!server.address()) await new Promise(resolve => server.once('listening', resolve)); return server.address().port }

// mulberry32
function dice (n) {
  return most => {
    n = n + 0x6d2b79f5 | 0
    let t = Math.imul(n ^ n >>> 15, 1 | n)
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t
    return ((t ^ t >>> 14) >>> 0) % most
  }
}
// What is wrong with a piece of data: none of it, or too much, or something else
function spoil (roll, data) {
  data = Uint8Array.from(data)
  const at = roll(data.length || 1)
  const noise = n => Uint8Array.from({ length: n }, () => roll(256))
  switch (roll(10)) {
    case 0: data[at] ^= 1 << roll(8); return [data]
    case 1: data[at] = 255; return [data]
    case 2: return [data.slice(0, at)]
    case 3: return []
    case 4: return [data, data]
    case 5: return [data.slice(0, at), noise(1 + roll(40)), data.slice(at)]
    case 6: return [noise(data.length)]
    case 7: return [data, new Uint8Array(100000).fill(roll(256))]
    case 8: data.set([255, 255, 255, 255, 15].slice(0, data.length)); return [data]
    default: return [data.slice(at), data.slice(0, at)]
  }
}

// The damage that the peer below does to its next connections: at which layer, after how many pieces, and to one of how many
let harm = {}
const damage = (layer, { roll, from = 0, every = 1, change = spoil } = {}) => {
  let n = 0
  return harm.layer === layer ? data => n++ >= from && !roll(every) ? change(roll, data) : [data] : undefined
}
function spoiled (line, layer) {
  const change = damage(layer, harm)
  if (!change) return line
  const send = line.send.bind(line)
  line.send = data => {
    let more = true
    for (const part of change(data.subarray())) if (part.length) more = send(part)
    return more
  }
  return line
}
const lines = []
const crooked = () => components => {
  const own = js.noise()(components)
  const wrap = how => async (conn, opts) => {
    if (harm.layer === 'silent') await new Promise((resolve, reject) => conn.addEventListener('close', () => reject(Error('gone'))))
    const got = await own[how](conn, opts)
    lines.push(got.connection)
    return { ...got, connection: spoiled(got.connection, 'yamux') }
  }
  return { ...own, protocol: own.protocol, secureInbound: wrap('secureInbound'), secureOutbound: wrap('secureOutbound') }
}
const twisted = () => components => {
  const own = js.yamux()(components)
  return {
    protocol: own.protocol,
    [Symbol.toStringTag]: '@libp2p/yamux',
    createStreamMuxer (...args) {
      const muxer = own.createStreamMuxer(...args)
      const create = muxer.createStream.bind(muxer)
      muxer.createStream = async opts => spoiled(await create(opts), 'stream')
      muxer.addEventListener('stream', ({ detail }) => spoiled(detail, 'stream'))
      return muxer
    }
  }
}
const make = (parts, services) => js.createLibp2p({
  addresses: { listen: ['/ip4/127.0.0.1/tcp/0/ws'] }, transports: [js.webSockets(), js.circuitRelayTransport()], ...parts, connectionGater: { denyDialMultiaddr: () => false },
  connectionManager: { inboundConnectionThreshold: 1e6, maxIncomingPendingConnections: 1e6, maxConnections: 1000, reconnectRetries: 0 }, services: { identify: js.identify(), ping: js.ping({ timeout: 600000, maxInboundStreams: 1000 }), ...services }
})

// Between the page and a peer of ours. `change` makes the pieces to send of each piece that goes to the page.
async function sockets (port, change) {
  const server = createServer(near => {
    const far = connect(port, '127.0.0.1')
    const alter = change()
    for (const [a, b] of [[near, far], [far, near]]) { a.on('error', () => b.destroy()); a.on('close', () => b.destroy()) }
    near.on('data', data => far.write(data))
    far.on('data', data => { for (const part of alter(data)) near.write(part) })
  }).listen(0, '127.0.0.1')
  return [await listening(server), server]
}
async function messages (port, change) {
  const server = new WebSocketServer({ port: 0, host: '127.0.0.1' })
  server.on('connection', near => {
    const far = new WebSocket(`ws://127.0.0.1:${port}`)
    const alter = change()
    const early = []
    for (const [a, b] of [[near, far], [far, near]]) { a.on('error', () => b.terminate()); a.on('close', () => b.terminate()) }
    near.on('message', data => far.readyState === 1 ? far.send(data) : early.push(data))
    far.on('open', () => { for (const data of early) far.send(data) })
    // What takes its time still comes in order.
    let last = Promise.resolve()
    far.on('message', data => { last = last.then(async () => { for await (const part of alter(data)) if (near.readyState === 1) near.send(part) }) })
  })
  return [await listening(server), server]
}

async function start () {
  const a = globalThis.api = await import('/index.js')
  const memories = []
  const sockets = []
  WebAssembly.Instance = new Proxy(WebAssembly.Instance, { construct (type, args) { const it = new type(...args); if (it.exports.memory) memories.push(it.exports.memory); return it } })
  globalThis.WebSocket = class extends WebSocket { constructor (...args) { super(...args); sockets.push(this) } }
  globalThis.node = await a.createLibp2p({
    transports: [a.webSockets(), a.circuitRelayTransport(), a.webRTC({ rtcConfiguration: { iceServers: [] } })], connectionEncrypters: [a.noise()], streamMuxers: [a.yamux()],
    addresses: { listen: ['/webrtc'] }, connectionGater: { denyDialMultiaddr: () => false }, connectionManager: { reconnectRetries: 0, inboundUpgradeTimeout: 2000 },
    services: {
      identify: a.identify(), push: a.identifyPush(), ping: a.ping(), fetch: a.fetch(), pubsub: a.gossipsub({ allowPublishToZeroTopicPeers: true }),
      dht: a.kadDHT({ protocol: '/test/kad/1.0.0', clientMode: false, peerInfoMapper: info => info }), autonat: a.autoNAT(), dcutr: a.dcutr()
    }
  })
  node.services.pubsub.subscribe('news')
  node.services.fetch.registerLookupFunction('/hello/', key => key)
  globalThis.got = 0
  await node.handle('/greedy', stream => { stream.addEventListener('message', ({ data }) => { got += data.byteLength }) })
  // Nobody reads these.
  await node.handle('/ignored', stream => { stream.pause() }, { maxInboundStreams: 5000 })
  const time = ms => AbortSignal.timeout(ms)
  // Chrome holds a page's WebSockets back for some seconds once many of them have failed.
  globalThis.meet = async (addr, ms = 12000) => {
    const from = performance.now()
    try {
      const conn = await node.dial(a.multiaddr(addr), { signal: time(ms), force: true })
      return { id: conn.id, ms: performance.now() - from }
    } catch (err) { return { failed: `${err.name} ${err.message} ${err.errors ?? ''}`, ms: performance.now() - from } }
  }
  const quietly = fn => fn().catch(() => {})
  // Everything that a page can ask of a peer at once
  globalThis.visit = async (addr, hold) => {
    let conn
    try { conn = await node.dial(a.multiaddr(addr), { signal: time(1500), force: true }) } catch { return 0 }
    const { fetch, ping, identify, pubsub, dht } = node.services
    const peer = conn.remotePeer
    const opts = { signal: time(hold) }
    await Promise.all([
      quietly(() => ping.ping(peer, opts)), quietly(() => identify.identify(conn, opts)), quietly(() => fetch.fetch(peer, '/hello/you', opts)),
      quietly(async () => { const s = await conn.newStream('/greedy', opts); s.send(new Uint8Array(20000)); await s.close(opts) }),
      quietly(() => pubsub.publish('news', crypto.getRandomValues(new Uint8Array(100)))),
      quietly(async () => { for await (const _ of dht.findPeer(peer, opts)); }),
      quietly(() => node.dial(a.multiaddr(addr.replace(/\/p2p\/.*/, '') + '/p2p/' + peer + '/p2p-circuit/p2p/' + node.peerId), opts)),
      new Promise(resolve => setTimeout(resolve, hold))
    ])
    conn.abort(Error('enough'))
    return 1
  }
  globalThis.home = async addr => {
    const from = performance.now()
    const conn = node.getConnections(a.peerIdFromString(addr.split('/p2p/')[1]))[0] ?? await node.dial(a.multiaddr(addr), { signal: time(5000) })
    await node.services.ping.ping(conn.remotePeer, { signal: time(5000) })
    return performance.now() - from
  }
  globalThis.part = async keep => { for (const c of node.getConnections()) if (String(c.remotePeer) !== keep) c.abort(Error('enough')) }
  globalThis.state = () => ({
    status: node.status, conns: node.getConnections().length, streams: node.getConnections().reduce((n, c) => n + c.streams.length, 0), dials: node.getDialQueue().length,
    sockets: sockets.filter(s => s.readyState < 2).length, wasm: memories.reduce((n, m) => n + m.buffer.byteLength, 0)
  })
}

const varint = n => { const out = []; for (; n > 127; n = Math.floor(n / 128)) out.push(n % 128 | 128); return [...out, n] }
const frame = (type, flags, id, size, data = []) => Uint8Array.from([0, type, flags >> 8, flags & 255, ...[24, 16, 8, 0].map(b => id >>> b & 255), ...[24, 16, 8, 0].map(b => size >>> b & 255), ...data])

await withPages(async (browser, open) => {
  const honest = await make({ connectionEncrypters: [js.noise()], streamMuxers: [js.yamux()] })
  const services = {
    push: js.identifyPush(), fetch: js.fetch(), pubsub: js.gossipsub({ allowPublishToZeroTopicPeers: true }), autonat: js.autoNAT(), dcutr: js.dcutr(),
    dht: js.kadDHT({ protocol: '/test/kad/1.0.0', clientMode: false, peerInfoMapper: js.passthroughMapper }), relay: circuitRelayServer({ reservations: { applyDefaultLimit: false } })
  }
  const bad = await make({ connectionEncrypters: [crooked()], streamMuxers: [twisted()] }, services)
  bad.services.pubsub.subscribe('news')
  bad.services.fetch.registerLookupFunction('/hello/', key => key)
  await bad.handle('/greedy', stream => { stream.send(new Uint8Array(20000)); stream.close().catch(() => {}) })
  const home = String(honest.getMultiaddrs()[0])
  const there = String(bad.getMultiaddrs()[0])
  const port = Number(there.split('/')[4])
  const servers = []
  const page = await open()
  const faults = []
  page.on('pageerror', err => faults.push(String(err)))
  const client = browser === 'chrome' && await page.context().newCDPSession(page)
  await page.evaluate(start)
  const peak = { wasm: 0, heap: 0, slowest: 0 }
  const measure = async () => {
    const now = await page.evaluate(() => state())
    peak.wasm = Math.max(peak.wasm, now.wasm)
    if (client) {
      await client.send('HeapProfiler.collectGarbage')
      const { usedSize, backingStorageSize = 0 } = await client.send('Runtime.getHeapUsage')
      // Buffers count as well, the wasm memory too.
      now.heap = usedSize + backingStorageSize
      peak.heap = Math.max(peak.heap, now.heap)
    }
    return now
  }
  const lives = async what => {
    const ms = await page.evaluate(addr => home(addr), home).catch(err => { throw Error(what + ': the honest peer is not answered, ' + err.message) })
    peak.slowest = Math.max(peak.slowest, ms)
    const now = await measure()
    assert.deepEqual([now.status, faults], ['started', []], what)
    assert.ok(now.wasm <= MOST.wasm && !(now.heap > MOST.heap), what + JSON.stringify(now))
  }
  const quiet = async what => {
    await page.evaluate(keep => part(keep), String(honest.peerId))
    let now
    for (let i = 0; i < 200; i++) {
      now = await page.evaluate(() => state())
      if (now.conns === 1 && now.sockets === 1 && !now.dials && now.streams <= 4) return now
      await wait(50)
    }
    throw Error(what + ': something is left, ' + JSON.stringify(now))
  }
  const meet = async (addr = there, ms) => {
    const got = await page.evaluate(([addr, ms]) => meet(addr, ms), [addr, ms])
    if (got.failed) return got
    for (let i = 0; i < 100 && !bad.getConnections().length; i++) await wait(10)
    return { ...got, conn: bad.getConnections().at(-1), line: lines.at(-1) }
  }
  const at = (port, id = bad.peerId) => `/ip4/127.0.0.1/tcp/${port}/ws/p2p/${id}`
  await lives('at first')
  const first = await measure()

  // Those that stall, before and after each step
  const mute = createServer(socket => socket.on('error', () => {})).listen(0, '127.0.0.1')
  const open1 = new WebSocketServer({ port: 0, host: '127.0.0.1' })
  servers.push(mute, open1)
  const stalls = { TCP: at(await listening(mute)), WebSocket: at(await listening(open1)), Noise: there }
  for (const [layer, addr] of Object.entries(stalls)) {
    if (layer === 'Noise') harm = { layer: 'silent' }
    const all = await Promise.all(Array.from({ length: layer === 'TCP' ? 8 : 30 }, () => page.evaluate(addr => meet(addr, 1000), addr)))
    assert.ok(all.every(r => r.failed && r.ms < 2500), layer + JSON.stringify(all))
    harm = {}
    await lives('stalls in ' + layer)
    await quiet('stalls in ' + layer)
  }
  // Byte by byte
  {
    const [slow, server] = await messages(port, () => async function * (data) { for (const b of data) { yield Uint8Array.of(b); await wait(0) } })
    servers.push(server)
    const got = await meet(at(slow))
    assert.ok(!got.failed, 'one byte at a time: ' + got.failed)
    await lives('one byte at a time')
    await quiet('one byte at a time')
  }

  // One thing wrong at each layer. True if the connection has to end for it.
  const frames = [
    ['a WebSocket frame of 32 MiB', 'messages', () => [Buffer.alloc(32 * MiB)]], ['an empty WebSocket frame', 'messages', data => [Buffer.alloc(0), data], false],
    ['no WebSocket at all', 'sockets', () => [Buffer.from('HTTP/1.1 200 OK\r\n\r\nhello')]], ['a reserved WebSocket opcode', 'sockets', data => [data, Buffer.from([0x8f, 1, 1])]],
    ['a WebSocket frame that claims 2^60 bytes', 'sockets', data => [data, Buffer.from([0x82, 127, 16, 0, 0, 0, 0, 0, 0, 0, 1, 2])]],
    ['a multistream line of 2^32 bytes', 'messages', () => [Buffer.from([255, 255, 255, 255, 15, 47])]], ['endless multistream lines', 'messages', () => [Buffer.alloc(MiB, '\x03na\n')]],
    ['Noise of nothing but zeros', 'messages', data => [Buffer.alloc(data.length)]]
  ]
  for (const [what, kind, change] of frames) {
    const [p, server] = await (kind === 'messages' ? messages : sockets)(port, () => change)
    servers.push(server)
    const got = await meet(at(p))
    if (what.startsWith('an empty')) assert.ok(!got.failed, what + got.failed + got.ms)
    else if (kind === 'messages') assert.ok(got.failed && !got.failed.includes('imed out'), what + JSON.stringify({ ...got, conn: undefined, line: undefined }))
    await lives(what)
    await quiet(what)
  }

  // yamux by hand, under a js-libp2p that knows nothing of it
  const yamux = [
    ['a version that there is not', line => line.send(Uint8Array.from([9, ...frame(0, 0, 1, 0).slice(1)])), true], ['a type that there is not', line => line.send(frame(7, 0, 1, 0)), true],
    ['a frame that claims 4 GiB', line => { line.send(frame(0, 1, 10002, 0)); line.send(frame(0, 0, 10002, 0xffffffff, new Uint8Array(100))) }, true],
    ['4 GiB for a stream that nobody knows', line => line.send(frame(0, 0, 10002, 0xffffffff, new Uint8Array(100)))],
    ['more than the window', async line => { line.send(frame(0, 1, 10002, 0)); for (let i = 0; i < 64; i++) line.send(frame(0, 0, 10002, 65536, new Uint8Array(65536))) }],
    ['100000 pings', line => { const all = Buffer.concat(Array.from({ length: 1000 }, (_, i) => frame(2, 1, 0, i))); for (let i = 0; i < 100; i++) line.send(all) }],
    ['100000 frames for streams that nobody knows', line => { const all = Buffer.concat(Array.from({ length: 1000 }, (_, i) => frame(1, 0, 9001 + 2 * i, 10))); for (let i = 0; i < 100; i++) line.send(all) }],
    ['5000 streams that say nothing', line => { line.send(Buffer.concat(Array.from({ length: 5000 }, (_, i) => frame(1, 1, 2 * i + 2 + 20000, 0)))) }],
    ['a stream of the wrong side', line => line.send(frame(1, 1, 7001, 0))], ['half a frame', line => line.send(frame(0, 0, 1, 0).slice(0, 5))],
    ['all credit there is, over and over', line => { for (let i = 0; i < 100; i++) line.send(frame(1, 0, 2, 0xffffffff)) }]
  ]
  for (const [what, act, ends] of yamux) {
    const { conn, line, failed } = await meet()
    assert.ok(!failed, `${what}: ${failed}`)
    await wait(100)
    try { await act(line) } catch {}
    await wait(300)
    await lives('yamux: ' + what)
    const { streams } = await page.evaluate(() => state())
    assert.ok(streams <= 512 + 40, `${what}: ${streams} streams`)
    if (ends) assert.ok(conn.status !== 'open' || (await page.evaluate(() => state())).conns === 1, what + ' has to end the connection')
    await quiet('yamux: ' + what)
  }

  // Each protocol: too long, cut off, empty and garbage, and too many streams at once
  const protocols = ['/ipfs/id/push/1.0.0', '/ipfs/ping/1.0.0', '/libp2p/fetch/0.0.1', '/meshsub/1.1.0', '/floodsub/1.0.0', '/test/kad/1.0.0', '/libp2p/circuit/relay/0.2.0/stop',
    '/libp2p/autonat/1.0.0', '/libp2p/dcutr', '/webrtc-signaling/0.0.1', '/greedy', '/ignored']
  const messagesOf = {
    'one that claims 4 GiB': [Uint8Array.from([...varint(2 ** 32 - 1), 1, 2, 3]), new Uint8Array(MiB)], 'one that claims 2^70': [new Uint8Array(10).fill(255)],
    '6 MiB of it': [Uint8Array.from(varint(6 * MiB)), ...Array.from({ length: 6 }, () => new Uint8Array(MiB).fill(8))], 'one cut off': [Uint8Array.from([100, 8, 1])],
    'an empty one': [Uint8Array.of(0)], garbage: [Uint8Array.from({ length: 5000 }, (_, i) => i * 37 & 255)], 'fields that nest and overrun': [Uint8Array.from([9, 10, 200, 10, 200, 18, 255, 1, 2, 3])]
  }
  let refused = 0
  for (const protocol of protocols) {
    for (const [what, parts] of Object.entries(messagesOf)) {
      const { conn, failed } = await meet()
      assert.ok(!failed, `${protocol} ${what}: ${failed}`)
      try {
        const stream = await conn.newStream(protocol, { signal: time(2000) })
        for (const part of parts) if (stream.status === 'open' && !stream.send(part)) await stream.onDrain({ signal: time(500) }).catch(() => {})
        stream.close({ signal: time(500) }).catch(() => {})
      } catch { refused++ }
      await lives(`${protocol}: ${what}`)
      await quiet(`${protocol}: ${what}`)
    }
    const { conn } = await meet()
    const all = await Promise.allSettled(Array.from({ length: 600 }, () => conn.newStream(protocol, { signal: time(3000), maxOutboundStreams: 1000 })))
    for (const { value } of all) try { value?.send(Uint8Array.of(100, 8)) } catch {}
    await lives(`${protocol}: 600 streams`)
    const { streams } = await page.evaluate(() => state())
    assert.ok(streams <= 512 + 40, `${protocol}: ${streams}`)
    await quiet(`${protocol}: 600 streams`)
  }

  // A stream that nobody reads gets what its window holds, and no more.
  {
    const { conn } = await meet()
    await Promise.all(Array.from({ length: 100 }, async () => {
      const stream = await conn.newStream('/ignored', { signal: time(3000), maxOutboundStreams: 1000 })
      for (let i = 0; i < 64 && stream.status === 'open'; i++) if (!stream.send(new Uint8Array(65536))) await stream.onDrain({ signal: time(300) }).catch(() => { i = 64 })
    }).map(p => p.catch(() => {})))
    await lives('100 streams that nobody reads')
    await quiet('100 streams that nobody reads')
  }
  const before = await quiet('before the random part')
  const middle = await measure()
  console.log(browser, 'one by one:', frames.length + yamux.length + protocols.length * 8 + 5, 'cases,', refused, 'streams refused, peak', JSON.stringify(peak))

  // Random damage. Each visit goes to a layer, and several run at once.
  const roll = dice(seed)
  const counts = {}
  console.log(browser, 'seed', seed)
  const [framed, a] = await sockets(port, () => damage('websocket', harm) ?? (data => [data]))
  const [wrapped, b] = await messages(port, () => damage('noise', harm) ?? (data => [data]))
  servers.push(a, b)
  const layers = { websocket: at(framed), noise: at(wrapped), yamux: there, stream: there }
  for (const end = Date.now() + seconds * 1000, names = Object.keys(layers); Date.now() < end;) {
    const layer = names[roll(names.length)]
    harm = { layer, roll: dice(roll(2 ** 31)), from: Math.max(roll(3) ? roll(30) : 0, layer === 'websocket' ? 1 : 0), every: 1 + roll(12) }
    const addr = layers[layer]
    const visits = page.evaluate(addr => Promise.all(Array.from({ length: 6 }, () => visit(addr, 250))), addr)
    // Meanwhile the peer speaks up by itself.
    await wait(100)
    for (const conn of bad.getConnections()) {
      for (const protocol of [protocols[roll(protocols.length)], protocols[roll(protocols.length)]]) {
        conn.newStream(protocol, { signal: time(500), maxOutboundStreams: 1000 }).then(stream => { stream.send(Uint8Array.from([30, 8, 1, 18, 26, ...Array(26).fill(97)])) }).catch(() => {})
      }
    }
    bad.services.pubsub.publish('news', Buffer.from('n' + roll(1e9))).catch(() => {})
    const made = (await visits).reduce((x, y) => x + y)
    const row = counts[layer] ??= { visits: 0, connected: 0 }
    row.visits += 6
    row.connected += made
    if ((counts[layer].visits / 6) % 5 === 0) await lives(`seed ${seed}, ${layer} ${JSON.stringify({ ...harm, roll: undefined })}`)
  }
  harm = {}
  await lives('after the random part, seed ' + seed)
  const after = await quiet('after the random part, seed ' + seed)
  const last = await measure()
  console.log(browser, 'random:', JSON.stringify(counts))
  console.log(browser, 'peak', JSON.stringify(peak), 'heap', first.heap, middle.heap, last.heap, 'wasm', first.wasm, middle.wasm, last.wasm, JSON.stringify([before, after]))
  if (client) assert.ok(last.heap < middle.heap + 20 * MiB, 'the heap has grown')
  // An honest peer finds a page like at the beginning.
  assert.ok(!(await meet()).failed)
  await quiet('in the end')
  for (const s of servers) { s.close(); for (const c of s.clients ?? []) c.terminate() }
  await Promise.all([honest.stop(), bad.stop()])
})
process.exit()
