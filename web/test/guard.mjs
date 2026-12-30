// What a gater may refuse and how, and the limits of what peers can make a node hold. In Node, over the loopback interface. gates.mjs asks the
// same of gaters on the transports that only a browser has, and misuse.mjs has peers that send nonsense.
import './env.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:net'
import { WebSocketServer } from 'ws'
import { circuitRelayServer } from '@libp2p/circuit-relay-v2'
import { lpStream } from '@libp2p/utils'
import { MemoryDatastore } from 'datastore-core'
import * as ours from '../index.js'
import * as js from './reference.js'
import { pureJsCrypto } from './plugins.js'
import { reader } from '../mss.js'
import { messages } from '../frames.js'
import { Stream } from '../stream.js'
import { sessions } from '../sessions.js'
import { kept } from '../upgrade.js'
import { invoke } from '../values.js'

const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
const until = async (done, what, ms = 8000) => { for (const end = Date.now() + ms; !done();) { assert.ok(Date.now() < end, what); await wait(5) } }
const MiB = 1048576
const parts = own => ({ connectionEncrypters: [ours.noise(own ? { crypto: pureJsCrypto } : {})], streamMuxers: [ours.yamux()] })
// `own` has the page carry its connections itself.
const make = ({ own, gater, relayed, services, ...more } = {}) => ours.createLibp2p({
  transports: [ours.webSockets(), ...relayed ? [ours.circuitRelayTransport()] : []], ...parts(own),
  connectionGater: { denyDialMultiaddr: () => false, ...gater }, services: { ping: ours.ping(), ...relayed && { identify: ours.identify() }, ...services }, ...more
})
const peer = (services = {}, more = {}) => js.createLibp2p({
  addresses: { listen: ['/ip4/127.0.0.1/tcp/0/ws'] }, transports: [js.webSockets()], connectionEncrypters: [js.noise()], streamMuxers: [js.yamux()],
  connectionManager: { inboundConnectionThreshold: 10000 }, connectionGater: { denyDialMultiaddr: () => false },
  services: { ping: js.ping({ maxInboundStreams: 100 }), ...services }, ...more
})
const relay = () => peer({ identify: js.identify(), relay: circuitRelayServer({ reservations: { applyDefaultLimit: false } }) })
const guest = () => js.createLibp2p({
  transports: [js.webSockets(), js.circuitRelayTransport()], connectionEncrypters: [js.noise()], streamMuxers: [js.yamux()],
  connectionGater: { denyDialMultiaddr: () => false }, services: { identify: js.identify(), ping: js.ping() }
})
const at = node => ours.multiaddr(String(node.getMultiaddrs()[0]))
const signal = (ms = 8000) => AbortSignal.timeout(ms)
const stop = (...nodes) => Promise.all(nodes.map(node => node?.stop()))
async function reserve (node, via) {
  await node.listen([ours.multiaddr(at(via) + '/p2p-circuit')])
  await until(() => node.getMultiaddrs().some(a => String(a).includes('/p2p-circuit')), 'a place at the relay')
  return js.multiaddr(`${at(via)}/p2p-circuit/p2p/${node.peerId}`)
}

const inbound = ['denyInboundRelayedConnection', 'denyInboundConnection', 'denyInboundEncryptedConnection', 'denyInboundUpgradedConnection']
const outbound = ['denyDialPeer', 'denyDialMultiaddr', 'denyOutboundConnection', 'denyOutboundEncryptedConnection', 'denyOutboundUpgradedConnection']
// Everything that isn't a clear no to the denial
const refusals = { true: () => true, throws: () => { throw Error('gater') }, rejects: async () => { throw Error('gater') }, 'never answers': () => new Promise(() => {}) }

