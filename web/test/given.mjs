// Services and transports that an application puts together from parts of its own choice, as the factories of js-libp2p allow: each is
// made with one part of the node replaced, and what then happens has to be the same with js-libp2p in the page and with ours.
import { met, withPages, withPeer } from './pages.mjs'
import * as js from './reference.js'
import { circuitRelayServer } from '@libp2p/circuit-relay-v2'
import { Message, MessageType } from '../node_modules/@libp2p/kad-dht/dist/src/message/dht.js'
import { lpStream } from '@libp2p/utils'
import assert from 'node:assert/strict'
import { isDeepStrictEqual } from 'node:util'

const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
const server = (services = {}, extra = {}) => js.createLibp2p({
  addresses: { listen: ['/ip4/127.0.0.1/tcp/0/ws'] }, transports: [js.webSockets()], connectionEncrypters: [js.noise()], streamMuxers: [js.yamux()],
  services: { identify: js.identify(), ping: js.ping(), fetch: js.fetch(), ...services }, ...extra
})

// In the page. Makes the service `name` with its `parts`, one of which is replaced by one that shows what is done with it.
async function open ([module, addr, name, parts, part, { options = {}, others = {}, listen, service, role }]) {
  const api = globalThis.api = await import(module)
  const log = globalThis.log = []
  const other = api.peerIdFromPrivateKey(globalThis.key ??= await api.generateKeyPair('Ed25519'))
  globalThis.names = new Map([[String(other), 'other']])
  const plain = globalThis.plain = v => {
    if (v == null || ['string', 'number', 'boolean'].includes(typeof v)) {
      let text = v
      if (typeof v === 'string') for (const [id, name] of names) text = text.replaceAll(id, name)
      return typeof text === 'string' ? text.replace(/\/tcp\/\d+/g, '/tcp/N').replace(/ browser.*/, '').replace(/^\d{13}$/, 'time') : v ?? null
    }
    if (typeof v === 'bigint') return 'bigint'
    if (typeof v === 'function') return 'function'
    if (v instanceof Uint8Array) return v.length < 60 && v[0] > 31 ? plain(new TextDecoder().decode(v)) : 'bytes'
    if (v instanceof AbortSignal) return 'signal'
    if (Array.isArray(v)) return v.map(plain)
    if (v instanceof Map) return plain(Object.fromEntries(v))
    if (v.toMultihash || api.isMultiaddr(v)) return plain(String(v))
    if (v.upgradeInbound || v.remoteWriteStatus) return 'object'
    if (v.remotePeer) return 'connection to ' + plain(String(v.remotePeer))
    return Object.fromEntries(Object.entries(v).filter(([, x]) => x !== undefined).sort(([a], [b]) => a < b ? -1 : 1).map(([k, x]) => [k, k === 'ttl' ? Math.round(x / 60000) : plain(x)]))
  }
  // Hands on to `real`, and notes the calls of `methods`.
  const noting = (real, methods, changes = {}) => new Proxy({}, {
    get (_, key) {
      if (key in changes) return changes[key]
      const value = real[key]
      if (typeof value !== 'function') return value
      return (...args) => {
        if (methods.includes(key)) log.push([key, ...args.map(plain)])
        return value.apply(real, args)
      }
    },
    has: (_, key) => key in real
  })
  class Target extends EventTarget {
    constructor () { super(); this.addEventListener('kad-dht:query:self', () => log.push('query:self')) }
    safeDispatchEvent (type, init) { log.push(['event', type]); return this.dispatchEvent(new CustomEvent(type, init)) }
  }
  if (name === 'kadDHT') Object.assign(options, { validators: { app: async () => {} }, selectors: { app: () => 0 }, peerInfoMapper: info => info })
  if (options.register) {
    // A register that keeps the last value of each gauge
    const counted = globalThis.counted = new Map()
    const collectors = globalThis.collectors = []
    options.metricsRegister = Object.fromEntries(['gauge', 'histogram', 'avgMinMax'].map(kind => [kind, ({ name, labelNames }) => {
      const at = labels => name + ' ' + (labels ? labelNames.map(k => labels[k]) : '')
      const values = (a, b) => typeof a === 'object' && !Array.isArray(a) ? [at(a), b] : [at(), a]
      return {
        inc (...args) { const [key, n = 1] = values(...args); counted.set(key, (counted.get(key) ?? 0) + n) }, set (...args) { const [key, n] = values(...args); counted.set(key, n) },
        addCollect: f => collectors.push(f), startTimer: () => () => {}, observe () {}, reset () {}
      }
    }]))
    options.metricsTopicStrToLabel = new Map([['news', 'the news']])
    delete options.register
  }
  if (options.direct) options.directPeers = [{ id: api.peerIdFromString(options.direct.split('/p2p/')[1]), addrs: [api.multiaddr(options.direct)] }]
  delete options.direct
  const metric = name => {
    log.push(['metric', name])
    const seen = kind => labels => { log.push([kind, name, ...typeof labels === 'object' ? Object.keys(labels) : []]) }
    return { update: seen('update'), increment: seen('up'), decrement: seen('down'), reset: seen('reset'), timer: of => { log.push(['timer', name, of]); return () => { log.push(['timed', name, of]) } } }
  }
  const stored = globalThis.stored = new Map()
  const listed = async function * ({ prefix = '' }) { for (const [key, value] of [...stored.values()]) if (String(key).startsWith(prefix)) yield { key, value } }
  // Its own protocols, or for pubsub the usual ones, as both sides have to open a stream
  const under = name === 'gossipsub' ? '' : '/mine'
  const replaced = {
    metrics: () => ({
      ...Object.fromEntries(['', 'Counter', 'Histogram', 'Summary'].flatMap(kind => ['', 'Group'].map(group => [`register${kind || 'Metric'}${group}`, metric]))),
      traceFunction: (name, fn) => { log.push(['trace', name]); return fn }
    }),
    datastore: () => ({
      get: async key => { if (!stored.has(String(key))) throw Object.assign(Error('Not Found'), { name: 'NotFoundError' }); return stored.get(String(key))[1] },
      has: async key => stored.has(String(key)),
      put: async (key, value) => { log.push(['put', plain(String(key))]); stored.set(String(key), [key, value]); return key },
      delete: async key => { log.push(['delete', plain(String(key))]); stored.delete(String(key)) },
      query: listed,
      async * queryKeys (q) { for await (const { key } of listed(q)) yield key }
    }),
    ping: c => noting(c.ping, [], { ping: (peer, opts) => { log.push(['ping', plain(peer)]); return globalThis.dead ? Promise.reject(Error('dead')) : c.ping.ping(peer, opts) } }),
    registrar: c => noting(c.registrar, [], {
      handle: (p, handler, o) => { log.push(['handle', p, plain(o)]); return c.registrar.handle(under + p, handler, o) },
      unhandle: p => { log.push(['unhandle', p]); return c.registrar.unhandle(under + p) },
      getProtocols: () => ['/mine']
    }),
    connectionManager: c => name === 'kadDHT' ? noting(c.connectionManager, [], { openStream: (peer, protocol, opts) => { log.push(['openStream', plain(peer), protocol]); return c.connectionManager.openStream(peer, protocol, opts) } }) : noting(c.connectionManager, ['openConnection', 'openStream', ...name === 'circuitRelayTransport' ? [] : ['getConnections']]),
    connectionGater: () => ({ denyInboundRelayedConnection: (...peers) => { log.push(['gate', ...peers.map(plain)]); return !!globalThis.closed } }),
    transportManager: c => noting(c.transportManager, ['listen', 'dial', 'dialTransportForMultiaddr']),
    randomWalk: () => ({ async * walk ({ signal }) { log.push('walk'); await new Promise(resolve => signal.addEventListener('abort', resolve)); log.push('no more') } }),
    keychain: () => noting({}, []),
    upgrader: c => noting(c.upgrader, ['upgradeInbound', 'upgradeOutbound', 'createInboundAbortSignal', 'getStreamMuxers']),
    peerStore: c => noting(c.peerStore, ['patch', 'merge']),
    addressManager: c => noting(c.addressManager, ['addObservedAddr', 'confirmObservedAddr', 'removeObservedAddr'], { getAddresses: () => [api.multiaddr('/ip4/1.2.3.4/tcp/5/ws')] }),
    events: () => globalThis.target = new Target(),
    nodeInfo: () => ({ name: 'mine', version: '1', userAgent: 'mine/1' }),
    peerId: () => other,
    privateKey: () => key,
    logger: () => ({
      forComponent: full => {
        const name = plain(full)
        log.push(['logger', name])
        const line = kind => (format, ...args) => { log.push([kind, name, plain(format)]) }
        const make = () => Object.assign(line('line'), { enabled: true, error: line('error'), trace: () => {}, newScope: make })
        return make()
      }
    })
  }
  const settle = globalThis.settle = (ms = 400) => new Promise(resolve => setTimeout(resolve, ms))
  names.set(addr.split('/p2p/')[1], 'peer')
  const privateKey = await api.generateKeyPair('Ed25519')
  names.set(String(api.peerIdFromPrivateKey(privateKey)), 'me')
  const services = Object.fromEntries(Object.entries(others).map(([k, o]) => [k, api[k](o)]))
  // An encryption and a muxer of the application's own
  const wrapped = (make, method) => c => {
    const real = make(c)
    return { protocol: real.protocol, [method]: (...args) => { log.push([method, args.length]); return real[method](...args) } }
  }
  const probe = c => {
    const given = {}
    // A node makes its encryption before its upgrader.
    for (const p of parts) role ? Object.defineProperty(given, p, { configurable: true, enumerable: true, get: () => ['keychain', 'metrics'].includes(p) ? undefined : c[p] }) : given[p] = c[p]
    if (part === 'upgrader' && role === 'encrypter') Object.defineProperty(given, part, { get: () => replaced[part](c) })
    else if (part && !['options', 'wrapped'].includes(part)) Object.defineProperty(given, part, { value: replaced[part](c) })
    return api[name](options)(given)
  }
  const transports = [api.webSockets()]
  if (service) transports.push(api.circuitRelayTransport())
  if (role === 'transport') name === 'webSockets' ? transports.splice(0, 1, probe) : transports.push(...name === 'webRTC' ? [api.circuitRelayTransport()] : [], probe)
  else if (role) globalThis.encrypter = probe
  else if (listen && !service) transports.push(probe)
  else services.probe = probe
  globalThis.node = await api.createLibp2p({
    privateKey, addresses: { listen }, connectionGater: { denyDialMultiaddr: () => false }, transports, connectionEncrypters: [part === 'wrapped' ? wrapped(api.noise(), 'secureOutbound') : role === 'encrypter' ? encrypter : api.noise()],
    streamMuxers: [part === 'wrapped' ? wrapped(api.yamux(), 'createStreamMuxer') : api.yamux()], services
  })
  globalThis.fails = f => Promise.resolve().then(f).then(plain, e => [e.name, plain(e.message)])
  if (name.startsWith('identify')) node.addEventListener('peer:identify', () => log.push(['identified on the node']))
  if (options.list || role) return
  globalThis.conn = await node.dial(api.multiaddr(addr), { signal: AbortSignal.timeout(5000) })
  await settle()
  if (part === 'events') {
    log.push('told')
    target.dispatchEvent(new CustomEvent('connection:open', { detail: conn }))
    target.dispatchEvent(new CustomEvent('self:peer:update', { detail: {} }))
    await settle()
  }
}

