// Behaviour that js-libp2p's specs check in private fields, seen from outside. known.mjs names these tests.
import './env.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { getEventListeners } from 'node:events'
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import { echoStream, multiaddrConnectionPair } from '@libp2p/utils'
import { multiaddr as jsMultiaddr } from '@multiformats/multiaddr'
import { MemoryDatastore } from 'datastore-core/memory'
import { Peer as Stored } from '../node_modules/@libp2p/peer-store/dist/src/pb/peer.js'
import { ConnectionMonitor } from '../monitor.js'
import { Connection } from '../connection.js'
import { Events, moved } from '../stream.js'
import { ConnectionManager, ConnectionPruner } from '../manager.js'
import { Upgrader } from '../upgrader.js'
import { persistentPeerStore } from '../store.js'
import { TypedEventEmitter, defaultLogger, generateKeyPair, multiaddr, peerIdFromMultihash, peerIdFromPrivateKey, publicKeyToProtobuf } from '../index.js'

const logger = defaultLogger()
const newPeer = async (type = 'Ed25519') => peerIdFromPrivateKey(await generateKeyPair(type))
const pause = ms => new Promise(resolve => setTimeout(resolve, ms))
setFlagsFromString('--expose_gc')
const gc = runInNewContext('gc')

test('every ping gives its time limit back', async () => {
  const limits = []
  const listeners = []
  const measured = []
  const failures = []
  let last
  const connection = {
    async newStream (protocol, { signal }) {
      if (last) listeners.push(getEventListeners(last, 'abort').length)
      last = signal
      limits.push(new WeakRef(signal))
      return echoStream()
    },
    abort: err => failures.push(err)
  }
  const monitor = new ConnectionMonitor({
    logger, connectionManager: { getConnections: () => [connection] }, metrics: { registerMetricGroup: () => ({ update: row => measured.push(row) }) }
  }, { pingInterval: 20, pingTimeout: { minTimeout: 200, maxTimeout: 200 } })
  monitor.start()
  try {
    while (limits.length < 20) await pause(10)
    assert.deepEqual(failures, [])
    assert.ok(connection.rtt >= 0)
    assert.ok(listeners.every(n => n === 0), 'listeners left: ' + listeners)
    assert.ok(measured.length >= 19 && measured.every(row => row.success >= 0), 'each ping is measured once')
    // The first ones are long over. The monitor still runs, and must not hold them.
    await pause(300)
    gc()
    await pause(10)
    gc()
    assert.deepEqual(limits.slice(0, 15).filter(ref => ref.deref()).length, 0, 'limits still held')
  } finally { monitor.stop() }
})

test('a late ping ends a connection only once nothing moves on it any more', async () => {
  const muxer = Object.assign(new Events(), { status: 'open', streams: [], createStream: ({ signal }) => new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason))) })
  const maConn = Object.assign(new Events(), { status: 'open', timeline: {}, log: logger.forComponent('test'), remoteAddr: multiaddr('/ip4/127.0.0.1/tcp/1/ws') })
  const conn = new Connection({}, { id: '1', remotePeer: await newPeer(), maConn, muxer })
  let open = 0
  let most = 0
  conn.newStream = async (protocol, { signal }) => {
    most = Math.max(most, ++open)
    try { await muxer.createStream({ signal }) } finally { open-- }
  }
  let ended
  conn.abort = err => { ended ??= [Date.now(), err.name] }
  const monitor = new ConnectionMonitor({ logger, connectionManager: { getConnections: () => [conn] } }, { pingInterval: 50, pingTimeout: { minTimeout: 100, maxTimeout: 100 } })
  const busy = setInterval(() => moved(muxer), 10)
  monitor.start()
  try {
    await pause(600)
    assert.equal(ended, undefined)
    assert.equal(most, 1, 'one ping at a time')
    clearInterval(busy)
    const still = Date.now()
    while (!ended && Date.now() < still + 2000) await pause(5)
    assert.equal(ended?.[1], 'TimeoutError')
    assert.ok(ended[0] - still < 500, `ended after ${ended[0] - still} ms`)
  } finally {
    clearInterval(busy)
    monitor.stop()
  }
})

test('allow and deny lists take addresses and networks', async () => {
  const peerId = await newPeer()
  const events = new TypedEventEmitter()
  const at = ip => jsMultiaddr(`/ip${ip.includes(':') ? 6 : 4}/${ip}/tcp/4001`)
  const nets = ['/ip4/83.13.55.32', '/ip4/83.13.56.32/ipcidr/32', '/ip4/192.168.1.1/ipcidr/24', '/ip6/2001::0/ipcidr/64']
  const inside = ['83.13.55.32', '83.13.56.32', '192.168.1.0', '192.168.1.255', '2001::ffff']
  const outside = ['83.13.55.33', '83.13.56.31', '192.168.2.1', '192.168.0.255', '2001:0:0:1::1']
  // As text, from our multiaddr and from js-libp2p's
  for (const form of [String, multiaddr, jsMultiaddr]) {
    const init = { maxConnections: 1, maxIncomingPendingConnections: 0 }
    const accepts = (list, ip) => new ConnectionManager({ peerId, events: new TypedEventEmitter(), logger, peerStore: {} }, { ...init, ...list }).acceptIncomingConnection({ remoteAddr: at(ip) })
    // Nobody else gets in with a limit of 0, and nobody is kept out by an empty list.
    for (const ip of inside) assert.equal(accepts({ allow: nets.map(form) }, ip), true, ip)
    for (const ip of outside) assert.equal(accepts({ allow: nets.map(form) }, ip), false, ip)
    init.maxIncomingPendingConnections = 10
    for (const ip of inside) assert.equal(accepts({ deny: nets.map(form) }, ip), false, ip)
    for (const ip of outside) assert.equal(accepts({ deny: nets.map(form) }, ip), true, ip)

    const closed = []
    const connections = await Promise.all([...inside, ...outside].map(async ip => ({
      remotePeer: await newPeer(), remoteAddr: at(ip), streams: [], timeline: { open: 1 }, direction: 'inbound', close: async () => { closed.push(ip) }
    })))
    const pruned = new Promise(resolve => events.addEventListener('connection:prune', resolve, { once: true }))
    new ConnectionPruner({
      logger, events, peerStore: { get: async () => ({ tags: new Map() }) }, connectionManager: { getConnections: () => connections, getMaxConnections: () => 0 }
    }, { allow: nets.map(form) }).maybePruneConnections()
    await pruned
    assert.deepEqual(closed.sort(), [...outside].sort())
  }
  assert.throws(() => new ConnectionManager({ peerId, events, logger }, { deny: [jsMultiaddr('/ip4/1.2.3.4/ipcidr/33')] }), { message: 'Failed to parse mask' })
})