for (const own of [false, true]) {
  const who = own ? 'the page carries' : 'the swarm carries'
  test(`every gate of a dial that ${who} refuses if it says so, fails or never answers`, async () => {
    const there = await peer()
    let calls = []
    let refuse = {}
    const gater = Object.fromEntries(outbound.map(name => [name, (...args) => { calls.push([name, args]); return refuse[name]?.() ?? false }]))
    const node = await make({ own, gater, connectionManager: { dialTimeout: 500, addressDialTimeout: 500 } })
    try {
      const conn = await node.dial(at(there))
      assert.deepEqual(calls.map(([name]) => name), outbound)
      const last = calls.filter(([, args]) => args[1]).map(([, args]) => args[1])
      // One object for all of them, which a gater can keep something with
      assert.ok(last.length === 3 && last.every(c => c === last[0]))
      assert.ok(calls.slice(2).every(([, [id]]) => id.equals(there.peerId)))
      assert.deepEqual([last[0].direction, last[0].remoteAddr.equals(at(there)), last[0].timeline.open > 0, last[0].status], ['outbound', true, true, 'open'])
      assert.equal(conn.timeline, last[0].timeline)
      await conn.close()
      assert.notEqual(last[0].status, 'open')
      for (const name of outbound) {
        for (const [how, fn] of Object.entries(refusals)) {
          await until(() => !there.getConnections().length, 'the last one is gone')
          calls = []
          refuse = { [name]: fn }
          const opened = []
          const note = ({ detail }) => opened.push(detail)
          node.addEventListener('connection:open', note)
          const from = Date.now()
          await assert.rejects(node.dial(at(there), { signal: signal(1000) }), undefined, `${name} ${how}`)
          assert.ok(Date.now() - from < 1500, `${name} ${how} ${Date.now() - from}`)
          assert.equal(calls.at(-1)[0], name, how)
          // Nothing is left on either side.
          await until(() => !there.getConnections().length, `${name} ${how}: the other side hears of it`)
          assert.deepEqual([opened, node.getConnections()], [[], []])
          node.removeEventListener('connection:open', note)
        }
      }
      refuse = {}
      assert.ok(await node.services.ping.ping(at(there), { signal: signal() }) >= 0)
    } finally { await stop(node, there) }
  })

  test(`every gate of what comes through a relay that ${who} refuses likewise`, async () => {
    const [middle, caller] = [await relay(), await guest()]
    let calls = []
    let refuse = {}
    const gater = Object.fromEntries(inbound.map(name => [name, (...args) => { calls.push([name, args]); return refuse[name]?.() ?? false }]))
    const node = await make({ own, relayed: true, gater, connectionManager: { inboundUpgradeTimeout: 500, inboundConnectionThreshold: 1000 } })
    try {
      const addr = await reserve(node, middle)
      const come = () => caller.dial(addr, { signal: signal(3000) })
      const conn = await come()
      assert.ok(await caller.services.ping.ping(addr, { signal: signal() }) >= 0)
      assert.deepEqual(calls.map(([name]) => name), inbound)
      assert.deepEqual(calls[0][1].map(String), [middle.peerId, caller.peerId].map(String))
      const given = calls.slice(1).map(([, args]) => args.at(-1))
      assert.ok(given.every(c => c === given[0] && c.direction === 'inbound' && c.remoteAddr.equals(at(middle).encapsulate('/p2p-circuit/p2p/' + caller.peerId))))
      assert.ok(calls.slice(2).every(([, [id]]) => id.equals(caller.peerId)))
      await conn.close()
      for (const name of inbound) {
        for (const [how, fn] of Object.entries(refusals)) {
          await until(() => node.getConnections().length === 1, 'the last one is gone')
          calls = []
          refuse = { [name]: fn }
          const opened = []
          const note = ({ detail }) => opened.push(detail)
          node.addEventListener('connection:open', note)
          // The caller may be done before we have asked, and hears of the end then.
          const made = await come().catch(() => {})
          await until(() => !made || made.status !== 'open', `${name} ${how}: the caller hears of it`)
          await until(() => calls.at(-1)?.[0] === name, `${name} ${how}: ${calls.map(c => c[0])}`)
          assert.deepEqual([opened, node.getConnections().length], [[], 1])
          node.removeEventListener('connection:open', note)
          if (name === inbound[0]) assert.ok(!made, how)
        }
      }
      refuse = {}
      await until(() => node.getConnections().length === 1, 'the last one is gone')
      assert.ok(await caller.services.ping.ping(addr, { signal: signal() }) >= 0)
    } finally { await stop(caller, node, middle) }
  })

  test(`a relay that names somebody else than who comes is found out, ${who}`, async () => {
    const [middle, caller] = [await relay(), await guest()]
    const asked = []
    const node = await make({ own, relayed: true, gater: { denyInboundRelayedConnection: (relay, id) => { asked.push(String(id)); return false } } })
    try {
      await reserve(node, middle)
      const other = js.peerIdFromPrivateKey(await js.generateKeyPair('Ed25519'))
      const encrypter = js.noise()
      const come = async (named, key) => {
        const [conn] = middle.getConnections(node.peerId)
        const stream = await conn.newStream('/libp2p/circuit/relay/0.2.0/stop')
        const lp = lpStream(stream)
        const id = named.toMultihash().bytes
        await lp.write(Uint8Array.from([8, 0, 18, id.length + 2, 10, id.length, ...id]))
        const answer = (await lp.read({ signal: signal() })).subarray()
        const raw = lp.unwrap()
        raw.send(new TextEncoder().encode('\x13/multistream/1.0.0\n\x07/noise\n'))
        const names = lpStream(raw)
        for (let i = 0; i < 2; i++) await names.read({ signal: signal() })
        const { logger } = caller.components ?? {}
        const secured = encrypter({ privateKey: key, logger: logger ?? { forComponent: () => js.defaultLogger().forComponent('test') }, upgrader: { getStreamMuxers: () => new Map() } })
        await secured.secureOutbound(names.unwrap(), { signal: signal(), remotePeer: node.peerId }).catch(() => {})
        return [answer, raw]
      }
      const key = await js.generateKeyPair('Ed25519')
      const opened = []
      node.addEventListener('connection:open', ({ detail }) => opened.push(detail))
      const [answer, raw] = await come(other, key)
      assert.deepEqual([...answer], [8, 1, 32, 100])
      await until(() => raw.status !== 'open' || raw.remoteWriteStatus === 'closed', 'the end of it')
      assert.deepEqual([asked, opened, node.getConnections().length], [[String(other)], [], 1])
    } finally { await stop(caller, node, middle) }
  })
}

