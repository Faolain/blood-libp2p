import './env.mjs'
import { test, mock } from 'node:test'
import assert from 'node:assert/strict'
import { multiaddr as upstream, isMultiaddr } from '@multiformats/multiaddr'
import { peerIdFromString as upstreamPeer } from '@libp2p/peer-id'
import * as upstreamIds from '@libp2p/peer-id'
import { inspect } from 'node:util'
import { expect } from 'chai'
import sinon from 'sinon'
import { CID } from 'multiformats/cid'
import { identity } from 'multiformats/hashes/identity'
import { isPeerId } from '@libp2p/interface'
import * as ours from '../index.js'
import * as js from './reference.js'
import * as upstreamKeys from '@libp2p/crypto/keys'
import { multiaddrConnectionPair } from '@libp2p/utils'
import { generateKeyPair as jsKey } from '@libp2p/crypto/keys'
import { generateKeyPair, createLibp2p, peerIdFromPrivateKey, multiaddr, webSockets } from '../index.js'
import { Stream } from '../stream.js'
import { invoke, bring } from '../values.js'
import { reactor, moduleForPage } from '../host.js'
import { proofs } from '../ed25519.js'
import { sessions } from '../sessions.js'
import { Guests } from '../plain-gossip.js'
import { pureJsCrypto } from './plugins.js'
import { RPC } from '../node_modules/@libp2p/gossipsub/dist/src/message/rpc.js'

test('foreign peers, multiaddrs, keys and signatures in both directions', async () => {
  const key = await generateKeyPair('Ed25519')
  const me = peerIdFromPrivateKey(key)
  const other = upstreamPeer(me.toString())
  assert.ok(isPeerId(me) && other.equals(me) && me.equals(other))
  const raw = '/ip4/127.0.0.1/tcp/1234/ws/p2p/' + me
  const ours = multiaddr(upstream(raw))
  assert.ok(isMultiaddr(ours) && upstream(raw).equals(ours) && upstream(ours).equals(ours) && ours.equals(upstream(raw)))
  const data = new Uint8Array([1, 42, 5])
  assert.ok(await other.publicKey.verify(data, await key.sign(data)))
  const foreign = await jsKey('Ed25519')
  const node = await createLibp2p({ transports: [webSockets()], privateKey: foreign, connectionGater: { denyDialMultiaddr: () => false } })
  try {
    assert.ok(await node.peerId.publicKey.verify(data, await foreign.sign(data)))
    assert.ok(await node.isDialable(upstream(raw)))
  } finally { await node.stop() }
})

test('IDs and keys are deeply equal and can be cloned, also next to those of js-libp2p', async () => {
  const taken = (expected, given) => sinon.stub().withArgs(expected).returns(true)(given) === true
  for (const [type, bits] of [['Ed25519'], ['secp256k1'], ['RSA', 2048]]) {
    const key = await jsKey(type, bits)
    const theirs = upstreamPeer(String(key.publicKey))
    const [a, b] = [0, 1].map(() => ours.peerIdFromString(String(theirs)))
    const other = peerIdFromPrivateKey(await generateKeyPair('Ed25519'))
    assert.deepStrictEqual(a, b)
    assert.notDeepStrictEqual(a, other)
    assert.deepStrictEqual(ours.privateKeyFromRaw(key.raw), ours.privateKeyFromRaw(key.raw))
    expect(a.toMultihash()).to.deep.equal(theirs.toMultihash())
    assert.ok(taken(theirs.toMultihash(), a.toMultihash()))
    // js-libp2p's secp256k1 keys show the longer form as well, which ours don't have.
    if (type !== 'secp256k1') {
      expect(a).to.deep.equal(theirs)
      assert.ok(taken(theirs, a) && taken(a, theirs))
      assert.deepEqual(structuredClone(a), structuredClone(theirs))
    }
    expect(other).to.not.deep.equal(theirs)
    assert.equal(structuredClone(ours.privateKeyFromRaw(key.raw)).type, type)
    assert.deepEqual([inspect(a), Object.prototype.toString.call(a), JSON.stringify({ a })], [inspect(theirs), Object.prototype.toString.call(theirs), JSON.stringify({ a: theirs })])
    const cid = CID.asCID(a.toCID())
    assert.ok(cid.equals(theirs.toCID()) && a.toCID().equals(theirs.toCID()))
    assert.deepEqual([String(a.toCID()), JSON.stringify(a.toCID())], [String(theirs.toCID()), JSON.stringify(theirs.toCID())])
  }
  const url = CID.createV1(0x920, identity.digest(new TextEncoder().encode('https://example.org/')))
  assert.deepEqual([ours, upstreamIds].map(lib => inspect(lib.peerIdFromCID(url))), Array(2).fill('PeerId(https://example.org/)'))
  // In Node js-libp2p has Buffers here, which a clone turns into plain bytes.
  expect(structuredClone(ours.peerIdFromCID(url))).to.deep.equal(structuredClone(upstreamIds.peerIdFromCID(url)))
})

test('Noise by itself gives a whole public key, also one that the ID lacks', async () => {
  const keys = [await generateKeyPair('RSA'), await generateKeyPair('Ed25519')]
  const [out, into] = multiaddrConnectionPair()
  const [caller, listener] = keys.map(privateKey => ours.noise()({ privateKey }))
  const seen = await Promise.all([caller.secureOutbound(out), listener.secureInbound(into)])
  for (const [i, { remotePeer: { publicKey } }] of seen.entries()) {
    const key = keys[1 - i]
    assert.ok(ours.isPublicKey(publicKey) && publicKey.equals(key.publicKey) && String(publicKey) === String(key.publicKey))
    assert.equal(await publicKey.verify(Uint8Array.of(1), await key.sign(Uint8Array.of(1))), true)
  }
  for (const conn of [out, into]) conn.abort(Error('over'))
})

test('protobuf, raw keys and signing interoperate', async () => {
  for (const type of ['Ed25519', 'secp256k1', 'RSA']) {
    const key = await jsKey(type, type === 'RSA' ? 2048 : undefined)
    const secret = upstreamKeys.privateKeyToProtobuf(key)
    const pub = upstreamKeys.publicKeyToProtobuf(key.publicKey)
    const copy = ours.privateKeyFromProtobuf(secret)
    assert.ok(ours.publicKeyFromProtobuf(pub).equals(key.publicKey))
    assert.ok(ours.privateKeyFromRaw(key.raw).equals(key))
    assert.ok(ours.publicKeyFromRaw(key.publicKey.raw).equals(key.publicKey))
    assert.deepEqual([...ours.privateKeyToProtobuf(copy)], [...secret])
    assert.deepEqual([...ours.publicKeyToProtobuf(copy.publicKey)], [...pub])
    const message = new Uint8Array([1, 2, 3])
    assert.ok(await key.publicKey.verify(message, await copy.sign(message)))
    assert.ok(await copy.publicKey.verify(message, await key.sign(message)))
  }
})

