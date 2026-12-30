// What a page can observe of the members in the services' half of the inventory: exports, keys, IDs, Noise's helpers, messages, events and
// services. Each scenario runs unchanged with js-libp2p and with our module and answers with one observation for each member it covers.
const hex = data => [...data].map(b => b.toString(16).padStart(2, '0')).join('')
const text = data => new TextDecoder().decode(data)
const enc = s => new TextEncoder().encode(s)
const pause = ms => new Promise(resolve => setTimeout(resolve, ms))
const outcome = async f => { try { return show(await f()) } catch (err) { return err.name } }
const until = async test => { for (let i = 0; i < 100 && !test(); i++) await pause(50) }
function show (x) {
  if (x === undefined) return 'undefined'
  if (typeof x === 'bigint') return x + 'n'
  if (x === null || typeof x !== 'object') return typeof x === 'function' ? 'function' : x
  if (x instanceof Uint8Array) return 'bytes ' + hex(x)
  if (Array.isArray(x)) return x.map(show)
  if (x instanceof Error) return x.name
  if (x.toMultihash && x.toCID) return 'key or ID ' + x
  if (x.getComponents) return 'address ' + x
  return Object.fromEntries(Object.entries(x).sort(([a], [b]) => a < b ? -1 : 1).map(([k, v]) => [k, show(v)]))
}
// A row for each member, for one type or for several.
const rows = (types, found) => Object.fromEntries(types.split(' ').flatMap(type => Object.entries(found).map(([k, v]) => [type + '.' + k, v])))
const start = (api, services, extra) => api.createLibp2p({
  connectionGater: { denyDialMultiaddr: () => false }, transports: [api.webSockets()], connectionEncrypters: [api.noise()], streamMuxers: [api.yamux()],
  services: { identify: api.identify(), ...services }, ...extra
})
const soon = () => ({ signal: AbortSignal.timeout(6000) })
const listening = target => {
  const seen = []
  const once = () => seen.push('once')
  const every = evt => seen.push(evt.type)
  target.addEventListener('probe', once, { once: true })
  target.addEventListener('probe', every)
  const before = target.listenerCount('probe')
  target.dispatchEvent(new CustomEvent('probe'))
  const sent = target.safeDispatchEvent('probe', { detail: 1 })
  const after = target.listenerCount('probe')
  target.removeEventListener('probe', every)
  target.dispatchEvent(new CustomEvent('probe'))
  return Object.fromEntries(['addEventListener', 'removeEventListener', 'dispatchEvent', 'safeDispatchEvent', 'listenerCount'].map(k => [k, [typeof target[k], before, sent, after, target.listenerCount('probe'), seen]]))
}