test('a gater can end a connection itself', async () => {
  const there = await peer()
  for (const own of [false, true]) {
    for (const how of ['abort', 'close']) {
      const node = await make({ own, gater: { denyOutboundEncryptedConnection: async (_, conn) => { conn[how](how === 'abort' ? Error('no') : undefined)?.catch?.(() => {}) } } })
      try {
        await assert.rejects(node.dial(at(there), { signal: signal(3000) }))
        await until(() => !there.getConnections().length, 'the other side hears of it')
        assert.equal(node.getConnections().length, 0)
      } finally { await node.stop() }
    }
  }
  await there.stop()
})

test('a relay that asks and leaves, over and over, takes no decision away from others', async () => {
  const [middle, there, caller] = [await relay(), await peer(), await guest()]
  let asked = 0
  let hold = true
  const node = await make({ relayed: true, gater: { denyInboundRelayedConnection: () => { asked++; return hold ? new Promise(() => {}) : false }, denyOutboundConnection: async () => false } })
  try {
    const addr = await reserve(node, middle)
    const [conn] = middle.getConnections(node.peerId)
    const id = caller.peerId.toMultihash().bytes
    for (let i = 0; i < 400; i++) {
      const stream = await conn.newStream('/libp2p/circuit/relay/0.2.0/stop', { maxOutboundStreams: 1000 })
      await lpStream(stream).write(Uint8Array.from([8, 0, 18, id.length + 2, 10, id.length, ...id]))
      setTimeout(() => stream.abort(Error('gone')), 20)
      if (i % 20 === 0) await wait(5)
    }
    await until(() => asked, 'the gater is asked')
    // Its share, and no more than that
    assert.ok(asked <= 32, String(asked))
    assert.ok(await node.services.ping.ping(at(there), { signal: signal(2000) }) >= 0)
    // What was asked in vain is forgotten.
    hold = false
    await wait(5500)
    assert.ok(await caller.services.ping.ping(addr, { signal: signal() }) >= 0)
  } finally { await stop(caller, node, middle, there) }
})