test('secp256k1 identity, sign and verify', async () => {
  const key = await generateKeyPair('secp256k1')
  const node = await createLibp2p({ privateKey: key })
  try {
    const js = upstreamPeer(String(node.peerId))
    assert.equal(js.type, 'secp256k1')
    const data = new Uint8Array([1, 2])
    const signature = await key.sign(data)
    assert.ok(await js.publicKey.verify(data, signature))
    assert.ok(await node.peerId.publicKey.verify(data, signature))
    assert.equal(await node.peerId.publicKey.verify(new Uint8Array(), signature), false)
  } finally { await node.stop() }
})

test('no crypto fails closed even with a supplied private key', async () => {
  const key = await generateKeyPair('Ed25519')
  const prop = Object.getOwnPropertyDescriptor(globalThis, 'crypto')
  Object.defineProperty(globalThis, 'crypto', { configurable: true, value: undefined })
  try {
    await assert.rejects(createLibp2p(), /getRandomValues/)
    await assert.rejects(createLibp2p({ privateKey: key }), /Failed to start/)
  } finally { Object.defineProperty(globalThis, 'crypto', prop) }
})

test('without its part an export refuses, and doesn\'t trap', async () => {
  const { exports } = new WebAssembly.Instance(await moduleForPage(), { env: Object.fromEntries(WebAssembly.Module.imports(await moduleForPage()).map(i => [i.name, () => 1])) })
  const place = data => {
    const at = exports.blood_alloc(data.length || 1, 16)
    new Uint8Array(exports.memory.buffer, at, data.length).set(data)
    return [at, data.length]
  }
  const codec = (op, ...inputs) => exports.web_codec(op, ...inputs.flatMap(place), ...inputs.length < 2 ? place([]) : [])
  const [ed, rsa, ec] = await Promise.all([generateKeyPair('Ed25519'), generateKeyPair('RSA'), generateKeyPair('ECDSA')])
  const empty = place([])
  assert.equal(exports.web_secure(1, 1, ...place(ed.raw), ...empty, ...empty, ...empty, ...empty), 0n)
  for (const op of [0, 1, 2]) assert.equal(exports.web_noise(1n, op, ...empty), -1)
  for (let op = 0; op < 12; op++) assert.equal(exports.web_rtc(op, ...place([1, 2, 3]), ...empty), -1)
  for (const hash of [1, 2, 3]) assert.equal(codec(26, [1, 2, 3], [hash, 64]), -1)
  for (const key of [rsa, ec]) {
    // The form of a key can be read, but nothing more.
    assert.deepEqual([codec(12, key.raw), codec(13, key.raw, [1])], [0, -1])
    const { raw } = key.publicKey
    assert.equal(codec(14, raw), 0)
    assert.equal(codec(15, [raw.length >> 8, raw.length & 255, ...raw, ...await key.sign(Uint8Array.of(1))], [1]), 0)
  }
  assert.equal(codec(4, ed.raw.slice(0, 32)), -1)
})

test('truncated, random and oversized bytes through wasm, then valid input', async () => {
  const codec = (op, data) => invoke((e, ...args) => e.web_codec(op, ...args), data)[0]
  const rtc = data => invoke((e, ...args) => e.web_rtc(8, ...args), data)[0]
  const key = await generateKeyPair('Ed25519')
  await Promise.all(['ed25519', 'keys', 'tools', 'transports'].map(bring))
  const reactorNode = reactor([await moduleForPage(), await moduleForPage('ed25519')], Uint8Array.of(0, ...key.raw), () => {}, () => false, invoke, 0, { dials: 50, dialTimeout: 10000, pending: 10, inboundUpgradeTimeout: 10000 })
  const length = () => invoke(e => e.memory.buffer.byteLength)[0]
  let state = 42
  try {
    const valid = multiaddr('/ip4/127.0.0.1/tcp/1234/ws').bytes
    for (let i = 0; i < valid.length; i++) codec(1, valid.slice(0, i))
    const frame = invoke((e, ...args) => e.web_rtc(4, ...args), valid)[1][0]
    for (let i = 0; i < frame.length; i++) assert.equal(rtc(frame.slice(0, i)), 0)
    assert.equal(rtc(frame), frame.length)
    assert.equal(rtc(Uint8Array.of(255, 255, 127)), -1)
    for (let i = 0; i < 2000; i++) {
      const data = new Uint8Array(i % 511)
      for (let j = 0; j < data.length; j++) {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0
        data[j] = state >>> 24
      }
      for (const op of [0, 1, 2, 3, 7, 19, 23, 25, 26]) codec(op, data)
      rtc(data)
      assert.equal(reactorNode.call(1, 0, data).status, -1)
      if (i % 16) continue
      const handle = invoke(e => e.web_mux(0, 8, 8))[0]
      const mux = op => invoke((e, p, n) => e.web_yamux(handle, op, 1, p, n), data)[0]
      mux(0)
      mux(6)
      assert.equal(mux(0), -1)
      const h = invoke((e, ...args) => e.web_secure(0, 1, ...args), key.raw)[0]
      assert.ok(h)
      const noise = op => invoke((e, p, n) => e.web_noise(h, op, p, n), data)[0]
      noise(0)
      noise(2)
      assert.equal(noise(0), -1)
    }
    const huge = new Uint8Array(4194305)
    assert.equal(codec(1, huge), -1)
    assert.equal(rtc(huge), -1)
    assert.equal(reactorNode.call(1, 0, huge).status, -1)
    assert.throws(() => codec(1, new Uint8Array(16777217)), RangeError)
    assert.equal(reactorNode.call(4, 0, '/test/1').status, 0)
    assert.equal(codec(1, valid), 0)
    assert.ok(length() < 67108864)
    console.log('codec linear memory after corpus', length())
  } finally { reactorNode.stop() }
})

test('each connection has its own share of questions to the browser, and gives it back when it ends', async () => {
  const { Instance } = WebAssembly
  const key = await generateKeyPair('Ed25519')
  const asked = []
  const prove = { check: async (key, text) => { asked.push(text.length); return 1 }, sign: async () => { throw Error('Nobody asked for a signature') } }
  let env, memory
  WebAssembly.Instance = new Proxy(Instance, { construct (type, args) {
    const it = new type(...args)
    if (args[1].env) [env, memory] = [args[1].env, it.exports.memory]
    return it
  } })
  const node = reactor([await moduleForPage(), await moduleForPage('ed25519')], Uint8Array.of(0, ...key.raw), () => {}, () => false, invoke, 0, { dials: 50, dialTimeout: 10000, pending: 10, inboundUpgradeTimeout: 10000, prove })
  WebAssembly.Instance = Instance
  try {
    const at = memory.grow(1) * 65536
    const check = (id, n, size = 8) => {
      new Uint8Array(memory.buffer).fill(0, at, at + size).set([n], at)
      return env.web_check(id, at, 0, at, size, at, 0)
    }
    const some = (id, n, size) => Array.from({ length: n }, (_, i) => check(id, i, size)).filter(got => got === 0).length
    assert.equal(some(1n, 100), 32)
    assert.equal(some(2n, 100), 32)
    // No peer sends a message of more than 8 KiB.
    assert.equal(some(3n, 32, 8192), 8)
    assert.equal(asked.length, 72)
    await new Promise(resolve => setTimeout(resolve))
    assert.deepEqual([check(1n, 0), check(1n, 1), check(1n, 0)], [1, 1, 0])
    assert.equal(check(2n, 50), -1)
    env.web_unask(2n)
    // Asked anew, as nothing is known of the first time
    assert.equal(check(2n, 0), 0)
    assert.equal(some(2n, 100), 32)
    assert.equal(asked.length, 105)
  } finally { node.stop() }
})