export const scenarios = {
  async exports (api, { names }) {
    return Object.fromEntries(await Promise.all(names.map(async ([pkg, name]) => [pkg + '.' + name, pkg === '@libp2p/dcutr' && name === 'multicodec' ? show(api['dcutr multicodec'] ?? (await import(location.origin + '/dcutr.js')).multicodec) : show(api[name])])))
  },
  async keys (api, { keys }) {
    const out = {}
    const data = Uint8Array.of(1, 2, 3)
    for (const [type, proto] of Object.entries(keys)) {
      const key = api.privateKeyFromProtobuf(Uint8Array.from(proto))
      const pub = key.publicKey
      const other = await api.generateKeyPair(type)
      const sig = await key.sign(data)
      const name = type === 'secp256k1' ? 'Secp256k1' : type
      Object.assign(out, rows(name + 'PublicKey', {
        type: pub.type, raw: show(pub.raw), jwk: show(pub.jwk), equals: [pub.equals(api.publicKeyFromRaw(pub.raw)), pub.equals(other.publicKey), pub.equals(null)],
        toMultihash: [pub.toMultihash().code, type === 'ECDSA' || show(pub.toMultihash().bytes)], toCID: [pub.toCID().code, pub.toCID().version, type === 'ECDSA' || String(pub.toCID())],
        verify: [await pub.verify(data, sig), await pub.verify(Uint8Array.of(4), sig), await outcome(() => pub.verify(data, sig, { signal: AbortSignal.abort() }))], toString: type === 'ECDSA' || String(pub)
      }), rows(name + 'PrivateKey', {
        type: key.type, publicKey: [pub.type, pub.equals(key.publicKey)], raw: show(key.raw), jwk: show(key.jwk), equals: [key.equals(api.privateKeyFromRaw(key.raw)), key.equals(other), key.equals(null)],
        sign: [type === 'ECDSA' || show(sig), await outcome(() => key.sign(data, { signal: AbortSignal.abort() }))]
      }))
      if (type === 'ECDSA') continue
      const id = api.peerIdFromPrivateKey(key)
      const again = api.peerIdFromString(String(id))
      out[name + 'PeerId.' + 'type'] = [id.type, again.type]
      Object.assign(out, rows(name + 'PeerId', {
        publicKey: [show(id.publicKey), show(again.publicKey)], toString: [String(id), JSON.stringify(id)], toMultihash: show(id.toMultihash().bytes), toCID: String(id.toCID()),
        equals: [id.equals(again), id.equals(String(id)), id.equals(id.toMultihash().bytes), id.equals(null), id.equals(api.peerIdFromPrivateKey(other))]
      }))
    }
    const url = api.peerIdFromCID({ version: 1, code: 0x920, multihash: { code: 0, digest: enc('https://example.org/a') } })
    Object.assign(out, rows('URLPeerId', {
      type: url.type, publicKey: show(url.publicKey), toString: [String(url), JSON.stringify(url)], toMultihash: show(url.toMultihash().bytes), toCID: [url.toCID().code, show(url.toCID().bytes)],
      equals: [url.equals(api.peerIdFromCID(url.toCID())), url.equals(String(url)), url.equals(null)]
    }))
    const all = kind => ['RSA', 'Ed25519', 'Secp256k1'].map(t => t + kind)
    const join = (type, from) => { for (const key of Object.keys(out)) { const [t, member] = key.split('.'); if (t === from[0]) out[type + '.' + member] = from.map(t => out[t + '.' + member]) } }
    join('PublicKey', all('PublicKey'))
    join('PrivateKey', all('PrivateKey'))
    join('PeerId', [...all('PeerId'), 'URLPeerId'])
    delete out['PublicKey.jwk']
    delete out['PrivateKey.jwk']
    return out
  },
  async crypto (api, { keys }) {
    const { privateKeyFromProtobuf, publicKeyFromProtobuf } = api
    const most = Object.entries(keys).filter(([type]) => type !== 'ECDSA').map(([, proto]) => privateKeyFromProtobuf(Uint8Array.from(proto)))
    const ids = most.map(k => api.peerIdFromPrivateKey(k))
    const seed = new Uint8Array(32).fill(7)
    const each = f => Promise.all(most.map(k => outcome(() => f(k))))
    const seeded = await api.generateKeyPairFromSeed('Ed25519', seed)
    const [a, b] = [await api.generateEphemeralKeyPair('P-256'), await api.generateEphemeralKeyPair('P-256')]
    const shared = [await a.genSharedKey(b.key), await b.genSharedKey(a.key)]
    // One pair of its own, with a fixed private key
    const made = await window.crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits'])
    const { d } = await window.crypto.subtle.exportKey('jwk', made.privateKey)
    const own = { private: Uint8Array.from(atob(d.replaceAll('-', '+').replaceAll('_', '/')), c => c.charCodeAt(0)), public: new Uint8Array(await window.crypto.subtle.exportKey('raw', made.publicKey)) }
    const forced = hex(await a.genSharedKey(b.key, own)) === hex(await b.genSharedKey(own.public))
    const stretched = {}
    for (const cipher of ['AES-128', 'AES-256', 'Blowfish']) for (const hash of ['SHA1', 'SHA256', 'SHA512']) stretched[cipher + hash] = await api.keyStretcher(cipher, hash, seed)
    const pairs = Object.values(stretched)
    return {
      ...rows('@libp2p/peer-id', {
        peerIdFromString: [ids.map(i => String(api.peerIdFromString(String(i)))), ids.map(i => String(api.peerIdFromString(String(i.toCID())))), await outcome(() => api.peerIdFromString('nonsense'))],
        peerIdFromPublicKey: most.map(k => show(api.peerIdFromPublicKey(k.publicKey).publicKey)), peerIdFromPrivateKey: ids.map(show),
        peerIdFromMultihash: [ids.map(i => show(api.peerIdFromMultihash(i.toMultihash()))), await outcome(() => api.peerIdFromMultihash({ code: 0x55, digest: seed, bytes: seed }))],
        peerIdFromCID: [ids.map(i => show(api.peerIdFromCID(i.toCID()))), await outcome(() => api.peerIdFromCID({ version: 1, code: 0x55, multihash: ids[0].toMultihash() }))]
      }),
      ...rows('@libp2p/crypto/keys', {
        generateKeyPair: [await Promise.all(['Ed25519', 'secp256k1', 'RSA', 'ECDSA'].map(async t => (await api.generateKeyPair(t)).type)), await outcome(() => api.generateKeyPair('nonsense'))],
        generateKeyPairFromSeed: [show(seeded.raw), await outcome(() => api.generateKeyPairFromSeed('RSA', seed))],
        publicKeyFromProtobuf: await each(k => publicKeyFromProtobuf(api.publicKeyToProtobuf(k.publicKey)).raw), publicKeyFromRaw: await each(k => api.publicKeyFromRaw(k.publicKey.raw).type),
        publicKeyFromMultihash: await Promise.all(most.filter(k => k.type !== 'RSA').map(k => outcome(() => api.publicKeyFromMultihash(k.publicKey.toMultihash()).raw))), publicKeyToProtobuf: await each(k => api.publicKeyToProtobuf(k.publicKey)),
        publicKeyForPeer: [await outcome(() => api.publicKeyForPeer(ids[0]).raw), await outcome(() => api.publicKeyForPeer(api.peerIdFromString('QmYyQSo1c1Ym7orWxLYvCrM2EmxFTANf8wXmmE7DWjhx5N')))],
        privateKeyFromProtobuf: await each(k => privateKeyFromProtobuf(api.privateKeyToProtobuf(k)).raw), privateKeyFromRaw: await each(k => api.privateKeyFromRaw(k.raw).type), privateKeyToProtobuf: await each(k => api.privateKeyToProtobuf(k)),
        privateKeyToCryptoKeyPair: await each(async k => Object.values(await api.privateKeyToCryptoKeyPair(k)).map(x => x.type).sort()),
        privateKeyFromCryptoKeyPair: await each(async k => (await api.privateKeyFromCryptoKeyPair(await api.privateKeyToCryptoKeyPair(k))).raw),
        generateEphemeralKeyPair: [Object.keys(a).sort(), await Promise.all(['P-256', 'P-384', 'P-521'].map(async c => (await api.generateEphemeralKeyPair(c)).key.length)), await outcome(() => api.generateEphemeralKeyPair('P-1'))],
        keyStretcher: [show(stretched), await outcome(() => api.keyStretcher('x', 'SHA1', seed)), await outcome(() => api.keyStretcher('AES-128', 'x', seed)), await outcome(() => api.keyStretcher('AES-128', 'SHA1'))]
      }),
      ...rows('ECDHKey', { key: [a.key.constructor.name, a.key.length, a.key[0]], genSharedKey: [hex(shared[0]) === hex(shared[1]), shared[0].length, await outcome(() => a.genSharedKey(Uint8Array.of(1)))] }),
      ...rows('ECDHKeyPair', { private: [forced, await outcome(() => a.genSharedKey(b.key, { ...own, private: Uint8Array.of(1) }))], public: [forced, await outcome(() => a.genSharedKey(b.key, { ...own, public: Uint8Array.of(1) }))] }),
      ...rows('EnhancedKeyPair', { k1: pairs.map(p => show(p.k1)), k2: pairs.map(p => show(p.k2)) }),
      ...rows('EnhancedKey', { iv: pairs.map(p => show(p.k1.iv)), cipherKey: pairs.map(p => show(p.k1.cipherKey)), macKey: pairs.map(p => show(p.k1.macKey)) })
    }
  },
  async noise (api) {
    const { pureJsCrypto: c } = api
    const [seed, nonce, ad, key] = [new Uint8Array(32).fill(3), new Uint8Array(12).fill(4), enc('ad'), new Uint8Array(32).fill(5)]
    const pair = c.generateX25519KeyPairFromSeed(seed)
    const fresh = [c.generateX25519KeyPair(), c.generateX25519KeyPair()]
    const sealed = c.chaCha20Poly1305Encrypt(enc('hello'), nonce, ad, key).subarray()
    const dst = new Uint8Array(5)
    const members = {
      hashSHA256: show(c.hashSHA256(seed)), getHKDF: show(c.getHKDF(seed, key)), generateX25519KeyPairFromSeed: show(pair),
      generateX25519KeyPair: [...fresh.map(k => [k.publicKey.length, k.privateKey.length]), hex(fresh[0].privateKey) === hex(fresh[1].privateKey)],
      generateX25519SharedKey: [show(c.generateX25519SharedKey(key, pair.publicKey)), hex(c.generateX25519SharedKey(fresh[0].privateKey, fresh[1].publicKey)) === hex(c.generateX25519SharedKey(fresh[1].privateKey, fresh[0].publicKey))],
      chaCha20Poly1305Encrypt: show(sealed), chaCha20Poly1305Decrypt: [text(c.chaCha20Poly1305Decrypt(sealed, nonce, ad, key).subarray()), text(c.chaCha20Poly1305Decrypt(sealed, nonce, ad, key, dst)), text(dst),
        await outcome(() => c.chaCha20Poly1305Decrypt(sealed.map(x => x ^ 1), nonce, ad, key)) !== 'undefined']
    }
    return { ...rows('ICryptoInterface', members), '@libp2p/noise.pureJsCrypto': members, 'KeyPair.publicKey': show(pair.publicKey), 'KeyPair.privateKey': show(pair.privateKey) }
  },
  // Factories of transports, encrypter and muxer, called as js-libp2p calls them
  async factories (api, { addr }) {
    let components
    const node = await start(api, { inspect: c => { components = c; return {} } })
    const peer = addr.split('/p2p/')[1]
    const list = ['/ip4/1.2.3.4/tcp/1/ws', '/dns4/example.org/tcp/443/tls/ws', '/ip4/1.2.3.4/tcp/1', '/ip4/1.2.3.4/udp/1/quic-v1/webtransport', '/ip4/1.2.3.4/udp/1/webrtc-direct/certhash/uEiAkH5a4DPGKUuOBjYw0CgwjvcJCJMD2K_1aluKR_tpevQ',
      `/ip4/1.2.3.4/tcp/1/ws/p2p/${peer}/p2p-circuit/p2p/${peer}`, `/ip4/1.2.3.4/tcp/1/ws/p2p/${peer}/p2p-circuit/webrtc/p2p/${peer}`].map(a => api.multiaddr(a))
    const out = {}
    const made = async (row, factory) => {
      out[row] = await outcome(async () => {
        const t = factory()(components)
        return [t[Symbol.toStringTag], t[Symbol.for('@libp2p/service-capabilities')], typeof t.dial, typeof t.createListener, t.dialFilter?.(list).map(String), t.listenFilter?.(list).map(String), await outcome(() => typeof t.createListener({}))]
      })
    }
    for (const [row, name] of [['websockets', 'webSockets'], ['webtransport', 'webTransport'], ['webrtc', 'webRTC'], ['webrtc', 'webRTCDirect'], ['circuit-relay-v2', 'circuitRelayTransport']]) await made('@libp2p/' + row + '.' + name, api[name])
    for (const name of ['noise', 'yamux']) {
      out['@libp2p/' + name + '.' + name] = await outcome(() => {
        const t = api[name]()(components)
        return [t.protocol, t[Symbol.toStringTag], t[Symbol.for('@libp2p/service-capabilities')], typeof (t.secureOutbound ?? t.createStreamMuxer)]
      })
    }
    await node.stop()
    return out
  },
  // What a dial tells while it is under way, and what it counts
  async dials (api, { addr }) {
    const sent = async (transport, address, signal) => {
      const counts = []
      const group = name => ({ increment: values => counts.push([name, values]) })
      const nothing = () => ({ update () {}, increment () {}, decrement () {}, timer: () => () => {}, reset () {}, observe () {} })
      const metrics = () => ({
        registerCounterGroup: name => name.includes('_dialer_events_') ? group(name) : nothing(),
        trackMultiaddrConnection () {}, trackProtocolStream () {}, traceFunction: (name, fn) => fn, start () {}, stop () {},
        ...Object.fromEntries(['registerMetric', 'registerMetricGroup', 'registerCounter', 'registerHistogram', 'registerHistogramGroup', 'registerSummary', 'registerSummaryGroup'].map(k => [k, nothing]))
      })
      const node = await start(api, {}, { metrics, transports: [transport()] })
      const events = []
      const told = await outcome(async () => { await node.dial(api.multiaddr(address), { signal: AbortSignal.timeout(signal), onProgress: evt => events.push([evt.type, evt.detail]) }) })
      await node.stop()
      return { told, counts, events: events.filter(([type]) => /^(websockets|webtransport|upgrader):/.test(type)).map(([type, detail]) => [type, show(detail)]) }
    }
    const good = await sent(api.webSockets, addr, 6000)
    const bad = await sent(api.webSockets, '/ip4/127.0.0.1/tcp/1/ws', 6000)
    const certhash = '/certhash/uEiAkH5a4DPGKUuOBjYw0CgwjvcJCJMD2K_1aluKR_tpevQ'
    const session = typeof WebTransport === 'undefined' ? {} : await sent(api.webTransport, '/ip4/127.0.0.1/udp/9/quic-v1/webtransport' + certhash, 1500)
    return {
      'WebSocketsDialEvents.type': [good.told, bad.told, good.events.map(([type]) => type), bad.events.map(([type]) => type)],
      'WebSocketsDialEvents.detail': [good.events.map(([, detail]) => detail), bad.events.map(([, detail]) => detail)],
      'WebSocketsMetrics.dialerEvents': [good.counts, bad.counts],
      'WebTransportDialEvents.type': session.events?.map(([type]) => type) ?? [], 'WebTransportDialEvents.detail': session.events?.map(([, detail]) => detail) ?? [],
      'WebTransportMetrics.dialerEvents': session.counts ?? []
    }
  },
  async components (api, { wanted }) {
    let components
    const node = await start(api, { inspect: c => { components = c; return {} } })
    const out = Object.fromEntries(await Promise.all(wanted.map(async name => ['components.' + name, await outcome(() => typeof components[name])])))
    await node.stop()
    return out
  },
  async identify (api, { addr }) {
    const node = await start(api, {})
    const heard = new Promise(resolve => node.addEventListener('peer:identify', ({ detail }) => resolve(detail), { once: true }))
    const conn = await node.dial(api.multiaddr(addr), soon())
    const facts = i => ({
      peerId: i.peerId.equals(conn.remotePeer), connection: i.connection.id === conn.id, listenAddrs: i.listenAddrs.map(String), protocols: [...i.protocols].sort(), protocolVersion: i.protocolVersion, agentVersion: i.agentVersion,
      publicKey: show(i.publicKey), observedAddr: String(i.observedAddr).replace(/tcp\/\d+/, 'tcp').replace(String(node.peerId), 'PAGE'), signedPeerRecord: [Object.keys(i.signedPeerRecord).sort(), i.signedPeerRecord.addresses.map(String), typeof i.signedPeerRecord.seq]
    })
    const event = facts(await heard)
    const asked = facts(await node.services.identify.identify(conn, soon()))
    await node.stop()
    return { ...rows('IdentifyResult', Object.fromEntries(Object.keys(event).map(k => [k, [event[k], asked[k]]]))), 'Identify.identify': [event, asked] }
  },
  async messages (api, { addr, unsigned }) {
    const out = {}
    for (const [type, at, policy] of [['SignedMessage', addr, 'StrictSign'], ['UnsignedMessage', unsigned, 'StrictNoSign']]) {
      const node = await start(api, { pubsub: api.gossipsub({ globalSignaturePolicy: policy, heartbeatInterval: 200, allowPublishToZeroTopicPeers: true }) })
      const p = node.services.pubsub
      const seen = {}
      for (const name of ['message', 'subscription-change', 'gossipsub:heartbeat', 'gossipsub:message', 'gossipsub:graft', 'gossipsub:prune']) p.addEventListener(name, evt => { seen[name] ??= evt })
      out['GossipSub.subscribe'] = [show(p.subscribe('news')), p.getTopics()]
      const { remotePeer } = await node.dial(api.multiaddr(at), soon())
      const near = x => x?.equals?.(remotePeer) ? 'the server' : show(x)
      await until(() => p.getMeshPeers('news').length)
      const { recipients } = await p.publish('ask', enc('send'))
      await until(() => seen.message && seen['gossipsub:message'])
      const m = seen.message.detail
      const shape = msg => ({ keys: Object.keys(msg).sort(), type: msg.type, from: near(msg.from), topic: msg.topic, data: show(msg.data), sequenceNumber: typeof msg.sequenceNumber, signature: msg.signature?.constructor.name + msg.signature?.length, key: show(msg.key) })
      const said = shape(m)
      Object.assign(out, rows(type, type === 'SignedMessage' ? said : { type: said.type, topic: said.topic, data: said.data }))
      for (const k of ['type', 'topic', 'data']) out['Message.' + k] = [out['SignedMessage.' + k], said[k]]
      if (policy === 'StrictNoSign') { await node.stop(); continue }
      const { subscriptions, peerId } = seen['subscription-change'].detail
      const { propagationSource, msgId, msg } = seen['gossipsub:message'].detail
      const { detail: mesh } = seen['gossipsub:graft']
      Object.assign(out, {
        'PublishResult.recipients': recipients.map(near), 'Subscription.topic': subscriptions.map(s => s.topic).sort(), 'Subscription.subscribe': subscriptions.map(s => s.subscribe),
        'SubscriptionChangeData.peerId': near(peerId), 'SubscriptionChangeData.subscriptions': subscriptions.map(s => Object.keys(s).sort()),
        'GossipsubMessage.propagationSource': [typeof propagationSource, near(propagationSource), String(propagationSource) === String(remotePeer)], 'GossipsubMessage.msgId': [typeof msgId, msgId.length], 'GossipsubMessage.msg': shape(msg),
        'MeshPeer.peerId': [typeof mesh.peerId, String(mesh.peerId) === String(remotePeer)], 'MeshPeer.topic': mesh.topic, 'MeshPeer.direction': mesh.direction,
        'GossipSub.getPeers': p.getPeers().map(near), 'GossipSub.getSubscribers': [p.getSubscribers('news').map(near), p.getSubscribers('none')], 'GossipSub.protocols': show(p.protocols), 'GossipSub.globalSignaturePolicy': p.globalSignaturePolicy
      })
      const asked = []
      p.topicValidators.set('news', (from, message) => { asked.push([near(from), show(message.data)]); return 'reject' })
      delete seen.message
      await p.publish('ask', enc('more'))
      await until(() => asked.length)
      await pause(100)
      out['GossipSub.topicValidators'] = [asked, seen.message === undefined, p.topicValidators instanceof Map]
      out['GossipSub.publish'] = [out['PublishResult.recipients'], await outcome(() => p.publish('nobody', enc('x'))), await outcome(() => p.publish('news', new Uint8Array(20_000_000)))]
      p.unsubscribe('news')
      await until(() => seen['gossipsub:prune'])
      out['GossipSub.getTopics'] = out['GossipSub.unsubscribe'] = [p.getTopics(), p.getMeshPeers('news')]
      for (const name of Object.keys(seen)) out['GossipSubEvents.' + name] = [seen[name].type, seen[name].constructor.name, typeof seen[name].detail]
      out['GossipSubEvents.message'] = said
      Object.assign(out, rows('GossipSub', listening(p)))
      await node.stop()
    }
    return out
  },
  // One event of each kind: a value, a provider and a peer that the server knows, one that has to be dialed, and one that fails
  async queries (api, { addr, broken, far }) {
    const rules = { validators: { app: async () => {} }, selectors: { app: () => 0 } }
    const node = await start(api, { ping: api.ping(), dht: api.kadDHT({ protocol: '/x/kad/1.0.0', initialQuerySelfInterval: 1, peerInfoMapper: api.passthroughMapper, ...rules }) })
    const { dht } = node.services
    const ids = { [addr.split('/p2p/')[1]]: 'SERVER', [broken.split('/p2p/')[1]]: 'BROKEN', [far.split('/p2p/')[1]]: 'FAR', [String(node.peerId)]: 'PAGE' }
    const name = s => typeof s === 'string' ? Object.entries(ids).reduce((s, [id, name]) => s.replaceAll(id, name), s) : s
    const tidy = x => JSON.parse(name(JSON.stringify(x)))
    const { remotePeer } = await node.dial(api.multiaddr(addr), soon())
    // It hears of the other one by asking for itself.
    await until(() => dht.routingTable.size > 1)
    const seen = {}
    const progress = []
    const opts = () => ({ ...soon(), onProgress: evt => { if (evt.type.startsWith('kad-dht')) progress.push([evt.type, typeof evt.detail.name]) } })
    const run = async it => { const all = []; try { for await (const e of it) { all.push(e); (seen[e.name] ??= []).push(e) } } catch (err) { all.push({ name: err.name }) } return all.map(e => e.name) }
    const key = enc('/app/a')
    const cid = api.peerIdFromString(broken.split('/p2p/')[1]).toCID()
    const jobs = {}
    jobs.put = await run(dht.put(key, enc('value'), opts()))
    jobs.get = await run(dht.get(key, opts()))
    jobs.provide = await run(dht.provide(cid, opts()))
    jobs.findProviders = await run(dht.findProviders(cid, opts()))
    jobs.findPeer = [(await run(dht.findPeer(remotePeer, opts()))).at(-1), (await run(dht.findPeer(api.peerIdFromString(far.split('/p2p/')[1]), { ...opts(), useCache: false }))).includes('FINAL_PEER')]
    await node.dial(api.multiaddr(broken), soon())
    await until(() => dht.routingTable.size > 2)
    jobs.getClosestPeers = [...new Set(await run(dht.getClosestPeers(key, opts())))].sort()
    jobs.cancelReprovide = await outcome(() => dht.cancelReprovide(cid))
    const types = { SEND_QUERY: 'SendQueryEvent', PEER_RESPONSE: 'PeerResponseEvent', FINAL_PEER: 'FinalPeerEvent', QUERY_ERROR: 'QueryErrorEvent', PROVIDER: 'ProviderEvent', VALUE: 'ValueEvent', DIAL_PEER: 'DialPeerEvent', PATH_ENDED: 'PathEndedEvent' }
    const out = {}
    const all = Object.values(seen).flat()
    const ordered = k => k.slice().sort()
    for (const [event, list] of Object.entries(seen)) {
      const type = types[event]
      const keys = ordered([...new Set(list.flatMap(e => Object.keys(e)))])
      for (const k of keys) {
        if (k === 'path') out[type + '.path'] = ordered([...new Set(list.map(e => JSON.stringify(Object.keys(e.path).sort())))])
        else if (k === 'closer') out[type + '.closer'] = [list.some(e => e.closer.length), ordered([...new Set(list.flatMap(e => e.closer).flatMap(p => Object.keys(p)))]), list.flatMap(e => e.closer).every(p => p.id.toMultihash && p.multiaddrs.every(a => a.getComponents))]
        else out[type + '.' + k] = ordered([...new Set(list.filter(e => k in e).map(e => JSON.stringify(k === 'record' ? e.record && { key: show(e.record.key), value: show(e.record.value), at: e.record.timeReceived?.constructor.name } : tidy(show(e[k])))))])
      }
    }
    out['QueryEvent.type'] = ordered([...new Set(all.map(e => e.type + e.name))])
    out['QueryEvent.name'] = ordered([...new Set(all.map(e => e.name))])
    out['QueryEvent.path'] = all.every(e => typeof e.path.index === 'number')
    const record = seen.PEER_RESPONSE.find(e => e.record).record
    Object.assign(out, rows('DHTRecord', { key: show(record.key), value: show(record.value), timeReceived: record.timeReceived.constructor.name }))
    const paths = all.map(e => e.path)
    Object.assign(out, rows('DisjointPath', Object.fromEntries(['index', 'queued', 'running', 'total'].map(k => [k, [paths.every(p => Number.isInteger(p[k])), paths.some(p => p[k] === -1), paths.some(p => p[k] > 0)]]))))
    out['DHTProgressEvents.type'] = ordered([...new Set(progress.map(p => p[0]))])
    out['DHTProgressEvents.detail'] = [...new Set(progress.map(p => p[1]))]
    // Which of two peers answers first is chance, and how many paths there are is told by DisjointPath.
    for (const k of ['put', 'get', 'provide', 'findProviders']) jobs[k] = ordered(jobs[k].filter(name => name !== 'PATH_ENDED'))
    Object.assign(out, rows('KadDHT SingleKadDHT', jobs))
    Object.assign(out, rows('KadDHT SingleKadDHT', { validators: Object.keys(dht.validators).sort(), selectors: Object.keys(dht.selectors).sort(), k: dht.k, a: dht.a, d: dht.d, getMode: dht.getMode() }))
    out['SingleKadDHT.routingTable'] = out['RoutingTable.size'] = dht.routingTable.size
    const at = new Date(1700000000000)
    const own = new api.Record(key, enc('value'), at)
    const read = api.Record.deserialize(own.serialize())
    Object.assign(out, rows('Record', { key: show(read.key), value: show(read.value), timeReceived: [+read.timeReceived, +own.timeReceived], serialize: show(own.serialize()), prepareSerialize: show(own.prepareSerialize()) }))
    const wire = api.MessageType.codec()
    const said = []
    for (const kind of Object.values(api.MessageType).filter(k => typeof k === 'string')) wire.encode(kind, { int32: n => said.push(n) })
    out['@libp2p/kad-dht.MessageType'] = [Object.keys(api.MessageType), wire.name, wire.type, said, wire.decode({ int32: () => 4 }), await outcome(() => wire.encode('NO', { int32: () => {} })), await outcome(() => wire.decode({ int32: () => 9 }))]
    out['@libp2p/kad-dht.Record'] = [out['Record.serialize'], await outcome(() => new api.Record('x', enc('v'), at)), await outcome(() => api.Record.deserialize(Uint8Array.of(255))), await outcome(() => api.Record.deserialize(new Uint8Array())), await outcome(() => api.Record.deserialize(own.serialize().subarray(0, 4)))]
    await node.stop()
    return out
  },
  async mappers (api) {
    const id = api.peerIdFromString('12D3KooWGC6TvWhfapngX6wvJHMYvKpDMXPb3ZnCZ6dMoaMtimQ5')
    const peer = { id, multiaddrs: ['/ip4/1.2.3.4/tcp/1', '/ip4/10.0.0.1/tcp/1', '/ip4/127.0.0.1/tcp/1', '/ip4/192.168.1.1/tcp/1/ws', '/ip6/::1/tcp/1', '/ip6/2001:4860::1/tcp/1', '/ip6/fc00::1/tcp/1', '/dns4/example.org/tcp/1', '/dns4/localhost/tcp/1', '/dnsaddr/example.org', '/ip4/100.64.0.1/tcp/1', '/ip4/169.254.1.1/tcp/1'].map(a => api.multiaddr(a)) }
    return Object.fromEntries(['removePrivateAddressesMapper', 'removePublicAddressesMapper', 'passthroughMapper'].map(n => ['@libp2p/kad-dht.' + n, show(api[n](peer))]))
  }
}