test('no more upgrades wait at once than the limit, and their places come back', async () => {
  const [middle, caller] = [await relay(), await guest()]
  for (const own of [false, true]) {
    const node = await make({ own, relayed: true, connectionManager: { maxIncomingPendingConnections: 4, inboundUpgradeTimeout: 1500 } })
    try {
      const addr = await reserve(node, middle)
      const [conn] = middle.getConnections(node.peerId)
      const id = caller.peerId.toMultihash().bytes
      // They are let in, and say nothing more.
      const answers = await Promise.all(Array.from({ length: 12 }, async () => {
        const lp = lpStream(await conn.newStream('/libp2p/circuit/relay/0.2.0/stop', { maxOutboundStreams: 1000 }))
        await lp.write(Uint8Array.from([8, 0, 18, id.length + 2, 10, id.length, ...id]))
        return [(await lp.read({ signal: signal() }).catch(() => [])).subarray?.().at(-1), lp.unwrap()]
      }))
      // The page answers before it looks for a place, as js-libp2p does. Then it ends what has none.
      await wait(300)
      const open = answers.filter(([code, stream]) => code === 100 && stream.status === 'open' && stream.remoteWriteStatus !== 'closed')
      assert.equal(open.length, 4, String(own))
      await until(() => open.every(([, stream]) => stream.status !== 'open' || stream.remoteWriteStatus === 'closed'), 'the stalled ones end')
      assert.ok(await caller.services.ping.ping(addr, { signal: signal() }) >= 0)
    } finally {
      await node.stop()
      for (const c of caller.getConnections()) c.abort(Error('again'))
    }
  }
  await stop(caller, middle)
})

test('the defaults are those of js-libp2p in browsers', async () => {
  const node = await make()
  assert.equal(node.components?.connectionManager?.getMaxConnections() ?? 100, 100)
  // A server that never answers: as many dials as may run at once get there.
  let open = 0
  const server = createServer(socket => { open++; socket.on('error', () => {}) }).listen(0, '127.0.0.1')
  await new Promise(resolve => server.once('listening', resolve))
  const { port } = server.address()
  const dials = Array.from({ length: 70 }, async (_, i) => node.dial(ours.multiaddr(`/ip4/127.0.0.1/tcp/${port}/ws/p2p/${ours.peerIdFromPrivateKey(await ours.generateKeyPair('Ed25519'))}`), { signal: signal(3000) }).catch(() => i))
  await wait(1500)
  assert.deepEqual([open, node.getDialQueue().length], [50, 70])
  await Promise.all(dials)
  await node.stop()
  server.close()
})

test('a full node takes no more, prunes what it dials beyond, and has room again afterwards', async () => {
  const peers = await Promise.all(Array.from({ length: 110 }, () => peer()))
  const [middle, caller] = [await relay(), await guest()]
  const node = await make({ relayed: true })
  try {
    const addr = await reserve(node, middle)
    // One is the relay.
    for (const p of peers.slice(0, 99)) await node.dial(at(p), { signal: signal() })
    assert.equal(node.getConnections().length, 100)
    const late = await caller.dial(addr, { signal: signal(3000) }).catch(() => {})
    await until(() => !late || late.status !== 'open', 'a full node lets nobody in')
    const pings = () => Promise.all(node.getConnections().map(c => node.services.ping.ping(c.remotePeer, { signal: signal() })))
    assert.equal((await pings()).length, 100)
    const pruned = []
    node.addEventListener('connection:prune', ({ detail }) => pruned.push(...detail))
    for (const p of peers.slice(99)) await node.dial(at(p), { signal: signal() }).catch(() => {})
    await until(() => pruned.length >= 11 && node.getConnections().length === 100, `pruned ${pruned.length}, left ${node.getConnections().length}`)
    // The rest still work, and once a place is free there is room again, also for who comes.
    assert.equal((await pings()).length, 100)
    if (!node.getConnections(middle.peerId).length) await reserve(node, middle)
    for (const c of node.getConnections().filter(c => !c.remotePeer.equals(middle.peerId)).slice(0, 10)) await c.close()
    assert.ok(await caller.services.ping.ping(addr, { signal: signal() }) >= 0)
    assert.equal(node.getConnections().length, 91)
  } finally { await stop(node, caller, middle, ...peers) }
})