test('the page hears of the end of each connection that has asked', async () => {
  const { Instance } = WebAssembly
  const [asked, ended] = [new Set(), []]
  WebAssembly.Instance = new Proxy(Instance, { construct (type, [mod, imports]) {
    if (imports.env?.web_check) {
      const { web_check: check, web_unask: unask } = imports.env
      Object.assign(imports.env, { web_check: (...args) => { asked.add(args[0]); return check(...args) }, web_unask: id => { ended.push(id); unask(id) } })
    }
    return new type(mod, imports)
  } })
  const peer = await js.createLibp2p({ addresses: { listen: ['/ip4/127.0.0.1/tcp/0/ws'] }, transports: [js.webSockets()], connectionEncrypters: [js.noise()], streamMuxers: [js.yamux()] })
  const node = await createLibp2p({ transports: [webSockets()], connectionEncrypters: [ours.noise()], streamMuxers: [ours.yamux()], connectionGater: { denyDialMultiaddr: () => false } })
  WebAssembly.Instance = Instance
  try {
    for (let i = 1; i < 4; i++) {
      const conn = await node.dial(multiaddr(String(peer.getMultiaddrs()[0])))
      await conn.close()
      const until = Date.now() + 2000
      while (ended.length < i && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 5))
      assert.deepEqual([asked.size, ended], [i, [...asked]])
    }
  } finally { await node.stop(); await peer.stop() }
})

test('nobody can read a key back that only signs', async () => {
  const key = await generateKeyPair('Ed25519')
  const { importKey } = SubtleCrypto.prototype
  const readable = []
  SubtleCrypto.prototype.importKey = function (format, data, name, extractable, uses) {
    if (uses.includes('sign')) readable.push(extractable)
    return importKey.call(this, format, data, name, extractable, uses)
  }
  try {
    const data = Uint8Array.of(1, 2, 3)
    assert.ok(await key.publicKey.verify(data, await key.sign(data)))
    assert.ok(await key.publicKey.verify(data, await proofs(key.raw).sign(data)))
  } finally { SubtleCrypto.prototype.importKey = importKey }
  assert.deepEqual(readable, [false, false])
})

test('unknown options change nothing, as in js-libp2p, and are named once on the console', async t => {
  const { mock: warned } = t.mock.method(console, 'warn', () => {})
  const names = ['gossipsub', 'kadDHT', 'webSockets', 'webRTC', 'webRTCDirect', 'webTransport', 'circuitRelayTransport', 'yamux', 'ping', 'fetch', 'identify', 'identifyPush', 'autoNAT', 'dcutr']
  for (const name of names) for (let i = 0; i < 2; i++) ours[name]({ filter: () => true, unset: undefined })
  ours.bootstrap({ list: ['/dns4/example.com/tcp/443/wss/p2p/12D3KooWKG6U84aBW1A3h3BiV9u9nKnfWMJP3us11Y7z6xwnkN8J'], filter: 1 })
  const all = {
    connectionManager: { autoDial: true, minConnections: 2 }, addresses: { unknown: 1 }, transportManager: { unknown: 1 }, nodeInfo: { unknown: 1 }, connectionEncryption: [], relay: { enabled: true }
  }
  for (const api of [js, ours]) {
    const node = await api.createLibp2p({ ...all, transports: [api.webSockets({ filter: () => true })], services: { pubsub: api.gossipsub({ unknown: 1 }), identify: api.identify() } })
    assert.equal(node.status, 'started')
    await node.stop()
  }
  const said = warned.calls.map(c => c.arguments.join(' '))
  assert.deepEqual(said, [...names, 'bootstrap'].map(n => n + '.filter').concat(
    ['gossipsub.unknown', 'createLibp2p.connectionEncryption', 'createLibp2p.relay', 'addresses.unknown', 'nodeInfo.unknown', 'transportManager.unknown', 'connectionManager.autoDial', 'connectionManager.minConnections']
  ).map(n => 'libp2p: ignoring the unknown option ' + n))
})

test('handshakes that fail are counted like those that succeed, as in js-libp2p', async () => {
  const make = (api, more) => api.createLibp2p({
    transports: [api.webSockets()], connectionEncrypters: [api.noise()], streamMuxers: [api.yamux()], connectionGater: { denyDialMultiaddr: () => false }, ...more
  })
  const peer = await make(js, { addresses: { listen: ['/ip4/127.0.0.1/tcp/0/ws'] } })
  try {
    const [addr] = peer.getMultiaddrs().map(String)
    const stranger = peerIdFromPrivateKey(await generateKeyPair('Ed25519'))
    for (const api of [js, ours]) {
      const counts = {}
      const metric = name => ({ update () {}, decrement () {}, reset () {}, timer: () => () => {}, increment () { counts[name] = (counts[name] ?? 0) + 1 } })
      const kinds = ['', 'Counter', 'Histogram', 'Summary'].flatMap(kind => ['', 'Group'].map(group => [`register${kind || 'Metric'}${group}`, metric]))
      const node = await make(api, { metrics: () => ({ ...Object.fromEntries(kinds), traceFunction: (name, fn) => fn, trackMultiaddrConnection () {}, trackProtocolStream () {} }) })
      try {
        await node.dial(api.multiaddr(addr))
        await node.hangUp(peer.peerId)
        await assert.rejects(node.dial(api.multiaddr(addr.replace(String(peer.peerId), String(stranger)))), { name: 'EncryptionFailedError' })
        assert.deepEqual([counts.libp2p_noise_xxhandshake_successes_total, counts.libp2p_noise_xxhandshake_error_total], [1, 1])
      } finally { await node.stop() }
    }
  } finally { await peer.stop() }
})