test('the gater can refuse a connection once it is encrypted', async () => {
  const [caller, listener] = [await newPeer(), await newPeer()]
  async function connect (outboundGater, inboundGater) {
    const opened = []
    const side = (peerId, remotePeer, connectionGater) => {
      const events = new TypedEventEmitter()
      events.addEventListener('connection:open', ({ detail }) => opened.push(String(detail.remotePeer)))
      const secure = async connection => ({ connection, remotePeer })
      return new Upgrader({ peerId, events, logger, connectionGater, connectionManager: { acceptIncomingConnection: () => true, afterUpgradeInbound () {} } }, {
        connectionEncrypters: [{ protocol: '/none', secureInbound: secure, secureOutbound: secure }], streamMuxers: []
      })
    }
    const [out, into] = multiaddrConnectionPair()
    const signal = AbortSignal.timeout(2000)
    const results = await Promise.allSettled([side(caller, listener, outboundGater).upgradeOutbound(out, { signal }), side(listener, caller, inboundGater).upgradeInbound(into, { signal })])
    for (const conn of [out, into]) conn.abort(Error('over'))
    return [...results.map(r => r.reason?.name), opened.length]
  }
  const asked = []
  const gater = (name, answer) => ({ [name]: (...args) => { asked.push([name, String(args[0]), typeof args[1].send]); return answer } })
  const [outbound, inbound] = ['denyOutboundEncryptedConnection', 'denyInboundEncryptedConnection']
  assert.deepEqual(await connect(gater(outbound, false), gater(inbound, false)), [undefined, undefined, 2])
  assert.deepEqual(asked.splice(0).sort(), [[inbound, String(caller), 'function'], [outbound, String(listener), 'function']])
  assert.deepEqual(await connect(gater(outbound, true), {}), ['ConnectionInterceptedError', undefined, 1])
  assert.deepEqual(await connect({}, gater(inbound, true)), [undefined, 'ConnectionInterceptedError', 1])
})

test('writes to one peer at the same time all count, and leave no lock', async () => {
  const locks = []
  const metrics = { registerMetric: name => ({ update: n => { if (name === 'libp2p_peer_store_locks') locks.push(n) } }) }
  const store = persistentPeerStore({ peerId: await newPeer(), events: new TypedEventEmitter(), datastore: new MemoryDatastore(), logger, metrics })
  const [id, other] = [await newPeer(), await newPeer()]
  assert.deepEqual(locks, [0])
  const ports = Array.from({ length: 10 }, (_, i) => 1000 + i)
  await Promise.all([...ports.map(port => store.merge(id, { multiaddrs: [multiaddr('/ip4/123.123.123.123/tcp/' + port)] })), store.merge(other, { protocols: ['/x'] })])
  assert.equal((await store.get(id)).addresses.length, ports.length)
  assert.deepEqual([Math.max(...locks), locks.at(-1)], [2, 0])
  await assert.rejects(store.get(await newPeer()), { name: 'NotFoundError' })
  assert.equal(locks.at(-1), 0)
})

test('the peer store writes down only public keys that the ID lacks', async () => {
  const datastore = new MemoryDatastore()
  const events = new TypedEventEmitter()
  const updates = []
  events.addEventListener('peer:update', ({ detail }) => updates.push(String(detail.peer.id)))
  const store = persistentPeerStore({ peerId: await newPeer(), events, datastore, logger })
  for (const type of ['Ed25519', 'secp256k1', 'RSA']) {
    const id = await newPeer(type)
    await store.save(id, { publicKey: id.publicKey })
    await store.save(id, { publicKey: id.publicKey })
    assert.deepEqual(updates.splice(0), [String(id)], 'the second write changes nothing')
    // Read by js-libp2p's own code
    const { value } = (await Array.fromAsync(datastore.query({}))).find(({ key }) => String(key).endsWith(id.toCID().toString()))
    const { publicKey } = Stored.decode(value)
    if (type !== 'RSA') assert.equal(publicKey, undefined)
    else {
      assert.deepEqual([...publicKey], [...publicKeyToProtobuf(id.publicKey)])
      assert.ok((await store.get(peerIdFromMultihash(id.toMultihash()))).id.publicKey.equals(id.publicKey))
    }
  }
})
