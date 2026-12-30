// What a page can observe of the members in the first half of the inventory. Each scenario runs unchanged on
// js-libp2p and on our module, and answers with one observation for each member that it covers.
const hex = data => [...data].map(b => b.toString(16).padStart(2, '0')).join('')
export function show (x, depth = 0) {
  if (x === undefined) return 'undefined'
  if (x === null || ['boolean', 'number', 'string'].includes(typeof x)) return Number.isNaN(x) ? 'NaN' : x === Infinity ? 'Infinity' : x
  if (typeof x === 'bigint') return x + 'n'
  if (typeof x === 'symbol') return String(x)
  if (typeof x === 'function') return 'function'
  if (x instanceof Error) return { name: x.name, message: x.message }
  if (x instanceof AbortSignal) return x.aborted ? 'aborted signal' : 'signal'
  if (typeof x.subarray === 'function') return 'bytes ' + hex(x.subarray())
  if (typeof x.toMultihash === 'function' && x.toCID) return 'peer or key ' + x
  if (typeof x.getComponents === 'function') return String(x)
  if (typeof x.newStream === 'function') return 'connection'
  if (typeof x.send === 'function') return 'stream ' + x.protocol
  if (depth > 6) return '...'
  if (x instanceof Map || x instanceof Set) return [...x].map(v => show(v, depth + 1))
  if (Array.isArray(x)) return x.map(v => show(v, depth + 1))
  return Object.fromEntries(Object.entries(x).sort(([a], [b]) => a < b ? -1 : 1).map(([k, v]) => [k, show(v, depth + 1)]))
}
// Where a scenario is, for one that hangs
export const at = where => { globalThis.at = where }
export const pause = ms => new Promise(resolve => setTimeout(resolve, ms))
export const until = async (test, ms = 5000) => {
  for (const end = Date.now() + ms; Date.now() < end; await pause(10)) if (await test()) return true
  return false
}
export const outcome = async fn => { try { return show(await fn()) } catch (err) { return show(err) } }
export const refused = async fn => { try { await fn(); return 'no error' } catch (err) { return err.name } }
export const tell = (target, ...types) => {
  const seen = []
  for (const type of types) target.addEventListener(type, evt => seen.push(evt))
  return seen
}
export const next = (target, type) => new Promise(resolve => target.addEventListener(type, resolve, { once: true }))
export const text = data => new TextDecoder().decode(data.subarray())
export const bytes = s => new TextEncoder().encode(s)
export const all = async it => { const out = []; for await (const x of it) out.push(x); return out }
export const seeded = async (api, n) => api.peerIdFromPrivateKey(await api.generateKeyPairFromSeed('Ed25519', new Uint8Array(32).fill(n)))
// A row for each member of a type
export const rows = (type, found) => Object.fromEntries(Object.entries(found).map(([k, v]) => [`${type}.${k}`, v]))
export const each = (types, found) => Object.assign({}, ...types.split(' ').map(type => rows(type, found)))

export const open = { denyDialMultiaddr: () => false }
export const stack = (api, extra = {}) => ({
  transports: [api.webSockets()], connectionEncrypters: [api.noise()], streamMuxers: [api.yamux()], connectionGater: open, ...extra
})
export async function withNode (api, options, fn) {
  let components
  const privateKey = await api.generateKeyPairFromSeed('Ed25519', new Uint8Array(32).fill(options.seed ?? 1))
  const { seed, ...rest } = options
  const node = await api.createLibp2p({ privateKey, ...rest, services: { ...options.services, inspect: c => { components = c; return {} } } })
  try { return await fn(node, components) } finally { await node.stop() }
}