test('a connection gater may be any object with js-libp2p\'s callbacks', async () => {
  class Gate {
    blocked = new Set()
    seen = []
    isBlocked (peer) { this.seen.push(String(peer)); return this.blocked.has(String(peer)) }
    async denyDialPeer (peer) { return this.isBlocked(peer) }
    async denyInboundRelayReservation () { return false }
    async denyOutboundRelayedConnection () { return false }
  }
  const connectionGater = new Gate()
  const peer = peerIdFromPrivateKey(await generateKeyPair('Ed25519'))
  connectionGater.blocked.add(String(peer))
  const node = await createLibp2p({ connectionGater, transports: [webSockets()], connectionEncrypters: [ours.noise()], streamMuxers: [ours.yamux()] })
  try {
    await assert.rejects(node.dial(multiaddr('/dns4/example.com/tcp/443/wss/p2p/' + peer)), { name: 'DialDeniedError' })
    assert.deepEqual(connectionGater.seen, [String(peer)])
  } finally { await node.stop() }
  // One that would never be asked, though it looks as if it protected
  for (const key of ['denyInboundConnections', 'denyEverything', 'filterPeers']) await assert.rejects(createLibp2p({ connectionGater: { [key]: () => true } }), new RegExp('connectionGater.' + key))
})

test('wrong values fail by path including protective callbacks', async () => {
  for (const [factory, key] of [
    ['gossipsub', 'globalSignaturePolicy'], ['gossipsub', 'scoreParams'], ['gossipsub', 'msgIdFn'],
    ['kadDHT', 'validators'], ['kadDHT', 'selectors'], ['kadDHT', 'peerInfoMapper'],
    ['webRTC', 'dataChannel'], ['webRTCDirect', 'dataChannel'],
    ['noise', 'crypto'], ['ping', 'timeout']
  ]) assert.throws(() => ours[factory]({ [key]: 'unsupported' }), new RegExp(factory + '\\.' + key))
  for (const key of ['allow', 'deny', 'inboundUpgradeTimeout', 'maxParallelDials', 'dialTimeout']) {
    await assert.rejects(createLibp2p({ connectionManager: { [key]: -1 } }), new RegExp('connectionManager.' + key))
  }
  await assert.rejects(createLibp2p({ connectionManager: { maxConnections: 0 } }), { name: 'InvalidParametersError' })
  for (const key of ['denyInboundConnection', 'denyOutboundConnection', 'denyInboundEncryptedConnection',
    'denyOutboundEncryptedConnection', 'denyInboundUpgradedConnection', 'denyOutboundUpgradedConnection',
    'denyInboundRelayReservation', 'denyInboundRelayedConnection', 'denyOutboundRelayedConnection']) {
    await assert.rejects(createLibp2p({ connectionGater: { [key]: 42 } }), new RegExp('connectionGater.' + key))
  }
  for (const [group, init] of [['addresses', { announceFilter: 1 }], ['transportManager', 1], ['datastore', {}],
    ['connectionMonitor', { pingInterval: 0 }], ['connectionProtector', {}], ['metrics', {}], ['nodeInfo', 1], ['peerStore', { addressFilter: 1 }]]) {
    await assert.rejects(createLibp2p({ [group]: init }), new RegExp(group))
  }
  // The page upgrades these connections itself, and one without a muxer has no streams, as in js-libp2p.
  const bare = await createLibp2p({ transports: [webSockets()], streamMuxers: [] })
  await bare.stop()
})

test('gate, timeout and concurrency budget', async () => {
  const native = globalThis.WebSocket
  let attempts = 0
  globalThis.WebSocket = class { readyState = 0; constructor () { attempts++ } close () {} }
  const node = await createLibp2p({ transports: [webSockets()], connectionManager: { dialTimeout: 125, maxParallelDials: 1 },
    connectionGater: { denyDialMultiaddr: () => false, filterMultiaddrForPeer: () => false } })
  try {
    const target = multiaddr('/ip4/127.0.0.1/tcp/1234/ws')
    const id = peerIdFromPrivateKey(await generateKeyPair('Ed25519'))
    await node.peerStore.save(id, { multiaddrs: [target] })
    assert.equal((await node.peerStore.get(id)).addresses.length, 0)
    const first = node.dial(target, { signal: AbortSignal.timeout(2000) })
    await new Promise(resolve => setTimeout(resolve, 20))
    const [snapshot] = node.getDialQueue()
    snapshot.status = 'cancelled'
    assert.equal(node.getDialQueue()[0].status, 'active')
    assert.ok(!('approved' in snapshot))
    const second = node.dial(multiaddr('/ip4/127.0.0.1/tcp/1235/ws'))
    assert.deepEqual(node.getDialQueue().map(d => d.status), ['active', 'queued'])
    const results = await Promise.allSettled([first, second])
    assert.deepEqual(results.map(r => r.reason?.name), ['TimeoutError', 'TimeoutError'])
    assert.equal(attempts, 1)
    assert.equal(node.getDialQueue().length, 0)
  } finally { await node.stop(); globalThis.WebSocket = native }
})

test('public constants, errors, lifecycle, key guards and peer binding', async () => {
  for (const lib of ['@multiformats/multiaddr', '@libp2p/interface', '@libp2p/kad-dht', '@libp2p/ping',
    '@libp2p/gossipsub', '@libp2p/yamux', '@libp2p/circuit-relay-v2']) {
    for (const [name, value] of Object.entries(await import(lib))) {
      if (typeof value === 'function') {
        if (name.endsWith('Error')) assert.equal(new ours[name]().name, new value().name)
      } else if (!['registry', 'MessageType'].includes(name)) assert.deepEqual(ours[name], value, name)
    }
  }
  const addresses = { multiaddrs: [multiaddr('/ip4/127.0.0.1/tcp/1/ws'), multiaddr('/dns4/node.test/tcp/1/wss')] }
  assert.deepEqual(ours.removePrivateAddressesMapper(addresses).multiaddrs, addresses.multiaddrs.slice(1))
  assert.deepEqual(ours.removePublicAddressesMapper(addresses).multiaddrs, addresses.multiaddrs.slice(0, 1))
  const order = []
  const obj = { beforeStart: () => order.push(1), start: () => order.push(2), stop: () => order.push(3) }
  await ours.start({}, obj)
  await ours.stop(obj)
  assert.deepEqual(order, [1, 2, 3])
  const key = await generateKeyPair('Ed25519')
  const id = peerIdFromPrivateKey(key)
  assert.ok(ours.isPrivateKey(key) && ours.isPublicKey(id.publicKey))
  assert.ok(ours.publicKeyFromMultihash(id.toMultihash()).equals(await ours.publicKeyForPeer(id)))
  await assert.rejects(ours.publicKeyForPeer(id, (await jsKey('Ed25519')).publicKey), ours.InvalidPublicKeyError)
  await assert.rejects(createLibp2p({ addresses: { announceFilter: [] } }), ours.InvalidParametersError)
})