// What an identify stream says, read by a peer
async function read (stream) {
  const parts = []
  for await (const part of stream) parts.push(part.subarray())
  const raw = Buffer.concat(parts)
  let at = 0
  const varint = () => { let n = 0; let shift = 0; for (;;) { const b = raw[at++]; n += (b & 127) * 2 ** shift; shift += 7; if (b < 128) return n } }
  varint()
  const said = {}
  while (at < raw.length) {
    const field = varint() >> 3
    const size = varint()
    const value = raw.subarray(at, at += size)
    if (field === 1) said.key = String(js.peerIdFromPublicKey(js.publicKeyFromProtobuf(value)))
    else if (field === 2) (said.addrs ??= []).push(String(js.multiaddr(value)))
    else if (field === 3) (said.protocols ??= []).push(String(value))
    // js-libp2p adds who is asking.
    else if (field === 4) said.observed = String(js.multiaddr(value)).replace(/\/tcp\/\d+/, '').replace(/\/p2p\/\w+$/, '')
    else if (field === 8) said.signed = true
    else said[field] = String(value).replace(/ browser.*/, '')
  }
  said.protocols?.sort()
  return said
}

const of = { ping: ['registrar', 'connectionManager'] }
of.fetch = of.ping
of.identify = ['peerId', 'privateKey', 'peerStore', 'registrar', 'addressManager', 'events', 'logger', 'nodeInfo']
of.identifyPush = [...of.identify, 'connectionManager']
of.bootstrap = ['peerStore', 'logger', 'connectionManager']
of.kadDHT = ['addressManager', 'connectionManager', 'datastore', 'events', 'logger', 'metrics', 'peerId', 'peerStore', 'ping', 'privateKey', 'registrar']
of.gossipsub = ['connectionManager', 'logger', 'peerId', 'peerStore', 'privateKey', 'registrar']
of.dcutr = ['addressManager', 'connectionManager', 'logger', 'peerStore', 'registrar', 'transportManager']
of.circuitRelayTransport = ['addressManager', 'connectionGater', 'connectionManager', 'events', 'logger', 'peerId', 'peerStore', 'randomWalk', 'registrar', 'transportManager', 'upgrader']