// When a peer that a node wants to keep has gone: each try comes to a server that hangs up at once.
async function returns (module, extra) {
  const there = await peer()
  const { port } = at(there).nodeAddress?.() ?? { port: +String(at(there)).split('/')[4] }
  const node = await module.createLibp2p({
    transports: [module.webSockets()], connectionEncrypters: [module.noise()], streamMuxers: [module.yamux()], connectionGater: { denyDialMultiaddr: () => false },
    connectionManager: { reconnectRetries: 3, reconnectRetryInterval: 300, reconnectBackoffFactor: 2 }, ...extra
  })
  const tries = []
  let server
  try {
    const conn = await node.dial(module.multiaddr(String(at(there))))
    await node.peerStore.merge(conn.remotePeer, { multiaddrs: [module.multiaddr(String(at(there)))], tags: { 'keep-alive-test': { value: 1 } } })
    const failed = new Promise(resolve => node.addEventListener('peer:reconnect-failure', resolve, { once: true }))
    const left = new Promise(resolve => node.addEventListener('peer:disconnect', () => resolve(Date.now()), { once: true }))
    await there.stop()
    server = createServer(socket => { tries.push(Date.now()); socket.on('error', () => {}); socket.destroy() }).listen(port, '127.0.0.1')
    const from = await left
    await failed
    const { tags } = await node.peerStore.get(conn.remotePeer)
    return { waits: tries.map((t, i) => t - (tries[i - 1] ?? from)), tags: tags.size }
  } finally {
    await node.stop()
    server?.close()
  }
}
test('a lost peer is dialled again after the times that were set, like js-libp2p does it', async () => {
  const [mine, theirs] = await Promise.all([returns(ours), returns(js)])
  for (const [who, { waits, tags }] of Object.entries({ mine, theirs })) {
    // The first one may come before the server is there.
    const last = waits.slice(-3)
    assert.ok(waits.length >= 3 && waits.length <= 4, `${who} ${waits}`)
    for (const [i, ms] of [300, 600, 1200].entries()) assert.ok(last[i] >= ms - 20 && last[i] < ms + 400, `${who} ${waits}`)
    assert.equal(tags, 0)
  }
})
test('of many lost peers only as many as allowed are dialled at once', async () => {
  const peers = await Promise.all(Array.from({ length: 12 }, () => peer()))
  let [open, most, all] = [0, 0, 0]
  // Node's WebSocket leaves its socket open for a while when it is closed early, so this counts what we have of them.
  const Native = globalThis.WebSocket
  globalThis.WebSocket = class extends Native {
    constructor (...args) { super(...args); all++; most = Math.max(most, ++open) }
    close (...args) { if (!this.left) open--; this.left = true; super.close(...args) }
  }
  const node = await make({ connectionManager: { reconnectRetries: 0, maxParallelReconnects: 5, addressDialTimeout: 400 } })
  const servers = []
  try {
    for (const p of peers) {
      await node.dial(at(p))
      await node.peerStore.merge(ours.peerIdFromString(String(p.peerId)), { multiaddrs: [at(p)], tags: { 'keep-alive-test': { value: 1 } } })
    }
    const ports = peers.map(p => +String(at(p)).split('/')[4])
    // They hold on to whoever comes.
    const held = port => new Promise(resolve => {
      const server = createServer(socket => socket.on('error', () => {}))
      servers.push(server.listen(port, '127.0.0.1', resolve))
    })
    let failed = 0
    node.addEventListener('peer:reconnect-failure', () => failed++)
    assert.equal(node.getConnections().length, 12)
    ;[most, all] = [0, 0]
    open = 0
    await Promise.all(peers.map(p => p.stop().catch(() => {})))
    await Promise.all(ports.map(held))
    await until(() => failed === 12, 'all of them fail')
    assert.ok(most <= 5 && all >= 12, `${most} at once of ${all}`)
  } finally {
    globalThis.WebSocket = Native
    await node.stop()
    for (const s of servers) s.close()
  }
})

test('the peer store forgets the oldest peers beyond its limit, but none that is connected or tagged', async () => {
  const datastore = new MemoryDatastore()
  const there = await peer()
  let node = await make({ datastore })
  const some = async () => ours.peerIdFromPrivateKey(await ours.generateKeyPair('Ed25519'))
  const known = async id => node.peerStore.has(id)
  const count = async () => { let n = 0; for await (const _ of datastore.queryKeys({ prefix: '/peers/' })) n++; return n }
  try {
    const { remotePeer } = await node.dial(at(there))
    const [first, tagged] = [await some(), await some()]
    const addr = ours.multiaddr('/ip4/1.2.3.4/tcp/1/ws')
    await node.peerStore.merge(first, { multiaddrs: [addr] })
    await node.peerStore.merge(tagged, { multiaddrs: [addr], tags: { mine: { value: 1 } } })
    let last
    for (let i = 0; i < 4300; i++) await node.peerStore.merge(last = await some(), { multiaddrs: [addr] })
    await wait(50)
    const size = await count()
    // The node's own entry isn't counted.
    assert.ok(size <= 4097 && size >= 4000, String(size))
    assert.deepEqual([await known(remotePeer), await known(tagged), await known(last), await known(first)], [true, true, true, false])
    // The ones from before count as well.
    await node.stop()
    node = await make({ datastore })
    for (let i = 0; i < 50; i++) await node.peerStore.merge(last = await some(), { multiaddrs: [addr] })
    await wait(50)
    assert.ok(await count() <= 4097, String(await count()))
    assert.deepEqual([await known(tagged), await known(last)], [true, true])
  } finally { await stop(node, there) }
})