test('only a stream with a time limit ends for being idle', () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  try {
    const io = { write: data => data.length, done () {} }
    const [plain, limited, off] = [new Stream(1, '/a', 'outbound', io), new Stream(2, '/a', 'outbound', io, { inactivityTimeout: 1000 }), new Stream(3, '/a', 'outbound', io)]
    let failure
    limited.addEventListener('close', evt => { failure = evt.error })
    off.inactivityTimeout = 1000
    off.inactivityTimeout = Infinity
    mock.timers.tick(900)
    limited.send(Uint8Array.of(1))
    mock.timers.tick(900)
    assert.equal(limited.status, 'open')
    mock.timers.tick(200)
    assert.deepEqual([limited.status, failure.name], ['aborted', 'InactivityTimeoutError'])
    mock.timers.tick(86400000)
    assert.deepEqual([plain.status, plain.inactivityTimeout, off.status], ['open', Infinity, 'open'])
    assert.throws(() => { plain.inactivityTimeout = -1 }, { name: 'InvalidParametersError' })
  } finally { mock.timers.reset() }
})

test('what a peer does while its key waits is kept back, within limits, but not that it leaves', async () => {
  const { WebTransport } = globalThis
  let come
  const quiet = () => ({ readable: new ReadableStream(), writable: new WritableStream() })
  globalThis.WebTransport = class {
    ready = Promise.resolve()
    closed = new Promise(resolve => { this.close = resolve })
    incomingBidirectionalStreams = new ReadableStream({ start (c) { come = () => c.enqueue(quiet()) } })
    async createBidirectionalStream () { return quiet() }
  }
  const settle = () => new Promise(resolve => setTimeout(resolve, 20))
  const host = sessions(() => new Uint8Array(), () => {}, () => ({ reached () {} }), invoke)
  const { web_session: dial, web_hold: hold, web_next: next, web_session_proven: proven } = host.imports
  try {
    const tag = () => Number(next(1n) & 15n)
    const id = dial(1n, 0, 0, 0, 0)
    await settle()
    hold(id, 1)
    for (let i = 0; i < 3; i++) come()
    await settle()
    assert.equal(tag(), 0)
    hold(id, 0)
    // Not before the swarm knows the connection either
    assert.equal(tag(), 0)
    proven(id, 0, 0)
    assert.deepEqual([tag(), tag(), tag(), tag()], [2, 2, 2, 0])
    hold(id, 1)
    for (let i = 0; i < 300; i++) come()
    await settle()
    // Too many streams: all that is left is the end.
    assert.deepEqual([tag(), tag(), host.stream(id, 1n)], [1, 0, undefined])
    hold(id, 1)
  } finally {
    host.stop()
    globalThis.WebTransport = WebTransport
  }
})

// Two nodes and the sessions of a third, whose swarms take nothing, and peers that send. `test` gets what they need.
async function unread (test) {
  const { WebSocket, WebTransport, RTCPeerConnection } = globalThis
  const { Instance } = WebAssembly
  const settle = () => new Promise(resolve => setTimeout(resolve, 20))
  let last
  globalThis.WebSocket = class { readyState = 1; bufferedAmount = 0; constructor () { last = this } close () { this.readyState = 3 } }
  globalThis.WebTransport = class {
    ready = Promise.resolve()
    closed = new Promise((resolve, reject) => { this.close = resolve; this.lose = reject })
    incomingBidirectionalStreams = new ReadableStream({ start: c => { this.streams = c } })
    constructor () { last = this }
    async createBidirectionalStream () { return { readable: new ReadableStream(), writable: new WritableStream() } }
    come (data) {
      let control
      this.streams.enqueue({ readable: new ReadableStream({ start (c) { control = c; c.enqueue(data) } }), writable: new WritableStream() })
      return control
    }
  }
  globalThis.RTCPeerConnection = class { constructor () { last = this } close () {} }
  await bring('transports')
  const key = await generateKeyPair('Ed25519')
  const envs = []
  WebAssembly.Instance = new Proxy(Instance, { construct (type, args) {
    const it = new type(...args)
    if (args[1].env) envs.push([args[1].env, it.exports.memory])
    return it
  } })
  const modules = [await moduleForPage(), await moduleForPage('ed25519')]
  const allow = () => ({ options: {}, reached () {} })
  const nodes = [0, 1].map(() => reactor(modules, Uint8Array.of(0, ...key.raw), () => {}, allow, invoke, 0, { dials: 50, dialTimeout: 10000, pending: 10, inboundUpgradeTimeout: 10000 }))
  WebAssembly.Instance = Instance
  const host = sessions((p, n) => new Uint8Array(n), () => {}, allow, invoke)
  const addr = Buffer.from('/ip4/127.0.0.1/tcp/1/ws')
  const socket = (node = 0) => {
    const [env, memory] = envs[node]
    const at = memory.grow(16) * 65536
    new Uint8Array(memory.buffer).set(addr, at)
    const fd = env.web_open(at, addr.length)
    const ws = last
    return {
      send (n) { for (let i = 0; i < n; i++) this.receive(MiB) },
      receive (n) { ws.onmessage?.({ data: new ArrayBuffer(n) }) },
      // Peer number n has an ID of n zeros.
      prove (n) { new Uint8Array(memory.buffer).fill(0, at, at + n); env.web_proven?.(fd, at, n); return this },
      get open () { return ws.readyState === 1 && (env.web_ready(fd) & 1) === 1 },
      read: () => env.web_recv(fd, at, MiB), close: () => env.web_close(fd)
    }
  }
  const session = async (streams, size = MiB) => {
    const id = host.imports.web_session(1n, 0, 0, 0, 0)
    const wt = last
    await settle()
    const controls = Array.from({ length: streams }, () => wt.come(new Uint8Array(size)))
    await settle()
    return { id, wt, controls, end: () => host.imports.web_hangup(id), prove (n) { host.imports.web_session_proven?.(id, 0, n); return this }, left: () => controls.filter((_, i) => host.stream(id, BigInt(i + 1))?.input).length }
  }
  const encode = (op, n) => invoke((e, ...args) => e.web_rtc(op, ...args), new Uint8Array(n))[1][0]
  const [frame, end] = [encode(4, 1000), encode(0, 0)]
  const call = async (channels, size) => {
    const id = host.imports.web_call(1n, 1)
    const pc = last
    const all = Array.from({ length: channels }, () => {
      const dc = {
        label: '', readyState: 'open', send () {}, close () { this.readyState = 'closed'; this.onclose?.() },
        say (size) { for (let sent = 0; sent < size; sent += 1000) dc.onmessage({ data: frame.slice().buffer }) },
        // All that the peer has to say, and then the end of the channel
        finish () { dc.onmessage({ data: end.slice().buffer }); dc.close() }
      }
      pc.ondatachannel({ channel: dc })
      return dc
    })
    await settle()
    for (const dc of all) dc.say(size)
    await settle()
    const stream = i => host.stream(id, BigInt(i + 1))
    // How much of a stream can be read
    const read = async i => {
      const st = stream(i)
      let sum = 0
      while (stream(i) && !st.ended) {
        const n = host.imports.web_take(id, BigInt(i + 1), 0, 65536)
        sum += n
        if (!n) await new Promise(setImmediate)
      }
      return sum
    }
    return { id, all, stream, read, end: () => host.imports.web_hangup(id), prove (n) { host.imports.web_session_proven?.(id, 0, n); return this }, left: () => all.filter((_, i) => stream(i)).length }
  }
  // All of the limit is free: 64 MiB fit, and a byte more doesn't.
  const free = why => {
    const all = [20, 20, 20, 4].map((n, i) => { const s = socket(i % 2); s.send(n); return s })
    assert.deepEqual(all.map(s => s.open), [true, true, true, true], why)
    all[3].receive(1)
    assert.equal(all.filter(s => s.open).length, 3, why)
    for (const s of all) s.close()
  }
  try { await test({ host, nodes, socket, session, call, free, settle }) } finally {
    host.stop()
    for (const node of nodes) node.stop()
    Object.assign(globalThis, { WebSocket, WebTransport, RTCPeerConnection })
  }
}
const MiB = 1048576