// What our swarm does with its own stands at the end: another key, and for calls another registrar and upgrader.
of.webSockets = ['events', 'logger', 'metrics']
of.webTransport = ['logger', 'metrics', 'peerId', 'upgrader', 'privateKey']
of.webRTCDirect = ['datastore', 'keychain', 'logger', 'metrics', 'peerId', 'transportManager', 'upgrader', 'privateKey']
of.webRTC = ['connectionManager', 'events', 'logger', 'metrics', 'peerId', 'transportManager', 'registrar', 'upgrader']
of.noise = ['logger', 'metrics', 'peerId', 'privateKey', 'upgrader']

// In the page: dials, uses the connection and ends it.
async function visit ([addr, sorted, steps]) {
  const seen = await fails(async () => {
    names.set(addr.split('/p2p/').at(-1), 'peer')
    const c = await node.dial(api.multiaddr(addr), { signal: AbortSignal.timeout(6000), onProgress: ({ type }) => steps?.push(type) })
    await settle(200)
    const seen = [...steps?.filter(type => type.startsWith('webtransport:')) ?? [], plain(c.remoteAddr), c.direction, c.encryption, c.multiplexer, await node.services.ping.ping(c.remotePeer) >= 0]
    globalThis.leave = async () => { await c.close(); await settle(200) }
    return seen
  })
  if (sorted) log.splice(0, log.length, ...[...new Set(log.map(x => JSON.stringify(x)))].sort())
  return seen
}

// In the page: leaves out what js-libp2p's channels say of their insides, the logger of a Noise of its own, and the streams that it counts. Ours counts connections.
function quiet () {
  const kept = x => ['line', 'error'].includes(x[0]) ? /^dial %a$|session/.test(x[2]) : !/_stream|listener_events|libp2p.noise/.test(x.join())
  log = [...new Set(log.map(x => typeof x === 'string' ? x : JSON.stringify(x)))].map(x => JSON.parse(x)).filter(kept)
}