const io = { write: data => data.length, done () {}, async fin () {} }
test('a reader takes nothing while nobody asks, and copies what comes in pieces only now and then', async () => {
  const stream = new Stream(1, '/a', 'inbound', io)
  const input = messages(stream, 4 * MiB)
  const first = input.read()
  stream.onData(Uint8Array.of(1, 7, 1, 8))
  assert.deepEqual([...await first], [7])
  // The second message is here already, and what comes now waits in the stream, up to its limit.
  stream.onData(new Uint8Array(3 * MiB))
  assert.equal(stream.readBufferLength, 3 * MiB)
  assert.deepEqual([...await input.read()], [8])
  stream.onData(new Uint8Array(2 * MiB))
  assert.deepEqual([stream.status, stream.readBufferLength], ['aborted', 0])

  const slow = new Stream(2, '/a', 'inbound', io)
  const long = messages(slow, 4 * MiB).read()
  const size = 4 * MiB - 1
  const all = Uint8Array.from([size & 127 | 128, size >> 7 & 127 | 128, size >> 14 & 127 | 128, size >> 21, ...new Uint8Array(0)])
  slow.onData(all)
  const from = performance.now()
  for (let n = 0; n < size; n += 64) slow.onData(new Uint8Array(Math.min(64, size - n)))
  assert.equal((await long).length, size)
  // 65536 pieces. Copying all for each of them would be 128 GiB.
  assert.ok(performance.now() - from < 5000, String(performance.now() - from))

  // Somebody asks, and gets no end.
  const never = new Stream(3, '/a', 'inbound', io)
  const endless = reader(never, () => undefined).read()
  for (let i = 0; i < 9; i++) never.onData(new Uint8Array(MiB))
  await assert.rejects(endless, { name: 'StreamBufferError' })
  // What comes after the last part goes to who reads next, in order.
  const shared = new Stream(4, '/a', 'inbound', io)
  const one = messages(shared, 10)
  const part = one.read()
  shared.onData(Uint8Array.of(1, 5, 1, 2))
  await part
  shared.onData(Uint8Array.of(3, 4))
  one.done()
  const rest = []
  shared.addEventListener('message', ({ data }) => rest.push(...data.subarray()))
  await wait(10)
  assert.deepEqual(rest, [1, 2, 3, 4])
})

test('a text frame ends a connection, and no number in it is taken for a size', async () => {
  const server = new WebSocketServer({ port: 0, host: '127.0.0.1' })
  await new Promise(resolve => server.once('listening', resolve))
  const closed = []
  server.on('connection', ws => { const from = Date.now(); ws.on('close', () => closed.push(Date.now() - from)); ws.on('error', () => {}); ws.send('1000000000') })
  const { rss } = process.memoryUsage()
  for (const own of [false, true]) {
    const node = await make({ own })
    await assert.rejects(node.dial(ours.multiaddr(`/ip4/127.0.0.1/tcp/${server.address().port}/ws`), { signal: signal(5000) }))
    await until(() => closed.length, 'the socket closes')
    assert.ok(closed.pop() < 1000, String(own))
    await node.stop()
  }
  assert.ok(process.memoryUsage().rss - rss < 200 * MiB)
  server.close()
})