test('unread data has one limit for the page, and the connection with the most of it pays', () => unread(async ({ socket, session, call, free }) => {
  free('at first')
  const greedy = [0, 0, 1].map(node => socket(node))
  for (const s of greedy) s.send(20)
  const honest = [socket(), socket(1)]
  for (const s of honest) s.send(4)
  assert.deepEqual([honest.map(s => s.open), greedy.filter(s => s.open).length], [[true, true], 2])
  // 48 MiB are taken. A session gives up streams, one after the other, and nobody else loses anything.
  const small = await session(3)
  const wide = await session(16)
  assert.deepEqual([small.left(), greedy.filter(s => s.open).length], [3, 1])
  const other = await session(16)
  const more = await session(16)
  assert.deepEqual([small.left(), honest.map(s => s.open), greedy.some(s => s.open)], [3, [true, true], false])
  const left = [wide, other, more].map(s => s.left())
  assert.ok(left.reduce((a, b) => a + b) === 48 || left.every(n => n >= 15), String(left))
  for (const s of [...greedy, ...honest]) s.close()
  // Many streams of one call count together.
  const caller = await call(8, 3 * MiB)
  assert.deepEqual([small.left(), [wide, other, more].map(s => s.left()).every(n => n >= 13), caller.left() < 8], [3, true, true])
}))

test('unread data no longer counts once it is read or its stream, connection or node is gone', () => unread(async ({ host, nodes, socket, session, call, free, settle }) => {
  const { web_take: take, web_finish: finish, web_hangup: hangup, web_next: next } = host.imports
  const s = socket()
  s.send(8)
  while (s.read() > 0);
  free('read from a socket')
  s.send(20)
  s.close()
  free('a closed socket')
  let one = await session(8)
  for (let i = 1n; i < 9n; i++) for (let n = 0; n < MiB;) n += take(one.id, i, 0, 16384)
  free('read from a session')
  hangup(one.id)
  one = await session(8)
  for (let i = 1n; i < 9n; i++) { finish(one.id, i, 1); finish(one.id, i, 1) }
  hangup(one.id)
  await settle()
  free('streams that we reset, of a connection that ends meanwhile')
  one = await session(8)
  hangup(one.id)
  for (const control of one.controls) control.error(Error('gone'))
  await settle()
  free('a session that we end')
  one = await session(8)
  one.wt.lose(Error('gone'))
  await settle()
  while (next(1n));
  free('a session that is lost')
  let two = await call(2, 4 * MiB)
  hangup(two.id)
  two.all[0].close()
  await settle()
  free('a call that we end')
  two = await call(2, 4 * MiB)
  for (const dc of two.all) dc.close()
  await settle()
  free('channels that the peer closes')
  two = await call(1, 17 * MiB)
  assert.equal(two.left(), 0)
  free('a channel over its own limit')
  two = await call(1, MiB)
  finish(two.id, 1n, 1)
  await settle()
  free('a channel that we reset')
  await session(8)
  await call(2, 2 * MiB)
  host.stop()
  await settle()
  free('a host that stops')
  socket().send(20)
  socket(1).send(20)
  for (const node of nodes) node.stop()
  const { Unread } = await import('../unread.js')
  let dropped = 0
  const rest = new Unread(() => { dropped++; rest.end() })
  rest.add(64 * MiB)
  assert.equal(dropped, 0, 'nodes that stop')
  rest.add(1)
  assert.equal(dropped, 1)
}))

test('all connections of a peer count together, and the peer with the most unread data pays', () => unread(async ({ socket, session, call, free, settle }) => {
  // The honest one has the largest connection each time, and less than half of the limit.
  let many = Array.from({ length: 7 }, (_, i) => socket(i % 2).prove(2))
  const honest = socket().prove(1)
  honest.send(12)
  for (const s of many) s.send(8)
  assert.deepEqual([honest.open, many.filter(s => s.open).length], [true, 6])
  for (const s of many) s.close()
  many = []
  for (let i = 0; i < 6; i++) many.push((await session(8)).prove(2))
  const last = (await session(8)).prove(2)
  const left = () => [...many, last].reduce((n, s) => n + s.left(), 0)
  // 12 + 56 MiB
  assert.deepEqual([honest.open, left()], [true, 52])
  // Over all transports and nodes, whoever sends the last byte
  const other = socket(1).prove(2)
  other.send(10)
  const caller = (await call(1, 11 * MiB)).prove(1)
  assert.deepEqual([honest.open, caller.left()], [true, 1])
  assert.ok(left() + (other.open ? 10 : 0) <= 41)
  honest.close()
  for (const s of [...many, last, caller]) s.end()
  other.close()
  await settle()
  free('after two peers')
}))

test('peers that have yet to prove who they are share one part', () => unread(async ({ socket, session, call, free }) => {
  const honest = (await call(1, 14 * MiB)).prove(1)
  const shaking = socket()
  shaking.receive(1000)
  const many = Array.from({ length: 11 }, (_, i) => socket(i % 2))
  for (const s of many) s.send(5)
  const some = await session(5)
  assert.deepEqual([honest.left(), shaking.open, many.filter(s => s.open).length * 5 + some.left() <= 49], [1, true, true])
  honest.end()
  some.end()
  for (const s of [...many, shaking]) s.close()
  free('after unproven ones')
}))

test('a connection counts for its peer from the moment of proof, with what it holds', () => unread(async ({ socket, free }) => {
  const make = size => { const s = socket(); s.send(size); return s }
  const honest = [make(11), make(11)].map(s => s.prove(1))
  const known = [make(9), make(9)].map(s => s.prove(2))
  const late = [make(9), make(9)]
  for (const s of late) s.prove(2)
  // 29 against 36 MiB
  honest[0].send(7)
  assert.deepEqual([honest.map(s => s.open), [...known, ...late].filter(s => s.open).length], [[true, true], 3])
  for (const s of [...honest, ...known, ...late]) s.close()
  free('after a proof')
}))