async function scenarios (page, module, direct, session, lossy) {
  const out = {}
  // WebKit sometimes never tells a page that a channel has opened, and then a call with js-libp2p fails, about one in fifty (trace.mjs). It
  // gets a second try, and says so. Ours gets none.
  async function run (...what) {
    await once(...what)
    if (!lossy || what[0] !== 'webRTC' || out[`webRTC ${what[1] ?? 'as it is'}`]?.[0] !== 'ERROR') return
    console.log('js-libp2p failed in webRTC', what[1] ?? 'as it is', 'and tries once more')
    await once(...what)
  }
  async function once (service, part, make, init, test) {
    const name = `${service} ${part ?? 'as it is'}`
    service = service.split(' ')[0]
    if (process.env.ONLY && !name.includes(process.env.ONLY)) return
    const peer = await make()
    try {
      await page.evaluate(open, [module, String(peer.getMultiaddrs()[0]), service, of[service], part, typeof init === 'function' ? init(peer) : init])
      await met(peer)
      const seen = await test(peer, part === 'registrar' ? '/mine' : '')
      await page.evaluate(() => node.stop())
      // When the node has identified the peer, which the service may see before or after its own.
      const told = (await page.evaluate(() => log)).filter(x => x[0] !== 'identified on the node')
      out[name] = [seen, told]
    } catch (err) {
      out[name] = ['ERROR', err.message.split('\n')[0]]
      await page.evaluate(() => globalThis.node?.stop()).catch(() => {})
    } finally { await peer.stop() }
  }
  const echo = async (peer, protocol) => {
    const stream = await peer.dialProtocol(peer.getPeers()[0], protocol)
    stream.send(new Uint8Array(32).fill(7))
    for await (const part of stream) { await stream.close(); return part.length }
  }
  for (const part of [undefined, ...of.ping]) {
    await run('ping', part, server, { others: { identify: {} } }, async (peer, prefix) => [
      await page.evaluate(async () => [await node.services.probe.ping(conn.remotePeer) >= 0, node.getProtocols().sort()]), await echo(peer, prefix + '/ipfs/ping/1.0.0')
    ])
  }
  for (const part of [undefined, ...of.fetch]) {
    await run('fetch', part, server, { others: { identify: {} } }, async (peer, prefix) => {
      peer.services.fetch.registerLookupFunction('k', async key => new TextEncoder().encode('you asked for it'))
      return [await page.evaluate(async () => {
        node.services.probe.registerLookupFunction('/a', async () => Uint8Array.of(1, 2))
        const { fetch } = node.services.probe
        const ask = key => fails(() => node.services.probe.fetch(conn.remotePeer, key))
        return [await ask('key'), await ask('other'), node.getProtocols().sort()]
      }), prefix ? (await (async () => {
        const stream = await peer.dialProtocol(peer.getPeers()[0], prefix + '/libp2p/fetch/0.0.1')
        stream.send(Uint8Array.of(4, 10, 2, 47, 97))
        for await (const part of stream) return [...part.subarray()]
      })()) : [...await peer.services.fetch.fetch(peer.getPeers()[0], '/a')]]
    })
  }
  for (const part of [undefined, ...of.identify]) {
    await run('identify', part, server, {}, async (peer, prefix) => {
      const asked = await page.evaluate(async () => [await fails(() => node.services.probe.identify(conn)),
        await node.peerStore.get(conn.remotePeer).then(p => plain([p.protocols, p.metadata]), e => e.name), await node.peerStore.get(node.peerId).then(p => [p.protocols.sort(), plain(p.metadata)])])
      const said = await read(await peer.dialProtocol(peer.getPeers()[0], prefix + '/ipfs/id/1.0.0'))
      return [asked, await page.evaluate(said => plain(said), said)]
    })
  }
  for (const part of [undefined, ...of.identifyPush]) {
    // The server's own pushes would come when its clock says so
    await run('identifyPush', part, () => server({ push: js.identifyPush({ runOnSelfUpdate: false }) }), { options: { debounce: 50 }, others: { identify: {} } }, async (peer, prefix) => {
      const id = peer.getPeers()[0]
      const known = async () => { const { protocols, addresses, metadata } = await peer.peerStore.get(id); return [protocols.sort(), addresses.map(a => String(a.multiaddr)), new TextDecoder().decode(metadata.get('AgentVersion')).replace(/ browser.*/, '')] }
      await page.evaluate(() => { log.push('late'); return node.handle('/late', () => {}) })
      await wait(400)
      const alone = await known()
      await page.evaluate(() => { log.push('pushed'); return node.services.probe.push() })
      await wait(400)
      const pushed = await known()
      // One of the peer's, by hand
      await page.evaluate(() => { log.push('told by the peer') })
      const stream = await peer.dialProtocol(id, prefix + '/ipfs/id/push/1.0.0')
      stream.send(Uint8Array.of(6, 26, 4, 47, 110, 101, 119))
      await stream.close()
      await wait(300)
      return [alone, pushed, await page.evaluate(async () => (await node.peerStore.get(conn.remotePeer)).protocols)]
    })
  }
  for (const part of [undefined, ...of.bootstrap]) {
    await run('bootstrap', part, server, peer => ({ options: { timeout: 100, list: [String(peer.getMultiaddrs()[0])] } }), async () => {
      await wait(600)
      return page.evaluate(async () => plain([node.getPeers(), await node.peerStore.all().then(all => all.map(p => [p.id, [...p.tags.keys()]]))]))
    })
  }
  for (const part of [undefined, ...of.circuitRelayTransport]) {
    const relay = () => server({ relay: circuitRelayServer() })
    await run('circuitRelayTransport', part, relay, { listen: ['/p2p-circuit'], others: { identify: {}, ping: {} } }, async (peer, prefix) => {
      const far = await js.createLibp2p({
        addresses: { listen: [peer.getMultiaddrs()[0] + '/p2p-circuit'] }, transports: [js.webSockets(), js.circuitRelayTransport()], connectionEncrypters: [js.noise()], streamMuxers: [js.yamux()],
        connectionGater: { denyDialMultiaddr: () => false }, services: { identify: js.identify(), ping: js.ping() }
      })
      try {
        while (!far.getMultiaddrs().length) await wait(50)
        const [there] = far.getMultiaddrs().map(String)
        const out = await page.evaluate(async addr => {
          names.set(addr.split('/').at(-1), 'far')
          log.push('dial')
          const there = await fails(async () => {
            const c = await node.dial(api.multiaddr(addr), { signal: AbortSignal.timeout(5000) })
            const seen = [c.direct, plain(c.remoteAddr), typeof c.limits.bytes, c.limits.seconds, Object.keys(c.limits), await node.services.ping.ping(c.remotePeer) >= 0, c.limits.bytes < 131072n]
            await c.close()
            return seen
          })
          await settle(200)
          log.push('called')
          return [node.getMultiaddrs().map(String).map(plain), there]
        }, there)
        const back = async () => {
          const c = await far.dial(js.multiaddr(there.replace(/\/p2p-circuit.*/, '') + '/p2p-circuit/p2p/' + peer.getPeers().find(p => !p.equals(far.peerId))), { signal: AbortSignal.timeout(4000) })
          const ms = await far.services.ping.ping(c.remotePeer)
          await c.close()
          return ms >= 0
        }
        const called = await back().catch(err => [err.name, err.message])
        await wait(200)
        await page.evaluate(() => { globalThis.closed = true })
        const again = part === 'connectionGater' ? await back().catch(err => [err.name, err.message]) : 0
        await wait(100)
        await page.evaluate(() => { globalThis.closed = false })
        return [out, prefix ? 'not asked' : called, again]
      } finally { await far.stop() }
    })
  }
  // The transports, and Noise
  for (const part of [undefined, ...of.webSockets]) {
    await run('webSockets', part, server, { role: 'transport', others: { identify: {}, ping: {} } }, async peer => {
      const good = await page.evaluate(visit, [String(peer.getMultiaddrs()[0])])
      const known = peer.getPeers().length
      await page.evaluate(() => leave())
      const bad = await page.evaluate(visit, ['/ip4/127.0.0.1/tcp/1/ws'])
      // What js-libp2p's streams say of their insides is for those who read its code.
      await page.evaluate(() => { log = log.filter(x => !['line', 'error'].includes(x[0]) || x[1] === 'libp2p:websockets') })
      return [good, known, bad]
    })
  }
  for (const part of [undefined, 'wrapped', ...of.noise]) {
    await run('noise', part, server, { role: 'encrypter', others: { identify: {}, ping: {} } }, async peer => {
      const good = await page.evaluate(visit, [String(peer.getMultiaddrs()[0]), true])
      const who = await page.evaluate(ids => ids.map(plain), peer.getPeers().map(String))
      await page.evaluate(() => leave())
      const wrong = String(js.peerIdFromPrivateKey(await js.generateKeyPair('Ed25519')))
      const [name] = await page.evaluate(visit, [String(peer.getMultiaddrs()[0]).replace(/[^/]+$/, wrong), true])
      // Whether another packet of the first connection came before it was gone is a matter of time. Those until then are compared above.
      await page.evaluate(() => { log = log.filter(x => typeof x === 'string' || !/packets_total/.test(x.join())) })
      return [good, who, name]
    })
  }
  for (const part of [undefined, ...of.webTransport.slice(0, -1)]) {
    await run('webTransport', part, server, { role: 'transport', others: { identify: {}, ping: {} } }, () => page.evaluate(visit, ['/ip4/127.0.0.1/udp/9/quic-v1/webtransport/certhash/uEiAkH5a4DPGKUuOBjYw0CgwjvcJCJMD2K_1aluKR_tpevQ']))
  }
  // A session that comes about, where the browser has any
  for (const part of [undefined, 'logger', 'metrics']) {
    await run('webTransport session', part, server, { role: 'transport', others: { identify: {}, ping: {} } }, async () => {
      if (!await page.evaluate(() => 'WebTransport' in globalThis)) return 'none here'
      const good = await page.evaluate(visit, [session, false, []])
      await page.evaluate(() => leave())
      await page.evaluate(quiet)
      return good
    })
  }
  for (const part of [undefined, ...of.webRTCDirect.slice(0, -1)]) {
    await run('webRTCDirect', part, server, { role: 'transport', others: { identify: {}, ping: {} } }, async () => {
      const good = await page.evaluate(visit, [direct, true])
      await page.evaluate(() => leave())
      await page.evaluate(quiet)
      return good
    })
  }
  for (const part of [undefined, ...of.webRTC.slice(0, -2)]) {
    const relay = () => server({ relay: circuitRelayServer() })
    await run('webRTC', part, relay, peer => ({ role: 'transport', listen: part === 'events' ? undefined : [peer.getMultiaddrs()[0] + '/p2p-circuit', '/webrtc'], others: { identify: {}, ping: {} } }), async peer => {
      const relayed = peer.getMultiaddrs()[0] + '/p2p-circuit'
      const there = await page.evaluate(async relayed => {
        globalThis.far = await api.createLibp2p({
          addresses: { listen: [relayed, '/webrtc'] }, transports: [api.webSockets(), api.webRTC(), api.circuitRelayTransport()], connectionEncrypters: [api.noise()], streamMuxers: [api.yamux()],
          connectionGater: { denyDialMultiaddr: () => false }, services: { identify: api.identify(), ping: api.ping() }
        })
        while (!far.getMultiaddrs().some(ma => String(ma).includes('/webrtc'))) await settle(50)
        return String(far.getMultiaddrs().find(ma => String(ma).includes('/webrtc')))
      }, relayed)
      const good = await page.evaluate(visit, [there, true])
      await page.evaluate(async () => { await leave(); await far.stop() })
      await page.evaluate(quiet)
      return [good, await page.evaluate(() => node.getMultiaddrs().map(String).map(plain).sort())]
    })
  }
  // One that it connects to by itself, and the mesh with it
  for (const part of [undefined, 'connectionManager', 'logger', 'peerStore', 'registrar', 'options', 'wrapped']) {
    const talks = () => server({ pubsub: js.gossipsub({ heartbeatInterval: 200, allowPublishToZeroTopicPeers: true }) })
    await run('gossipsub', part, talks, peer => ({ options: { heartbeatInterval: 200, direct: part === 'connectionManager' ? String(peer.getMultiaddrs()[0]) : undefined, debugName: part === 'options' ? 'mine:pubsub' : undefined }, others: { identify: {} } }), async peer => {
      const { pubsub } = peer.services
      const heard = []
      pubsub.addEventListener('message', ({ detail }) => heard.push([String(detail.from) === String(peer.getPeers()[0]), Buffer.from(detail.data).toString()]))
      pubsub.subscribe('news')
      await page.evaluate(() => { globalThis.heard = []; const { probe } = node.services; probe.addEventListener('message', ({ detail }) => heard.push([plain(detail.from), new TextDecoder().decode(detail.data)])); probe.subscribe('news') })
      await wait(900)
      await page.evaluate(() => node.services.probe.publish('news', new TextEncoder().encode('from the page')).then(() => {}))
      await pubsub.publish('news', Buffer.from('from the peer'))
      await wait(300)
      return [heard, await page.evaluate(async () => {
        const { tags } = await node.peerStore.get(conn.remotePeer)
        const out = [heard, node.services.probe.getMeshPeers('news').map(plain), [...tags.keys()].sort()]
        const lines = log.map(x => JSON.stringify(['line', 'error'].includes(x[0]) ? ['line', x[1]] : x[0] === 'openConnection' ? x.slice(0, 2) : x))
        log.splice(0, log.length, ...[...new Set(lines)].sort())
        return out
      })]
    })
  }
  // What it counts. js-libp2p packs what it sends in other ways, so of the RPCs only that there are some.
  for (const asyncValidation of [false, true]) {
    await run('gossipsub ' + (asyncValidation ? 'judged' : 'counted'), undefined, () => server({ pubsub: js.gossipsub({ heartbeatInterval: 200, allowPublishToZeroTopicPeers: true }) }), { options: { heartbeatInterval: 200, register: true, asyncValidation }, others: { identify: {} } }, async peer => {
      const { pubsub } = peer.services
      pubsub.subscribe('news')
      pubsub.subscribe('other')
      await page.evaluate(judges => {
        const { probe } = node.services
        probe.topicValidators.set('other', (id, { data }) => data[0] === 1 ? 'reject' : data[0] === 2 ? 'ignore' : 'accept')
        if (judges) probe.addEventListener('gossipsub:message', ({ detail }) => probe.reportMessageValidationResult(detail.msgId, String(detail.propagationSource), ['accept', 'reject', 'ignore'][detail.msg.data[0] % 3]))
        for (const topic of ['news', 'other', 'left']) probe.subscribe(topic)
        probe.unsubscribe('left')
      }, asyncValidation)
      await wait(900)
      for (const n of [1, 2, 3, 4, 5]) for (const topic of ['news', 'other']) await pubsub.publish(topic, Uint8Array.of(n))
      await page.evaluate(async () => { for (const n of [1, 2, 3]) await node.services.probe.publish('news', new Uint8Array(100 * n)) })
      await wait(600)
      return page.evaluate(() => {
        for (const collect of collectors) collect()
        const names = ['protocol', 'topic_subscription_status', 'topic_peer_count', 'mesh_peer_count', 'accepted_messages_total', 'ignored_messages_total', 'rejected_messages_total', 'async_validation_mcache_hit_total', 'msg_publish_count_total',
          'msg_publish_peers_total', 'msg_publish_bytes_total', 'msg_received_prevalidation_total', 'pre_validation_valid_total', 'pre_validation_duplicate_total', 'pre_validation_invalid_total', 'msg_received_invalid_by_topic_total',
          'peers_by_score_threshold_count', 'rpc_recv_message_total', 'rpc_recv_graft_total', 'rpc_recv_prune_total', 'rpc_sent_graft_total', 'rpc_sent_prune_total', 'rpc_sent_message_total', 'rpc_recv_count_total', 'rpc_sent_count_total', 'idontwant_rcv_msgids_total', 'rpc_sent_idontwant_total', 'score']
        const loose = ['rpc_recv_count_total', 'rpc_sent_count_total', 'score']
        return [...counted].filter(([key, n]) => n && names.includes(key.split(' ')[0].slice(10))).map(([key, n]) => [key, loose.includes(key.split(' ')[0].slice(10)) ? 'some' : n]).sort()
      })
    })
  }
  // Asks and is asked, keeps what others give and gives it back. What happens at once has no order, so the log has none.
  const protocol = '/x/kad/1.0.0'
  for (const part of [undefined, ...of.kadDHT]) {
    const dht = () => server({ dht: js.kadDHT({ protocol, clientMode: false, peerInfoMapper: js.passthroughMapper, validators: { app: async () => {} }, selectors: { app: () => 0 } }) })
    await run('kadDHT', part, dht, { options: { protocol, initialQuerySelfInterval: 300, ...part !== 'events' && { clientMode: false } }, others: { identify: {}, ping: {} } }, async (peer, prefix) => {
      const me = peer.getPeers()[0]
      const asked = []
      const ask = async msg => {
        const stream = await peer.dialProtocol(me, prefix + protocol)
        const lp = lpStream(stream)
        try {
          await lp.write(Message.encode({ closer: [], providers: [], ...msg }))
          if (msg.type === MessageType.ADD_PROVIDER) return await wait(100)
          const { type, closer, providers, record } = Message.decode(await lp.read({ signal: AbortSignal.timeout(2000) }))
          asked.push([type, ...[closer, providers].map(list => list.map(p => [js.peerIdFromMultihash({ bytes: p.id, code: p.id[0], size: p.id[1], digest: p.id.subarray(2) }), p.multiaddrs.map(js.multiaddr)].flat(2).map(String))), record && Buffer.from(js.Record.deserialize(record).value).toString()])
          await stream.close()
        } catch (err) { asked.push(err.name) }
      }
      const enc = s => new TextEncoder().encode(s)
      const [block, other] = await page.evaluate(async () => {
        globalThis.enc = s => new TextEncoder().encode(s)
        const cid = globalThis.cid = { multihash: { code: 18, size: 32, digest: new Uint8Array(32).fill(3), bytes: Uint8Array.of(18, 32, ...new Uint8Array(32).fill(3)) } }
        cid.toString = () => 'cid'
        const digest = new Uint8Array(32).fill(4)
        globalThis.second = { multihash: { code: 18, size: 32, digest, bytes: Uint8Array.of(18, 32, ...digest) }, toString: () => 'second' }
        return [[...cid.multihash.bytes], [...second.multihash.bytes]]
      })
      if (part !== 'events') {
        await ask({ type: MessageType.PUT_VALUE, key: enc('/app/theirs'), record: new js.Record(enc('/app/theirs'), enc('given'), new Date()).serialize() })
        await ask({ type: MessageType.GET_VALUE, key: enc('/app/theirs') })
        await ask({ type: MessageType.FIND_NODE, key: me.toMultihash().bytes })
        await ask({ type: MessageType.ADD_PROVIDER, key: Uint8Array.from(other), providers: [{ id: peer.peerId.toMultihash().bytes, multiaddrs: [js.multiaddr('/ip4/9.9.9.9/tcp/9').bytes] }] })
        await ask({ type: MessageType.GET_PROVIDERS, key: Uint8Array.from(other) })
        await ask({ type: MessageType.PING })
      }
      const did = await page.evaluate(async () => {
        const dht = node.services.probe
        const soon = () => ({ signal: AbortSignal.timeout(4000) })
        const all = async list => { const out = []; for await (const e of list) out.push(plain(e.name === 'FINAL_PEER' ? [e.name, e.peer.id, e.from] : e.name === 'PROVIDER' ? [e.name, e.providers.map(p => p.id)] : e.name === 'VALUE' ? [e.name, e.value, e.from] : e.name)); return out }
        const out = [dht.routingTable.size, dht.getMode()]
        out.push(await fails(() => all(dht.put(enc('/app/mine'), enc('value'), soon()))), await fails(() => all(dht.get(enc('/app/mine'), soon()))))
        out.push(await fails(() => all(dht.provide(cid, soon()))), await fails(() => all(dht.findProviders(cid, soon()))), await fails(() => all(dht.findProviders(second, soon()))))
        out.push(await fails(() => all(dht.getClosestPeers(enc('any'), soon()))), await fails(() => all(dht.findPeer(conn.remotePeer, soon()))))
        await fails(() => dht.cancelReprovide(cid))
        await settle(300)
        return out
      })
      const known = await peer.peerStore.get(me).then(p => p.addresses.map(a => String(a.multiaddr)), e => e.name)
      const rest = await page.evaluate(async ({ part, asked, known }) => {
        const out = [asked.map(plain), plain(known)]
        const dht = node.services.probe
        if (part === 'events') {
          out.push(dht.getMode())
          for (const ip of ['1.2.3.4', '10.0.0.1']) {
            target.dispatchEvent(new CustomEvent('self:peer:update', { detail: { peer: { addresses: [{ multiaddr: api.multiaddr(`/ip4/${ip}/tcp/5/ws`) }] } } }))
            await settle(100)
            out.push(dht.getMode())
          }
        }
        const { tags } = await node.peerStore.get(conn.remotePeer)
        out.push([...tags].map(([name, tag]) => [name, tag.value]).sort(), [...stored.keys()].map(plain).sort())
        // Which parts of the DHT log is the same, and not each of their lines.
        const lines = log.map(x => JSON.stringify(['line', 'error'].includes(x[0]) ? ['line', x[1]] : x[0] === 'merge' ? x.slice(0, 3) : x))
        log.splice(0, log.length, ...[...new Set(lines)].sort())
        return out
      }, { part, asked, known })
      return [did, rest]
    })
  }
  // A caller with a public address, one without, and one that the page itself calls. Then a caller that never says anything
  for (const part of [undefined, ...of.dcutr, 'options']) {
    const options = part === 'options' ? { timeout: 300, retries: 2, maxInboundStreams: 5, maxOutboundStreams: 6 } : {}
    await run('dcutr', part, () => server({ relay: circuitRelayServer() }), peer => ({ options, others: { identify: {}, ping: {} }, listen: [peer.getMultiaddrs()[0] + '/p2p-circuit'], service: true }), async (peer, prefix) => {
      const seen = []
      const me = peer.getPeers()[0]
      for (const [ip, calls, silent] of part === 'options' ? [['127.0.0.1', false, true]] : [['5.5.5.5', false], ['127.0.0.1', false], ['5.5.5.5', true]]) {
        const addrs = [`/ip4/${ip}/tcp/${20000 + Math.floor(Math.random() * 20000)}/ws`]
        const relayed = peer.getMultiaddrs()[0] + '/p2p-circuit'
        const caller = await js.createLibp2p({
          addresses: { listen: [...addrs, relayed], announce: [...addrs, relayed] }, transports: [js.webSockets(), js.circuitRelayTransport()], connectionEncrypters: [js.noise()], streamMuxers: [js.yamux()],
          connectionManager: { reconnectRetries: 0 }, connectionGater: { denyDialMultiaddr: () => false }, services: { identify: js.identify(), ping: js.ping(), ...!silent && { dcutr: js.dcutr() } }
        })
        try {
          const asked = []
          if (silent) await caller.handle('/libp2p/dcutr', stream => { asked.push(Date.now()); stream.addEventListener('close', evt => asked.push(evt.error ? 'cut' : 'ended')) }, { maxInboundStreams: 9, runOnLimitedConnection: true })
          await page.evaluate(([id, name]) => { names.set(id, name); log.push(name) }, [String(caller.peerId), 'caller ' + seen.length])
          if (calls) await page.evaluate(async addr => { await node.dial(api.multiaddr(addr)) }, `${relayed}/p2p/${caller.peerId}`)
          else await caller.dial(js.multiaddr(`${relayed}/p2p/${me}`))
          await wait(calls || silent ? 1500 : 800)
          const between = Math.round((asked.filter(Number)[1] - asked[0]) / 300)
          const conns = await page.evaluate(id => node.getConnections().filter(c => String(c.remotePeer) === id).map(c => plain([c.remoteAddr, c.direction])), String(caller.peerId))
          // Both dial the one that they call once or twice, which depends on when they hear its address.
          seen.push([calls ? conns.filter((c, i) => !isDeepStrictEqual(c, conns[i - 1])) : conns, asked.filter(Number).length, between || 0, asked.filter(x => x === 'cut').length])
        } finally { await caller.stop() }
        await wait(200)
      }
      return seen
    })
  }
  return out
}