test('what a page leaves unread on connections of its own counts with the rest, and the greedy peer pays', async () => {
  const [greedy, honest] = [await peer(), await peer()]
  const node = await make({ own: true })
  const streams = []
  const { Unread } = await import('../unread.js')
  try {
    await node.handle('/hoard', stream => { streams.push(stream); stream.pause() }, { maxInboundStreams: 100 })
    const reach = async p => { await node.dial(at(p)); await until(() => p.getConnections().length, 'it is there'); return p.getConnections()[0] }
    const send = async (conn, size) => {
      const stream = await conn.newStream('/hoard', { maxOutboundStreams: 100 })
      for (let n = 0; n < size && stream.status === 'open'; n += 65536) if (!stream.send(new Uint8Array(65536))) await stream.onDrain({ signal: signal(20000) }).catch(() => {})
      return stream
    }
    const [a, b] = [await reach(honest), await reach(greedy)]
    await send(a, 3 * MiB)
    await until(() => streams[0]?.readBufferLength === 3 * MiB, 'the honest data is there')
    await Promise.all(Array.from({ length: 24 }, () => send(b, 3.5 * MiB)))
    await wait(300)
    const held = streams.reduce((n, s) => n + s.readBufferLength, 0)
    assert.ok(held <= 64 * MiB && held > 50 * MiB, String(held / MiB))
    assert.deepEqual([streams[0].status, streams[0].readBufferLength], ['open', 3 * MiB])
    assert.ok(streams.some(s => s.status === 'aborted'))
    assert.ok(await node.services.ping.ping(honest.peerId, { signal: signal() }) >= 0)
    // All of it comes back.
    for (const c of node.getConnections()) await c.close()
    let dropped = 0
    const rest = new Unread(() => { dropped++; rest.end() })
    rest.add(64 * MiB)
    assert.equal(dropped, 0)
    rest.end()
  } finally { await stop(node, greedy, honest) }
})

test('a WebRTC or WebTransport connection has at most 256 streams, and a node 32 such connections', async () => {
  const pipe = () => ({ readable: new ReadableStream(), writable: new WritableStream() })
  const native = globalThis.WebTransport
  const made = []
  globalThis.WebTransport = class {
    ready = Promise.resolve()
    closed = new Promise(resolve => { this.close = resolve })
    incomingBidirectionalStreams = new ReadableStream({ start: control => { this.come = () => control.enqueue(pipe()) } })
    constructor () { made.push(this) }
    async createBidirectionalStream () { return pipe() }
  }
  const memory = new Uint8Array(64)
  const { imports: host, stop: end } = sessions((p, n) => memory.subarray(p, p + n), () => {}, () => ({ options: {}, reached () {} }), () => [0, []])
  const events = () => { const all = []; for (let e; (e = host.web_next(1));) all.push(Number(e & 15n)); return all }
  try {
    const [one, two] = [host.web_session(1, 0, 1, 0, 0), host.web_session(1, 0, 1, 0, 0)]
    for (const id of [one, two]) host.web_session_proven(id, 0, 1)
    // The first one is for the handshake. We go without what is too much, and the connection stays.
    for (let i = 0; i < 255; i++) assert.ok(host.web_stream(one))
    assert.equal(host.web_stream(one), 0n)
    await wait(20)
    assert.ok(!events().includes(1))
    // A peer that opens too many loses it.
    for (let i = 0; i < 300; i++) made[1].come()
    await wait(50)
    assert.equal(events().filter(tag => tag === 1).length, 1)
    assert.equal(host.web_stream(two), 0n)
    assert.ok(host.stream !== null && host.web_put(one, 1n, 0, 1) >= 0)
    const more = Array.from({ length: 40 }, () => host.web_session(1, 0, 1, 0, 0)).filter(Boolean)
    assert.equal(more.length, 31)
    host.web_hangup(more[0])
    assert.ok(host.web_session(1, 0, 1, 0, 0))
  } finally {
    end()
    globalThis.WebTransport = native
  }
})

// Two ends of a connection in memory. `leave` ends it from the outbound side after so many writes of both.
function pair (leave) {
  const log = Object.assign(() => {}, { error () {}, trace () {}, newScope: () => log })
  let writes = 0
  const ends = ['outbound', 'inbound'].map((direction, i) => {
    const other = fn => setTimeout(() => fn(ends[1 - i]))
    return Object.assign(new Stream('', '', direction, {
      write (data) {
        const copy = data.slice()
        other(end => end.onData(copy))
        if (++writes === leave) setTimeout(() => ends[0].abort(Error('left')))
        return data.length
      },
      async fin () { other(end => { end.remoteEnd(); end.finish() }) },
      done () { other(end => end.finish()) }
    }), { remoteAddr: ours.multiaddr('/ip4/127.0.0.1/tcp/4001/ws'), log })
  })
  return ends
}
async function carrier (gater) {
  let parts
  const node = await make({ own: false, gater, connectionManager: { maxConnections: 5000, inboundConnectionThreshold: 1e6, maxIncomingPendingConnections: 1000 }, services: { parts: c => { parts = c; return {} } } })
  // With a muxer of the page's making the page carries the connection, with the Noise of the module.
  const opts = () => ({ signal: signal(), muxerFactory: ours.yamux()() })
  return { node, parts, dial: conn => parts.upgrader.upgradeOutbound(conn, opts()), take: conn => parts.upgrader.upgradeInbound(conn, opts()) }
}