test('only the handshake says whose connection it is', async () => {
  const { Instance } = WebAssembly
  const proven = []
  WebAssembly.Instance = new Proxy(Instance, { construct (type, [mod, imports]) {
    if (!imports.env?.web_proven) return new type(mod, imports)
    const made = new type(mod, { env: { ...imports.env, web_proven (fd, p, n) {
      proven.push(Buffer.from(made.exports.memory.buffer, p, n).toString('hex'))
      imports.env.web_proven(fd, p, n)
    } } })
    return made
  } })
  const peer = await js.createLibp2p({ addresses: { listen: ['/ip4/127.0.0.1/tcp/0/ws'] }, transports: [js.webSockets()], connectionEncrypters: [js.noise()], streamMuxers: [js.yamux()] })
  const node = await createLibp2p({ transports: [webSockets()], connectionEncrypters: [ours.noise()], streamMuxers: [ours.yamux()], connectionGater: { denyDialMultiaddr: () => false } })
  WebAssembly.Instance = Instance
  try {
    const addr = String(peer.getMultiaddrs()[0]).split('/p2p/')[0]
    const other = js.peerIdFromPrivateKey(await js.generateKeyPair('Ed25519'))
    await assert.rejects(node.dial(multiaddr(`${addr}/p2p/${other}`)))
    assert.deepEqual(proven, [])
    await node.dial(multiaddr(addr))
    await node.dial(multiaddr(addr), { force: true })
    const id = Buffer.from(peer.peerId.toMultihash().bytes).toString('hex')
    assert.deepEqual(proven, [id, id])
  } finally {
    await node.stop()
    await peer.stop()
  }
})

test("a handler's own maxInboundStreams counts, on each connection", async () => {
  const peer = await js.createLibp2p({ addresses: { listen: ['/ip4/127.0.0.1/tcp/0/ws'] }, transports: [js.webSockets()], connectionEncrypters: [js.noise()], streamMuxers: [js.yamux()] })
  const node = await createLibp2p({ transports: [webSockets()], connectionEncrypters: [ours.noise()], streamMuxers: [ours.yamux()], connectionGater: { denyDialMultiaddr: () => false } })
  const open = []
  try {
    await node.handle('/many', stream => { open.push(stream) }, { maxInboundStreams: 200 })
    const came = []
    peer.addEventListener('connection:open', ({ detail }) => came.push(detail))
    for (let i = 0; i < 2; i++) await node.dial(peer.getMultiaddrs()[0], { force: true })
    for (let i = 0; i < 200 && came.length < 2; i++) await new Promise(resolve => setTimeout(resolve, 5))
    const streams = await Promise.all(came.flatMap(conn => Array.from({ length: 200 }, () => conn.newStream('/many', { maxOutboundStreams: 1000 }))))
    for (let i = 0; i < 200 && open.length < 400; i++) await new Promise(resolve => setTimeout(resolve, 5))
    const count = list => list.filter(s => s.status === 'open').length
    assert.deepEqual([came.length, count(open), count(streams)], [2, 400, 400])
    // One more than the handler allows
    const last = await came[0].newStream('/many', { maxOutboundStreams: 1000 })
    for (let i = 0; i < 200 && last.status === 'open'; i++) await new Promise(resolve => setTimeout(resolve, 5))
    assert.deepEqual([last.status === 'open', count(open)], [false, 400])
  } finally {
    await node.stop()
    await peer.stop()
  }
})

test('a stream that has come whole and is closed can be read, but gives way if it is the fullest of too many', () => unread(async ({ host, call, free, settle }) => {
  const sizes = [15, 14, 13, 12].map(n => n * 1000000)
  const { all, stream, read, left } = await call(5, 0)
  const streams = all.map((_, i) => stream(i))
  sizes.forEach((size, i) => { all[i].say(size); all[i].finish() })
  await settle()
  assert.equal(left(), 5)
  // 54 MB wait, and this makes it more than 64 MiB.
  all[4].say(14500000)
  await settle()
  assert.deepEqual([left(), stream(0), streams.map(st => st.fault)], [4, undefined, ['StreamBufferError', ...Array(4).fill(undefined)]])
  // A limit that comes later is for what comes later.
  streams[1].inbox.limit = 1
  all[4].finish()
  const got = []
  for (const i of [1, 2, 3, 4]) got.push(await read(i))
  assert.deepEqual(got, [...sizes.slice(1), 14500000])
  free('streams that were read after their end')
  const other = await call(2, 16 * MiB - 1000)
  other.all[0].finish()
  await settle()
  other.all[1].say(3000)
  await settle()
  assert.deepEqual([other.stream(1), await other.read(0)], [undefined, Math.ceil((16 * MiB - 1000) / 1000) * 1000])
  free('a stream at its own limit')
  // What we still write to a closed channel fails, and then nobody can read the rest.
  const last = await call(1, 15 * MiB)
  last.all[0].finish()
  host.imports.web_put(last.id, 1n, 0, 9)
  await settle()
  assert.equal(last.left(), 0)
  free('a closed stream that is given up')
}))

test('no more streams are given up than it takes, also when they have come whole and are closed', () => unread(async ({ socket, call, free, settle }) => {
  const honest = (await call(1, 15.5 * MiB)).prove(1)
  const many = []
  for (const size of [11, 11, 10, 10]) {
    const c = (await call(1, size * MiB)).prove(2)
    c.all[0].finish()
    many.push(c)
  }
  await settle()
  // Half a MiB too much, which is more than the piece of a stream that waits to be read
  const last = socket().prove(2)
  last.send(7)
  assert.deepEqual([[honest, ...many].map(c => c.left()), last.open], [[1, 0, 1, 1, 1], true])
  for (const c of [honest, ...many]) c.end()
  last.close()
  free('after closed streams')
}))