export const scenarios = {
  async errors (api) {
    const out = {}
    for (const [name, Type] of Object.entries(api)) {
      if (!/^[A-Z].*Error$/.test(name) || typeof Type !== 'function') continue
      const [plain, told] = [new Type(), new Type('told', { cause: 1 })]
      out['@libp2p/interface.' + name] = [plain instanceof Error, plain instanceof Type, Type.name, told.constructor === Type]
      Object.assign(out, rows(name, {
        name: [plain.name, Object.hasOwn(plain, 'name')], message: [plain.message, told.message],
        stack: [typeof plain.stack, plain.stack.includes('members.js') || plain.stack.length > 0], cause: [show(plain.cause), show(told.cause), 'cause' in plain]
      }))
    }
    return out
  },

  constants (api) {
    const key = { type: 'Ed25519', raw: new Uint8Array(32) }
    const interfaces = {}
    for (const name of ['connectionSymbol', 'contentRoutingSymbol', 'peerDiscoverySymbol', 'peerIdSymbol', 'peerRoutingSymbol', 'transportSymbol', 'serviceCapabilities', 'serviceDependencies', 'KEEP_ALIVE']) {
      interfaces[name] = [show(api[name]), typeof api[name] === 'symbol' && Symbol.keyFor(api[name]) !== undefined]
    }
    interfaces.setMaxListeners = [show(api.setMaxListeners(5)), show(api.setMaxListeners(5, new EventTarget()))]
    interfaces.FaultTolerance = show(api.FaultTolerance)
    interfaces.isConnection = [null, {}, { [api.connectionSymbol]: true }, { [api.connectionSymbol]: 1 }].map(x => api.isConnection(x))
    interfaces.isTransport = [null, {}, { [api.transportSymbol]: true }].map(x => api.isTransport(x))
    interfaces.isPeerId = [null, {}, { [api.peerIdSymbol]: true }].map(x => api.isPeerId(x))
    interfaces.isStartable = [null, {}, { start () {} }, { start () {}, stop () {} }].map(x => api.isStartable(x))
    interfaces.isPrivateKey = [null, {}, { ...key, publicKey: {}, sign () {} }].map(x => show(api.isPrivateKey(x)))
    interfaces.isPublicKey = [null, {}, { ...key, verify () {} }, { ...key, publicKey: {}, sign () {} }].map(x => show(api.isPublicKey(x)))
    const codes = Object.fromEntries(Object.entries(api).filter(([name]) => name.startsWith('CODE_') || name === 'V'))
    return { ...rows('@libp2p/interface', interfaces), ...rows('@multiformats/multiaddr', codes) }
  },

  async startable (api) {
    const order = []
    const part = (n, extra) => ({ start: async () => { await pause(5); order.push('start ' + n) }, stop: () => order.push('stop ' + n), ...extra })
    const full = part(1, Object.fromEntries(['beforeStart', 'afterStart', 'beforeStop', 'afterStop'].map(k => [k, async () => { order.push(k) }])))
    await api.start(full, part(2), {}, null)
    await api.stop(full, part(2), {}, null)
    const row = [...order]
    // The same object as a service of a node
    order.length = 0
    const node = await api.createLibp2p({ start: false, services: { full: () => full, partial: () => ({ start () { order.push('never') } }) } })
    const before = order.length
    await node.start()
    await node.stop()
    const status = [before, ...order]
    return {
      '@libp2p/interface.start': row, '@libp2p/interface.stop': row,
      ...rows('Startable', Object.fromEntries(['start', 'stop', 'beforeStart', 'afterStart', 'beforeStop', 'afterStop'].map(k => [k, status])))
    }
  },

  events (api) {
    const out = {}
    const dom = ['AT_TARGET', 'BUBBLING_PHASE', 'CAPTURING_PHASE', 'NONE', 'bubbles', 'cancelBubble', 'cancelable', 'composed', 'currentTarget', 'defaultPrevented', 'eventPhase', 'isTrusted', 'returnValue', 'srcElement', 'target', 'type']
    const made = {
      StreamMessageEvent: new api.StreamMessageEvent(Uint8Array.of(1), { cancelable: true, bubbles: true }),
      StreamCloseEvent: new api.StreamCloseEvent(true, Error('x'), { cancelable: true }),
      StreamAbortEvent: new api.StreamAbortEvent(Error('x')),
      StreamResetEvent: new api.StreamResetEvent(Error('x'))
    }
    for (const [name, evt] of Object.entries(made)) {
      const found = Object.fromEntries(dom.map(k => [k, show(evt[k])]))
      for (const k of ['data', 'local', 'error']) if (k in evt) found[k] = show(evt[k])
      const target = new EventTarget()
      const seen = []
      target.addEventListener(evt.type, e => { seen.push(e.eventPhase, e.composedPath().length, e.target === target); e.stopPropagation(); e.preventDefault(); seen.push(e.defaultPrevented, e.cancelBubble) })
      target.addEventListener(evt.type, e => { seen.push('second'); e.stopImmediatePropagation() })
      target.addEventListener(evt.type, () => seen.push('never'))
      const kept = target.dispatchEvent(evt)
      for (const k of ['composedPath', 'stopPropagation', 'stopImmediatePropagation', 'preventDefault']) found[k] = [...seen, kept]
      found.timeStamp = typeof evt.timeStamp
      evt.initEvent('other', true, true)
      found.initEvent = [evt.type, evt.bubbles, evt.cancelable]
      Object.assign(out, rows(name, found), { ['@libp2p/interface.' + name]: [evt instanceof Event, evt instanceof api.StreamCloseEvent] })
    }
    return out
  },

  emitter (api) {
    const e = new api.TypedEventEmitter()
    const seen = []
    const fn = evt => seen.push(['fn', evt.type, evt.detail, evt.target === e])
    const object = { handleEvent (evt) { seen.push(['object', this === object, evt.detail]) } }
    const counts = [e.listenerCount('a')]
    e.addEventListener('a', fn)
    e.addEventListener('a', object)
    e.addEventListener('a', evt => seen.push(['once', evt.detail]), { once: true })
    const stop = new AbortController()
    e.addEventListener('a', evt => seen.push(['signal', evt.detail]), { signal: stop.signal })
    counts.push(e.listenerCount('a'))
    const sent = [e.dispatchEvent(new CustomEvent('a', { detail: 1 })), e.safeDispatchEvent('a', { detail: 2 }), e.safeDispatchEvent('none')]
    counts.push(e.listenerCount('a'), e.listenerCount('b'))
    e.removeEventListener('a', fn)
    e.removeEventListener('a', object)
    e.removeEventListener('a')
    e.safeDispatchEvent('a', { detail: 3 })
    counts.push(e.listenerCount('a'))
    const found = { addEventListener: seen, removeEventListener: seen, dispatchEvent: sent, safeDispatchEvent: sent, listenerCount: counts }
    return {
      '@libp2p/interface.TypedEventEmitter': [e instanceof EventTarget, typeof api.TypedEventEmitter], 'EventObject.handleEvent': seen, ...each('TypedEventEmitter TypedEventTarget', found)
    }
  },

  async multiaddrs (api) {
    const { multiaddr } = api
    const texts = ['/', '/ip4/1.2.3.4/tcp/80', '/ip4/1.2.3.4/tcp/443/tls/sni/a.example/ws/p2p/12D3KooWGC6TvWhfapngX6wvJHMYvKpDMXPb3ZnCZ6dMoaMtimQ5', '/ip6/::1/udp/4001/quic-v1/webtransport',
      '/dns4/a.example/tcp/443/wss', '/dnsaddr/a.example', '/ip6zone/en0/ip6/fe80::1/tcp/1', '/unix/%2Fa%2Fb', '/memory/123', '/ip4/10.0.0.0/ipcidr/8', '/ip4/1.2.3.4/udp/1/webrtc-direct',
      '/dns4/r.example/tcp/443/wss/p2p/12D3KooWGC6TvWhfapngX6wvJHMYvKpDMXPb3ZnCZ6dMoaMtimQ5/p2p-circuit/webrtc', '/ip4/1.2.3.4//tcp/80/']
    const wrong = ['', 'ip4/1.2.3.4', '/ip4', '/ip4/300.1.1.1', '/nope/1', '/ip4/1.2.3.4/tcp', '/tcp/99999', 5, {}]
    const made = texts.map(t => multiaddr(t))
    const a = made[2]
    const parts = made.map(m => m.getComponents())
    const component = name => parts.flat().map(c => name === 'bytes' ? [c.name, 'optional'] : show(c[name]))
    const jsonish = made.map(m => JSON.stringify(m))
    const found = {
      bytes: made.map(m => show(m.bytes)), toString: made.map(String), toJSON: jsonish, getComponents: parts.map(p => p.map(({ code, name, value }) => [code, name, show(value)])),
      equals: [a.equals(multiaddr(String(a))), a.equals(made[1]), multiaddr(a.bytes).equals(a)],
      encapsulate: [String(made[1].encapsulate('/ws')), String(made[1].encapsulate(multiaddr('/tls/ws')))],
      decapsulate: [String(a.decapsulate('/tls')), String(a.decapsulate('/ws')), await outcome(() => a.decapsulate('/udp/1'))],
      decapsulateCode: [String(a.decapsulateCode(421)), String(a.decapsulateCode(273))]
    }
    return {
      ...rows('Multiaddr', found), ...rows('Component', Object.fromEntries(['code', 'name', 'value', 'bytes'].map(k => [k, component(k)]))),
      '@multiformats/multiaddr.multiaddr': [await Promise.all(wrong.map(w => refused(() => multiaddr(w)))), String(multiaddr()), String(multiaddr(null)), String(multiaddr([{ name: 'ip4', code: 4, value: '1.1.1.1' }]))],
      '@multiformats/multiaddr.isMultiaddr': [null, 'x', {}, a].map(x => api.isMultiaddr(x))
    }
  },

  async registry (api) {
    const { registry, multiaddr } = api
    const codec = {
      code: 987654, name: 'pageproto', aliases: ['pagealias'], size: api.V, bytesToValue: b => text(b).toUpperCase(), valueToBytes: v => bytes(v.toLowerCase()),
      stringToValue: s => decodeURIComponent(s), valueToString: v => encodeURIComponent(v), validate: v => { if (v === 'BAD') throw Error('refused by the page') }
    }
    const before = await outcome(() => multiaddr('/pageproto/x'))
    registry.addProtocol(codec)
    const one = multiaddr('/ip4/1.2.3.4/pageproto/A%20B/tcp/5')
    const back = multiaddr(one.bytes)
    const alias = multiaddr('/pagealias/Q')
    const bad = await outcome(() => multiaddr('/pageproto/BAD'))
    registry.addProtocol({ code: 987655, name: 'pageflag' })
    const flag = multiaddr('/pageflag/tcp/1')
    const used = [show(one.bytes), String(one), show(one.getComponents().map(c => [c.name, c.value])), String(back), String(alias), bad, String(flag), show(flag.bytes)]
    const byCode = show(Object.keys(registry.getProtocol(987654)).sort())
    const same = registry.getProtocol('pageproto') === registry.getProtocol(987654) && registry.getProtocol('pagealias') === registry.getProtocol('pageproto')
    registry.removeProtocol(987654)
    registry.removeProtocol(987655)
    const after = [await outcome(() => multiaddr('/pageproto/x')), await outcome(() => registry.getProtocol('pageproto')), await outcome(() => registry.getProtocol(987654))]
    const ip4 = registry.getProtocol('ip4')
    const tcp = registry.getProtocol(6)
    const known = [ip4.code, ip4.name, ip4.size, tcp.size, registry.getProtocol('ipfs').name, registry.getProtocol('ws').size]
    const codecs = {
      code: used, name: used, aliases: [used[4], known[4]], size: [known, used[7]], bytesToValue: [used[3], show(ip4.bytesToValue?.(Uint8Array.of(1, 2, 3, 4))), show(tcp.bytesToValue?.(Uint8Array.of(1, 2)))],
      valueToBytes: [used[0], show(ip4.valueToBytes?.('1.2.3.4')), show(tcp.valueToBytes?.('258'))], stringToValue: used, valueToString: used, validate: [bad]
    }
    return {
      '@multiformats/multiaddr.registry': [before, used, after], ...rows('Registry', { addProtocol: [before, used], getProtocol: [byCode, same, known], removeProtocol: after }), ...rows('ProtocolCodec', codecs)
    }
  },

  async resolver (api) {
    const asked = []
    const dns = { query: async (name, opts) => { asked.push([name, show(opts?.types), show(opts?.signal)]); return { Answer: [{ type: 16, data: '"dnsaddr=/ip4/1.2.3.4/tcp/1"' }, { type: 16, data: '"dnsaddr=/ip4/1.2.3.5/tcp/1"' }] } } }
    const { dnsaddrResolver: r } = api
    const logs = []
    const log = Object.assign((...a) => logs.push(a.length), { error () {}, trace () {}, newScope: () => log, enabled: true })
    const found = await r.resolve(api.multiaddr('/dnsaddr/a.example'), { dns, log, signal: AbortSignal.timeout(1000) })
    const can = ['/dnsaddr/a.example', '/ip4/1.2.3.4/tcp/1'].map(a => r.canResolve?.(api.multiaddr(a)) ?? 'none')
    const stopped = await refused(() => r.resolve(api.multiaddr('/dnsaddr/a.example'), { dns: { query: async (n, { signal }) => { signal.throwIfAborted(); return { Answer: [] } } }, log, signal: AbortSignal.abort() }))
    return {
      ...rows('MultiaddrResolver', { canResolve: can, resolve: found.map(String) }), 'libp2p.dnsaddrResolver': [can, found.map(String)],
      ...rows('MultiaddrResolveOptions', { dns: asked, signal: stopped, log: found.length })
    }
  },

  async peerStore (api, { record }) {
    const [me, a, b, c] = await Promise.all([1, 2, 3, 4].map(n => seeded(api, n)))
    const { multiaddr } = api
    const saved = new Map()
    const datastore = store(saved)
    const out = {}
    const strip = peer => show({ ...peer, updated: typeof peer.updated, tags: new Map([...peer.tags].map(([k, t]) => [k, Object.keys(t).sort().includes('value') && t.value])) })
    await withNode(api, { datastore }, async node => {
      const { peerStore } = node
      const updates = []
      node.addEventListener('peer:update', ({ detail }) => updates.push([strip(detail.peer), detail.previous && strip(detail.previous)]))
      const discovered = []
      node.addEventListener('peer:discovery', ({ detail }) => discovered.push(show(detail)))
      const data = {
        multiaddrs: [multiaddr('/ip4/1.2.3.4/tcp/1')], addresses: [{ multiaddr: multiaddr('/ip4/1.2.3.5/tcp/2'), isCertified: true }], protocols: ['/b', '/a', '/a'],
        metadata: { name: bytes('n') }, tags: { one: { value: 5 }, two: { value: 100, ttl: 60000 } }, publicKey: a.publicKey
      }
      const first = await peerStore.save(a, data)
      out.save = [strip(first), strip(await peerStore.save(a, { protocols: ['/c'] }))]
      await peerStore.save(a, data)
      out.patch = [strip(await peerStore.patch(a, { protocols: ['/d'], tags: { three: {} } })), strip(await peerStore.patch(a, { metadata: new Map([['k', bytes('v')]]) }))]
      out.merge = [strip(await peerStore.merge(a, { protocols: ['/e'], multiaddrs: [multiaddr('/ip4/1.2.3.4/tcp/1')], tags: { three: undefined, four: { value: 1 } }, metadata: { k: undefined, z: bytes('z') } })), strip(await peerStore.merge(b, { multiaddrs: [multiaddr('/ip4/1.2.3.4/tcp/9')] }))]
      await peerStore.save(c, { tags: { short: { value: 1, ttl: 50 } } })
      const got = await peerStore.get(a)
      out.get = [strip(got), await refused(() => peerStore.get(me.equals(a) ? b : api.peerIdFromString('12D3KooWGC6TvWhfapngX6wvJHMYvKpDMXPb3ZnCZ6dMoaMtimQ5'))), await refused(() => peerStore.get(a, { signal: AbortSignal.abort(Error('no')) }))]
      out.has = [await peerStore.has(a), await peerStore.has(api.peerIdFromString('12D3KooWGC6TvWhfapngX6wvJHMYvKpDMXPb3ZnCZ6dMoaMtimQ5'))]
      out.getInfo = [show(await peerStore.getInfo(a)), await refused(() => peerStore.getInfo(api.peerIdFromString('12D3KooWGC6TvWhfapngX6wvJHMYvKpDMXPb3ZnCZ6dMoaMtimQ5')))]
      const byId = (x, y) => String(x.id) < String(y.id) ? -1 : 1
      out.all = (await peerStore.all({ orders: [byId] })).map(p => String(p.id))
      const seen = []
      await peerStore.forEach(p => { seen.push(String(p.id)) }, { orders: [byId], filters: [p => !p.id.equals(b)] })
      out.forEach = seen
      const wide = await peerStore.merge(a, { tags: { bad: { value: 50 } } })
      const badTags = await Promise.all([{ value: 101 }, { value: -1 }, { value: 1.5 }, { value: 1, ttl: -5 }].map(tag => refused(() => peerStore.merge(a, { tags: { bad: tag } }))))
      await pause(80)
      Object.assign(out, { query: {
        filters: out.forEach, orders: [out.all, (await peerStore.all({ orders: [(x, y) => -byId(x, y)] })).map(p => String(p.id))], signal: await refused(() => peerStore.all({ signal: AbortSignal.abort() })),
        limit: (await peerStore.all({ limit: 1 })).length, offset: (await peerStore.all({ offset: 1 })).length
      } })
      const taken = [await peerStore.consumePeerRecord(record), await peerStore.consumePeerRecord(record), await peerStore.consumePeerRecord(record, { expectedPeer: a }),
        await refused(() => peerStore.consumePeerRecord(Uint8Array.of(1, 2, 3))) !== 'no error', await refused(() => peerStore.consumePeerRecord(record.with(record.length - 5, record.at(-5) ^ 1)))]
      const certified = (await peerStore.all()).find(p => p.peerRecordEnvelope)
      out.consumePeerRecord = [taken, certified && strip(certified)]
      const lapsed = show([...(await peerStore.get(c)).tags.keys()])
      await peerStore.delete(b)
      out.delete = [await peerStore.has(b), await outcome(() => peerStore.delete(b))]
      const { query, ...members } = out
      const patched = { peerRecordEnvelope: strip(await peerStore.patch(b, { peerRecordEnvelope: record })) }
      Object.assign(out, rows('PeerStore', members), rows('PeerQuery', query), rows('Peer', {
        id: show(got.id), addresses: show(got.addresses), protocols: got.protocols, metadata: show(got.metadata), tags: show([...got.tags.keys()]), peerRecordEnvelope: [show(got.peerRecordEnvelope), show(certified?.peerRecordEnvelope)]
      }), rows('Address', { multiaddr: first.addresses.map(x => String(x.multiaddr)), isCertified: first.addresses.map(x => x.isCertified) }),
      rows('Tag', { value: show([...wide.tags].map(([k, t]) => [k, t.value])) }), rows('TagOptions', { value: badTags, ttl: [badTags, lapsed] }),
      rows('PeerData', { multiaddrs: out.save, addresses: out.save, protocols: out.patch, metadata: out.patch, tags: out.merge, publicKey: await outcome(async () => (await peerStore.patch(b, { publicKey: b.publicKey })).id.publicKey), ...patched }),
      rows('PeerUpdate', { peer: updates.map(u => u[0]), previous: updates.map(u => u[1]) }), rows('PeerInfo', { id: discovered.map(d => d.id), multiaddrs: discovered.map(d => d.multiaddrs) }),
      rows('ConsumePeerRecordOptions', { expectedPeer: taken, signal: await refused(() => peerStore.consumePeerRecord(record, { signal: AbortSignal.abort() })) }),
      { 'Libp2pEvents.peer:update': updates, 'Libp2pEvents.peer:discovery': discovered, 'Libp2p.peerStore': 'see PeerStore' })
      for (const k of Object.keys(members)) delete out[k]
      delete out.query
    })
    // Another node on the same store finds what the first has kept.
    const kept = await withNode(api, { datastore: store(saved) }, async node => [strip(await node.peerStore.get(a)), [...saved.keys()].filter(k => k.startsWith('/peers/')).length])
    const filtered = await withNode(api, { peerStore: { addressFilter: (id, ma) => !String(ma).includes('10.') } }, async node => strip(await node.peerStore.save(a, { multiaddrs: [multiaddr('/ip4/10.0.0.1/tcp/1'), multiaddr('/ip4/1.1.1.1/tcp/1')] })))
    return { ...out, ...each('Libp2pInit Libp2pOptions', { datastore: kept, peerStore: filtered }) }
  },

  async streamOptions (api, { addr }) {
    return withNode(api, stack(api, { streamMuxers: [api.yamux({ streamOptions: { maxReadBufferLength: 4, maxWriteBufferLength: 100000, inactivityTimeout: 700 } })] }), async node => {
      const c = await node.dial(api.multiaddr(addr))
      const [reads, writes, idle] = await Promise.all(['/t/drip', '/t/hold', '/t/hold'].map(p => c.newStream(p)))
      const ends = Promise.all([reads, writes].map(s => next(s, 'close')))
      reads.send(bytes('go'))
      await outcome(() => { for (let i = 0; i < 100; i++) writes.send(new Uint8Array(65536)) })
      const [a, b] = await ends
      await pause(1000)
      return rows('StreamOptions', { maxReadBufferLength: [reads.maxReadBufferLength, a.error?.name], maxWriteBufferLength: [writes.maxWriteBufferLength, b.error?.name], inactivityTimeout: [idle.inactivityTimeout, idle.status] })
    })
  },

  async stream (api, { addr }) {
    return withNode(api, stack(api), async node => {
      const target = api.multiaddr(addr)
      const progress = []
      const c = await node.dial(target, { onProgress: evt => progress.push([evt.type, show(evt.detail)]) })
      const steps = []
      const s = await c.newStream(['/t/none', '/t/echo'], { onProgress: evt => steps.push([evt.type, show(evt.detail)]) })
      const seen = tell(s, 'message', 'end', 'remoteCloseWrite', 'close', 'idle')
      const start = {
        id: typeof s.id, protocol: s.protocol, direction: s.direction, status: s.status, readStatus: s.readStatus, writeStatus: s.writeStatus, remoteReadStatus: s.remoteReadStatus, remoteWriteStatus: s.remoteWriteStatus,
        timeline: [typeof s.timeline.open, show(s.timeline.close)], readBufferLength: s.readBufferLength, writeBufferLength: s.writeBufferLength, writableNeedsDrain: s.writableNeedsDrain, readableEnded: s.readableEnded,
        maxReadBufferLength: s.maxReadBufferLength, maxWriteBufferLength: show(s.maxWriteBufferLength), inactivityTimeout: s.inactivityTimeout, log: ['error', 'trace', 'newScope', 'enabled'].map(k => typeof s.log[k])
      }
      const sent = s.send(bytes('hello'))
      await next(s, 'message')
      s.pause()
      const paused = [s.readStatus]
      s.send(bytes('later'))
      paused.push(await until(() => s.readBufferLength === 5), seen.filter(e => e.type === 'message').length)
      s.pause()
      s.resume()
      s.resume()
      paused.push(s.readStatus, s.readBufferLength, seen.filter(e => e.type === 'message').map(e => text(e.data)))
      s.push(bytes('own'))
      s.unshift(bytes('mine '))
      await pause(20)
      const pushed = seen.filter(e => e.type === 'message').slice(2).map(e => text(e.data)).join('')
      const ready = await outcome(() => s.onDrain())
      const closing = s.close()
      const state = [s.writeStatus]
      const late = await outcome(() => s.send(bytes('x')))
      await closing
      await until(() => s.status === 'closed')
      state.push(s.writeStatus, s.readStatus, s.status, s.remoteReadStatus, s.remoteWriteStatus)
      const end = {
        order: seen.filter(e => ['remoteCloseWrite', 'end', 'close'].includes(e.type)).map(e => e.type), closed: show([seen.at(-1).local, seen.at(-1).error]), ended: s.readableEnded, time: s.timeline.close >= s.timeline.open,
        again: [await outcome(() => s.close()), await outcome(() => s.abort(Error('late'))), s.status], errors: [await outcome(() => s.send(bytes('x'))), await outcome(() => s.pause()), await outcome(() => s.resume()), await outcome(() => s.push(bytes('x'))), await outcome(() => s.unshift(bytes('x'))), await outcome(() => s.onDrain())]
      }
      // Reading to the end, with what was there before anybody listened
      at('drip')
      const drip = await c.newStream('/t/drip')
      drip.send(bytes('go'))
      await pause(100)
      const read = (await all(drip)).map(text).join('')
      const over = await all(drip)
      at('reset')
      const reset = await c.newStream('/t/reset')
      reset.send(bytes('go'))
      const before = performance.now()
      const wasReset = show(await next(reset, 'close'))
      const soon = performance.now() - before < 1000
      const resetRow = [wasReset, reset.status, soon, await outcome(() => all(reset)), await outcome(() => reset.send(bytes('x')))]
      at('aborted')
      const aborted = await c.newStream('/t/echo')
      const abortion = next(aborted, 'close')
      aborted.send(bytes('x'))
      aborted.abort(Error('enough'))
      const abortRow = [aborted.status, aborted.readStatus, aborted.writeStatus, show((({ local, error, type }) => ({ local, error, type }))(await abortion)), await outcome(() => all(aborted)), await outcome(() => aborted.send(bytes('x')))]
      at('half')
      const half = await c.newStream('/t/echo')
      const halfSeen = tell(half, 'message', 'end')
      await half.closeRead()
      half.send(bytes('unheard'))
      await pause(50)
      const halfRow = [half.readStatus, half.writeStatus, half.status, halfSeen.map(e => e.type), await outcome(() => half.pause())]
      half.abort(Error('done'))
      at('silent')
      // The other side ends without a word, then we ask for more, then we end too
      const silent = await c.newStream('/t/silent')
      const silentSeen = tell(silent, 'message', 'end', 'remoteCloseWrite', 'close')
      const look = () => [silent.status, silent.readStatus, silent.writeStatus, silent.remoteWriteStatus, silent.readableEnded, silentSeen.map(e => e.type)]
      silent.send(bytes('go'))
      await until(() => silent.remoteWriteStatus === 'closed')
      await pause(20)
      const silentRow = [look()]
      silent.pause()
      silent.resume()
      silentRow.push(look())
      await silent.close()
      await until(() => silent.status === 'closed')
      silentRow.push(look())
      at('big')
      const big = await c.newStream('/t/hold')
      const full = tell(big, 'drain', 'idle')
      let stuck
      for (let i = 0; i < 200 && stuck !== 'TimeoutError'; i++) {
        while (big.send(new Uint8Array(65536)));
        stuck = await refused(() => big.onDrain({ signal: AbortSignal.timeout(50) }))
      }
      const waiting = [big.writableNeedsDrain, stuck]
      at('limited')
      const limited = await c.newStream('/t/hold')
      limited.maxWriteBufferLength = 100000
      const limitedEnd = next(limited, 'close')
      await outcome(() => { for (let i = 0; i < 100; i++) limited.send(new Uint8Array(65536)) })
      const tooMuch = [show((await limitedEnd).error?.name), limited.status]
      at('drains')
      const big2 = await c.newStream('/t/late')
      const drains = tell(big2, 'drain')
      while (big2.send(new Uint8Array(65536)));
      const kept = big2.writeBufferLength >= 0
      await big2.onDrain()
      const drained = [kept, big2.writableNeedsDrain, drains.length]
      at('overflow')
      const small = await c.newStream('/t/drip')
      small.maxReadBufferLength = 4
      small.send(bytes('go'))
      const overflow = show((await next(small, 'close')).error?.name)
      const members = {
        ...start, send: [sent, late, end.errors[0]], pause: [paused, end.errors[1]], resume: [paused, end.errors[2]], push: [pushed, end.errors[3]], unshift: [pushed, end.errors[4]], onDrain: [ready, waiting, drained, end.errors[5]],
        close: [state, end.again[0]], abort: [abortRow, end.again.slice(1)], '[asyncIterator]': [read, over.length, resetRow, abortRow[4]], timeline: [start.timeline, end.time], readableEnded: [start.readableEnded, end.ended, silentRow],
        status: [start.status, state, resetRow[1], soon], readStatus: [start.readStatus, state[2], silentRow], writeStatus: [start.writeStatus, state], remoteReadStatus: [start.remoteReadStatus, state[4]], remoteWriteStatus: [start.remoteWriteStatus, state[5]],
        readBufferLength: [start.readBufferLength, paused], writeBufferLength: [start.writeBufferLength, drained[0]], writableNeedsDrain: [start.writableNeedsDrain, waiting, drained], maxReadBufferLength: [start.maxReadBufferLength, overflow], maxWriteBufferLength: [start.maxWriteBufferLength, tooMuch],
        addEventListener: end.order, removeEventListener: [typeof s.removeEventListener, removed(s)], dispatchEvent: removed(s), safeDispatchEvent: removed(s), listenerCount: [s.listenerCount('message'), s.listenerCount('none')]
      }
      const { readStatus, writeStatus, remoteReadStatus, remoteWriteStatus, id, protocol, ...message } = members
      const happened = { message: [seen.some(e => e.type === 'message'), typeof seen.find(e => e.type === 'message').data.subarray], end: end.order, remoteCloseWrite: end.order, close: [end.closed, resetRow, abortRow], drain: drained, idle: [typeof full, waiting[0]] }
      return {
        ...rows('Stream', { ...members, closeRead: halfRow }), ...rows('MessageStream', message), ...each('MessageStreamEvents StreamEvents', happened), ...rows('MessageStreamTimeline', { open: start.timeline, close: end.time }),
        ...rows('NewStreamOptions', { onProgress: steps }), ...each('NewStreamProgressEvents', { type: steps.map(x => x[0]), detail: steps.map(x => x[1]) }), 'OpenStreamEvent.connection': steps[0]?.[1], 'OpenStreamEvent.protocols': steps[0]?.[1],
        'OpenedStreamEvent.connection': steps.at(-1)?.[1], 'OpenedStreamEvent.stream': steps.at(-1)?.[1],
        'DialOptions.onProgress': progress, ...each('OpenConnectionProgressEvents TransportManagerDialProgressEvents OutboundConnectionUpgradeEvents', { type: progress.map(x => x[0]), detail: progress })
      }
    })
  }
}
function removed (target) {
  let calls = 0
  const fn = () => calls++
  target.addEventListener('probe', fn)
  target.safeDispatchEvent('probe')
  target.dispatchEvent(new Event('probe'))
  target.removeEventListener('probe', fn)
  target.safeDispatchEvent('probe')
  return calls
}
// What a page needs to write to keep things: a datastore on a Map
function store (map) {
  const missing = () => Object.assign(Error('Not Found'), { name: 'NotFoundError', code: 'ERR_NOT_FOUND' })
  return {
    async put (key, value) { map.set(String(key), value); return key },
    async get (key) { if (!map.has(String(key))) throw missing(); return map.get(String(key)) },
    async has (key) { return map.has(String(key)) },
    async delete (key) { map.delete(String(key)) },
    async * query ({ prefix = '', filters = [], orders = [], offset = 0, limit = Infinity }) {
      let found = [...map].filter(([k]) => k.startsWith(prefix)).map(([k, value]) => ({ key: keyOf(k), value })).filter(row => filters.every(f => f(row)))
      for (const order of orders) found = found.sort(order)
      yield * found.slice(offset, offset + limit)
    },
    async * queryKeys (q) { for await (const { key } of this.query(q)) yield key },
    batch () { throw Error('not used') }
  }
}
const keyOf = path => ({ toString: () => path, baseNamespace: () => path.split('/').at(-1), name: () => path.split('/').at(-1), uint8Array: () => bytes(path), namespaces: () => path.split('/').slice(1), list: () => path.split('/').slice(1) })