// Where two outcomes part
function parted (a, b, path = '') {
  if (isDeepStrictEqual(a, b)) return []
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return [`${path}: js ${JSON.stringify(a)}  ours ${JSON.stringify(b)}`]
  if (Array.isArray(a) && a.length !== b.length) return a.length + b.length > 40 ? [`${path}: only js ${a.filter(x => !b.includes(x))}  only ours ${b.filter(x => !a.includes(x))}`] : [`${path}:\n    js   ${JSON.stringify(a)}\n    ours ${JSON.stringify(b)}`]
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].flatMap(k => parted(a[k] ?? null, b[k] ?? null, path + '.' + k))
}
let bad = 0
await withPages(async (browser, open) => {
  let a, b
  await withPeer(['--transport', 'webrtc-direct', '--do', 'echo', '--listen', '/ip4/5.5.5.5/udp/0/webrtc-direct'], direct => withPeer(['--transport', 'webtransport', '--do', 'echo', '--listen', '/ip4/127.0.0.1/udp/0/quic-v1/webtransport'], async session => {
    [a, b] = await Promise.all(['/reference.js', '/index.js'].map(async module => scenarios(await open(), module, direct, session, browser === 'webkit' && module === '/reference.js')))
  }))
  for (const name of Object.keys(a)) {
    const same = isDeepStrictEqual(a[name], b[name]) && a[name][0] !== 'ERROR'
    if (!same) bad++
    console.log(browser, name, same ? 'same' : 'DIFFERENT', process.env.SHOW ? '\n  js ' + JSON.stringify(a[name]) + '\n  ours ' + JSON.stringify(b[name]) : '', ...parted(a[name], b[name]).map(line => '\n  ' + line))
  }
})
assert.equal(bad, 0)