// A node whose code for RSA and ECDSA never comes, and a peer that speaks GossipSub by hand. `spent` are the ms that the node has worked, and
// `asked` how often it has asked for that code.
async function lacking (test) {
  const { Instance } = WebAssembly
  const seen = { spent: 0, asked: 0 }
  WebAssembly.Instance = new Proxy(Instance, { construct (type, [mod, imports]) {
    if (!imports.env?.web_keys) return new type(mod, imports)
    const { exports } = new type(mod, { env: { ...imports.env, web_keys: () => { seen.asked++; return 0 } } })
    return { exports: { ...exports, web_run () { const from = performance.now(); try { exports.web_run() } finally { seen.spent += performance.now() - from } } } }
  } })
  const peer = await js.createLibp2p({ addresses: { listen: ['/ip4/127.0.0.1/tcp/0/ws'] }, transports: [js.webSockets()], connectionEncrypters: [js.noise()], streamMuxers: [js.yamux()] })
  await peer.handle('/meshsub/1.2.0', () => {})
  const node = await createLibp2p({
    transports: [webSockets()], connectionEncrypters: [ours.noise()], streamMuxers: [ours.yamux()], connectionGater: { denyDialMultiaddr: () => false }, services: { identify: ours.identify(), pubsub: ours.gossipsub() }
  })
  WebAssembly.Instance = Instance
  try {
    await node.dial(multiaddr(String(peer.getMultiaddrs()[0])))
    const until = async done => { for (const end = Date.now() + 5000; !done() && Date.now() < end;) await new Promise(resolve => setTimeout(resolve, 5)) }
    await until(() => peer.getConnections()[0]?.streams.length)
    await new Promise(resolve => setTimeout(resolve, 200))
    const stream = await peer.getConnections()[0].newStream('/meshsub/1.2.0')
    // The ID of a long key is its SHA-256.
    const rare = RPC.encode({ subscriptions: [], messages: [{ topic: 't', data: new Uint8Array(20000), from: new Uint8Array(34).fill(18, 0, 1).fill(32, 1, 2) }] })
    const say = async rpc => {
      const { length } = rpc
      const all = Buffer.concat([Uint8Array.of(length & 127 | 128, length >> 7 & 127 | 128, length >> 14), rpc])
      for (let at = 0; at < all.length; at += 60000) if (!stream.send(all.subarray(at, at + 60000))) await stream.onDrain()
    }
    await test({ seen, stream, rare, say, until })
    assert.equal(node.status, 'started')
  } finally { await node.stop(); await peer.stop() }
}

test('a message that waits for the code for its key is looked through once, whatever comes after it', () => lacking(async ({ seen, stream, rare, say, until }) => {
  const from = seen.spent
  const empty = new Uint8Array(900000).map((_, i) => i % 2 ? 0 : 0x12)
  await say(Buffer.concat([empty, rare]))
  await until(() => seen.asked)
  const first = seen.spent - from
  for (let i = 0; i < 50; i++) { stream.send(Uint8Array.of(200)); await new Promise(resolve => setTimeout(resolve, 2)) }
  await new Promise(resolve => setTimeout(resolve, 500))
  const rest = seen.spent - from - first
  assert.ok(seen.asked && rest < 5 * first, `${first} ms, then ${rest}`)
}))

test('GossipSub on connections of the page: an author with an RSA key, broken RPCs, and nothing left after a stop', async () => {
  const make = async (type, more = {}) => {
    const node = await js.createLibp2p({
      privateKey: await jsKey(type), addresses: { listen: ['/ip4/127.0.0.1/tcp/0/ws'] }, transports: [js.webSockets()], connectionEncrypters: [js.noise()], streamMuxers: [js.yamux()],
      connectionGater: { denyDialMultiaddr: () => false }, services: { identify: js.identify(), pubsub: js.gossipsub({ allowPublishToZeroTopicPeers: true, heartbeatInterval: 200 }) }, ...more
    })
    node.services.pubsub?.subscribe('t')
    return node
  }
  const [author, between, rude] = [await make('RSA'), await make('Ed25519'), await make('Ed25519', { services: { identify: js.identify() } })]
  await rude.handle('/meshsub/1.2.0', () => {})
  const node = await createLibp2p({
    transports: [webSockets()], connectionEncrypters: [ours.noise({ crypto: pureJsCrypto })], streamMuxers: [ours.yamux()], connectionGater: { denyDialMultiaddr: () => false },
    services: { identify: ours.identify(), pubsub: ours.gossipsub({ heartbeatInterval: 200 }) }
  })
  const until = async (done, what) => { for (const end = Date.now() + 8000; !done();) { assert.ok(Date.now() < end, what); await new Promise(resolve => setTimeout(resolve, 10)) } }
  const { pubsub } = node.services
  const heard = []
  pubsub.addEventListener('message', ({ detail }) => heard.push([detail.from.type, detail.data.length]))
  pubsub.subscribe('t')
  try {
    await author.dial(between.getMultiaddrs()[0])
    await node.dial(multiaddr(String(between.getMultiaddrs()[0])))
    await until(() => pubsub.getMeshPeers('t').length === 1 && author.services.pubsub.getMeshPeers('t').length === 1, 'mesh')
    // The first tells of a key whose code isn't here yet, and the others wait behind it.
    for (const n of [1, 2, 3]) await author.services.pubsub.publish('t', new Uint8Array(n))
    await until(() => heard.length === 3, 'messages')
    assert.deepEqual(heard, [['RSA', 1], ['RSA', 2], ['RSA', 3]])
    const connection = await node.dial(multiaddr(String(rude.getMultiaddrs()[0])))
    await until(() => pubsub.getPeers().length === 2, 'the other peer')
    const stream = await rude.getConnections()[0].newStream('/meshsub/1.2.0')
    stream.send(Uint8Array.of(3, 255, 255, 255))
    await until(() => stream.status !== 'open', 'the stream ends')
    assert.equal(connection.status, 'open')
    await rude.stop()
    await until(() => pubsub.getPeers().length === 1, 'the peer has left')
  } finally { await node.stop(); for (const n of [author, between]) await n.stop() }
  assert.deepEqual(node.getProtocols(), [])
})

test('an RPC for a peer of the page whose stream has just ended does not count as waiting for good', async () => {
  const said = []
  const engine = { running: true }
  const log = { error (_, err) { throw err } }
  const guests = new Guests({ engine, send: (...args) => { said.push(args); return 0 } }, ['/meshsub/1.2.0'], { limited: false, longest: 1000 }, log)
  const stream = Object.assign(new EventTarget(), { status: 'open', protocol: '/meshsub/1.2.0', sent: 0, send () { this.sent++; return true }, async close () { this.status = 'closed' } })
  const connection = Object.assign(new EventTarget(), { status: 'open', direction: 'outbound', remotePeer: 'peer', remoteAddr: '/ip4/1.2.3.4/tcp/1/ws', newStream: async () => stream })
  const settle = () => new Promise(resolve => setImmediate(resolve))
  const done = () => said.filter(([op, size]) => op === 58 && size).map(([, size, name]) => [size, name])
  guests.met(connection)
  await settle()
  guests.send('peer', new Uint8Array(5))
  await settle()
  assert.deepEqual([stream.sent, done()], [1, [[5, 'peer']]])
  await stream.close()
  stream.dispatchEvent(new Event('close'))
  guests.send('peer', new Uint8Array(7))
  await settle()
  assert.deepEqual([stream.sent, done()], [1, [[5, 'peer'], [7, 'peer']]])
  guests.stop()
})

test('a stream that waits for the code for a key is forgotten when it ends', () => lacking(async ({ seen, stream, rare, say, until }) => {
  const asks = async () => { const from = seen.asked; await new Promise(resolve => setTimeout(resolve, 200)); return seen.asked - from }
  await say(rare)
  await until(() => seen.asked)
  assert.ok(await asks() > 2)
  stream.abort(Error('gone'))
  await new Promise(resolve => setTimeout(resolve, 100))
  assert.equal(await asks(), 0)
}))