test('a peer that leaves in the middle of anything leaves no handshake and no muxer behind', async () => {
  await until(() => kept.count === 0, 'the tests before this one have left nothing')
  const slowly = () => wait(5).then(() => false)
  const [plain, slow] = [await carrier(), await carrier({ denyInboundEncryptedConnection: slowly, denyOutboundEncryptedConnection: slowly, denyInboundUpgradedConnection: slowly, denyOutboundUpgradedConnection: slowly })]
  try {
    const ends = new Set()
    for (const [a, b] of [[plain, slow], [slow, plain], [slow, slow]]) {
      for (let leave = 1; leave <= 12; leave++) {
        const [x, y] = pair(leave)
        const made = await Promise.allSettled([a.dial(x), b.take(y)])
        ends.add(made.map(r => r.status).join())
        x.abort(Error('left'))
      }
    }
    // Some have come in first, and some haven't.
    assert.ok(ends.size > 1, [...ends].join(' '))
    await until(() => kept.count === 0, `${kept.count} are left`)
    // The dial is given up while the module still loads what it needs.
    const over = new AbortController()
    const given = ours.noise()(plain.parts).secureOutbound(pair()[0], { signal: over.signal })
    over.abort(Error('given up'))
    await assert.rejects(given, { message: 'given up' })
    assert.equal(kept.count, 0)
    // The handshake is done, and the gater still thinks. It took a thousand of these to stop a page.
    for (let i = 0; i < 1100; i++) {
      const [x, y] = pair()
      const refused = assert.rejects(slow.take(y))
      await plain.dial(x)
      x.abort(Error('left'))
      await refused
    }
    await until(() => kept.count === 0, `${kept.count} are left`)
    assert.deepEqual([plain.node.getConnections(), slow.node.getConnections()], [[], []])
  } finally { await stop(plain.node, slow.node) }
})

test('a page refuses to carry more connections than it has room for, and those that it has go on', async () => {
  const [a, b] = [await carrier(), await carrier()]
  const muxers = []
  try {
    // Both ends are in this page, so each connection has four of the 800.
    for (let i = 0; i < 200; i++) {
      const [x, y] = pair()
      await Promise.all([a.dial(x), b.take(y)])
    }
    assert.equal(kept.count, 800)
    const [x, y] = pair()
    const [out, into] = await Promise.allSettled([a.dial(x), b.take(y)])
    assert.match(String(out.reason), /too many connections/)
    assert.match(String(into.reason), /too many connections/)
    assert.deepEqual([x.status, y.status, kept.count], ['aborted', 'aborted', 800])
    // Whoever has got through the handshake still gets a muxer.
    for (let i = 0; i < 200; i++) muxers.push(ours.yamux()().createStreamMuxer(pair()[0]))
    assert.throws(() => ours.yamux()().createStreamMuxer(pair()[0]), { name: 'ConnectionFailedError' })
    assert.equal(kept.count, 1000)
    assert.ok(await a.node.services.ping.ping(b.node.peerId, { signal: signal() }) >= 0)
    // A connection of the swarm needs none of it.
    const there = await peer()
    try { assert.ok(await a.node.services.ping.ping(at(there), { signal: signal() }) >= 0) } finally { await there.stop() }
    // Blood itself doesn't stop either when its table is full.
    const more = Array.from({ length: 40 }, () => invoke((e, p, n) => e.web_mux(0, p, n), ours.yamux()().settings)[0])
    assert.ok(more.some(Boolean) && more.at(-1) === 0n)
    for (const handle of more.filter(Boolean)) invoke(e => e.web_yamux(handle, 6, 0, 0, 0))
    for (const muxer of muxers) muxer.abort(Error('done'))
    for (const conn of a.node.getConnections()) conn.abort(Error('done'))
    await until(() => kept.count === 0, `${kept.count} are left`)
    const [again, back] = pair()
    await Promise.all([a.dial(again), b.take(back)])
    assert.ok(await a.node.services.ping.ping(b.node.peerId, { signal: signal() }) >= 0)
  } finally { await stop(a.node, b.node) }
  await until(() => kept.count === 0, 'nodes that stop leave nothing')
})
