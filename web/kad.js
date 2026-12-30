// The DHT with the interface of js-libp2p. Blood has the table and leads the searches (kad-net.js); what is kept for others and for us is
// in kad-store.js; and this file judges the records, as validators and selectors run in the page.
import { passthroughMapper, removePrivateAddressesMapper, removePublicAddressesMapper } from './interface.js'
import { bounded } from './gates.js'
import { Events } from './stream.js'
import { service, check, positive, unsupported } from './options.js'
import { Network, Table, event, nowhere, traced } from './kad-net.js'
import { Records, Providers, Reprovider, Answers } from './kad-store.js'
import { Record } from './helpers.js'
import { base58 } from './keys.js'
import { both, race } from './util.js'
import { text, equal, error, peerIdFromString, multiaddr, publicKeyFromProtobuf } from './values.js'

const MAX = 2147483647
const HOUR = 3600000
const contentRouting = Symbol.for('@libp2p/content-routing')
const peerRouting = Symbol.for('@libp2p/peer-routing')
const peerDiscovery = Symbol.for('@libp2p/peer-discovery')

async function isOwnKey (key, value) {
  if (!(key instanceof Uint8Array)) throw error('InvalidParametersError', '"key" must be a Uint8Array')
  if (key.length < 5 || text(key.subarray(0, 4)) !== '/pk/') throw error('InvalidParametersError', 'Invalid public key record')
  if (!equal(key.slice(4), publicKeyFromProtobuf(value).toMultihash().bytes)) throw error('InvalidParametersError', 'public key does not match passed in key')
}

const timeouts = ['interval', 'timeoutMultiplier', 'failureMultiplier', 'minTimeout', 'maxTimeout']
const counts = ['kBucketSplitThreshold', 'disjointPaths', 'routingTableUpdateQueueConcurrency', 'routingTableUpdateMaxQueueSize',
  'maxInboundStreams', 'maxOutboundStreams', 'pingOldContactConcurrency', 'pingOldContactMaxQueueSize', 'pingNewContactConcurrency', 'pingNewContactMaxQueueSize']
const times = ['querySelfInterval', 'initialQuerySelfInterval', 'onPeerConnectTimeout', 'incomingMessageTimeout']
const limits = ['networkDialTimeout', 'pingOldContactTimeout', 'pingNewContactTimeout']
const prefixes = ['logPrefix', 'datastorePrefix', 'metricsPrefix']

export const kadDHT = /* #__PURE__ */ service('kadDHT', ['protocol', 'clientMode', 'allowPrivateAddresses', 'kBucketSize', 'alpha', 'prefixLength',
  'allowQueryWithZeroPeers', 'providers', 'reprovide', 'peerInfoMapper', 'validators', 'selectors', ...counts, ...times, ...limits, ...prefixes], options => {
  const path = key => 'kadDHT.' + key
  const s = {
    protocol: '/ipfs/kad/1.0.0', kBucketSize: 20, alpha: 10, prefixLength: 8, maxInboundStreams: 32, maxOutboundStreams: 64, querySelfInterval: 300000,
    initialQuerySelfInterval: 1000, incomingMessageTimeout: 10000, onPeerConnectTimeout: 10000, logPrefix: 'libp2p:kad-dht', metricsPrefix: 'libp2p_kad_dht', datastorePrefix: '/dht',
    ...Object.fromEntries(Object.entries(options).filter(([, v]) => v != null))
  }
  s.disjointPaths ??= s.alpha
  positive(path('kBucketSize'), s.kBucketSize, 256)
  positive(path('alpha'), s.alpha, 64)
  if (s.prefixLength !== 0) positive(path('prefixLength'), s.prefixLength, 255)
  for (const key of counts) if (s[key] !== 0) positive(path(key), s[key])
  for (const key of times) positive(path(key), s[key], MAX)
  for (const key of prefixes) if (s[key] !== undefined && typeof s[key] !== 'string') unsupported(path(key))
  for (const key of limits) for (const field of ['interval', 'minTimeout', 'maxTimeout']) positive(path(key + '.' + field), check(path(key), s[key], timeouts)[field], MAX)
  const again = check(path('reprovide'), s.reprovide, ['interval', 'threshold', 'validity', 'concurrency', 'maxQueueSize', 'timeout'])
  for (const [key, value] of Object.entries(again)) if (key !== 'timeout') positive(path('reprovide.' + key), value)
  const { validity = 48 * HOUR } = again
  const kept = check(path('providers'), s.providers, ['cacheSize', 'cleanupInterval', 'provideValidity'])
  for (const [key, value] of Object.entries(kept)) positive(path('providers.' + key), value)
  s.validity = kept.provideValidity ? kept.provideValidity * 1000 : validity
  s.sweep = kept.cleanupInterval && kept.cleanupInterval * 1000
  if (s.peerInfoMapper !== undefined && typeof s.peerInfoMapper !== 'function') unsupported(path('peerInfoMapper'))
  if (s.peerInfoMapper && s.allowPrivateAddresses !== undefined) unsupported('kadDHT.allowPrivateAddresses with peerInfoMapper')
  s.anyAddress = s.allowPrivateAddresses || (s.peerInfoMapper ?? removePrivateAddressesMapper) !== removePrivateAddressesMapper
  s.peerInfoMapper ??= s.allowPrivateAddresses ? passthroughMapper : removePrivateAddressesMapper
  function callbacks (key, own) {
    const map = s[key] ?? {}
    if (typeof map !== 'object' || Array.isArray(map)) unsupported(path(key))
    for (const [ns, fn] of Object.entries(map)) if (!ns || ns.includes('/') || typeof fn !== 'function') unsupported(path(key + '.' + ns))
    return Object.assign(Object.create(null), own, map)
  }
  s.validators = callbacks('validators', { pk: isOwnKey })
  s.selectors = callbacks('selectors', { pk: () => 0 })
  return node => {
    node.parts?.add('kad-dht')
    return dht(node, s)
  }
})

// Callbacks get copies, so that they can't change what goes out or is kept.
function judge (s) {
  const locks = new Map()
  function callback (map, key) {
    const [, ns, rest] = text(key).split('/')
    if (rest === undefined) throw error('InvalidParametersError', 'Record key is missing a namespace')
    return [map[ns], ns]
  }
  async function verify (key, value, opts) {
    const [fn, ns] = callback(s.validators, key)
    if (!fn) throw error('InvalidParametersError', 'No validator available for key type "' + ns + '"')
    await bounded(() => fn(key.slice(), value.slice(), opts), opts?.signal, 10000)
  }
  async function select (key, values, opts) {
    const [fn, ns] = callback(s.selectors, key)
    if (!fn) throw error('MissingSelectorError', 'No selector function configured for key type "' + ns + '"')
    if (values.length === 1) return 0
    const index = await bounded(() => fn(key.slice(), values.map(v => v.slice())), opts?.signal, 10000)
    if (!Number.isInteger(index) || !values[index]) throw error('InvalidParametersError', 'Invalid DHT selector index')
    return index
  }
  return {
    verify,
    select,
    // Whether the record `held` here is good and preferred over `value`
    async stale (key, value, held, opts) {
      if (!held || equal(held, value) || !callback(s.selectors, key)[0]) return false
      try { await verify(key, held, opts) } catch {
        opts?.signal?.throwIfAborted()
        return false
      }
      return await select(key, [value, held], opts) !== 0
    },
    // One change of a record at a time
    async locked (key, run) {
      const name = String(key)
      const before = locks.get(name)
      const turn = (async () => { await before?.catch(() => {}); return run() })()
      locks.set(name, turn)
      try { return await turn } finally { if (locks.get(name) === turn) locks.delete(name) }
    }
  }
}

const contact = ([id, ...addrs]) => ({ id: peerIdFromString(id), multiaddrs: addrs.map(a => multiaddr(a)) })
const isPublic = ({ multiaddr: addr }) => removePublicAddressesMapper({ multiaddrs: [addr] }).multiaddrs.length === 0 && !String(addr).includes('/p2p-circuit')

const base58key = key => { try { return base58(key) } catch { return '' } }

function dht (node, s) {
  const { verify, select, stale, locked } = judge(s)
  const log = node.logger.forComponent(s.logPrefix)
  const told = name => node.logger.forComponent(s.logPrefix + ':' + name)
  const logs = { self: told('query-self'), table: told('routing-table:refresh'), topology: told('topology-listener'), content: told('content-routing'), values: told('content-fetching'), peers: told('peer-routing') }
  const network = new Network(node, s, peer => self.emit('peer', peer))
  const table = new Table(node, s, network)
  const records = new Records(node, s)
  const kept = new Providers(node, s)
  const answers = new Answers(node, s, { table, records, providers: kept, idOf: peerIdFromString, accept })
  const again = new Reprovider(node, s, kept, async (key, opts) => { for await (const _ of announce(key, opts)); })
  let mode = s.clientMode === false ? 'server' : 'client'
  let started = false
  let loaded, topology, timer, stopped

  // Counts and times an operation like js-libp2p's metrics do.
  const group = (kind, name) => node.metrics?.[kind](s.metricsPrefix + '_' + name, { label: 'operation' })
  const metrics = {
    queries: group('registerMetricGroup', 'operations_total'),
    errors: group('registerCounterGroup', 'operation_errors_total'),
    queryTime: group('registerMetricGroup', 'operation_time_seconds'),
    errorTime: group('registerMetricGroup', 'operation_error_time_seconds')
  }
  const timed = (type, fn) => async function * (...args) {
    const stop = metrics.queryTime?.timer(type)
    const fail = metrics.errorTime?.timer(type)
    let failed = false
    metrics.queries?.increment({ [type]: true })
    try { yield * fn(...args) } catch (err) {
      failed = true
      fail?.()
      metrics.errors?.increment({ [type]: true })
      throw err
    } finally {
      metrics.queries?.decrement({ [type]: true })
      if (!failed) stop?.()
    }
  }

  // Like js-libp2p, a search waits until there is somebody to ask.
  async function somebody (signal) {
    if (!started) throw error('NotStartedError')
    if (table.size || s.allowQueryWithZeroPeers) return
    await new Promise((resolve, reject) => {
      const done = () => {
        if (!table.size && !signal.aborted) return
        table.removeEventListener('change', done)
        signal.removeEventListener('abort', done)
        signal.aborted ? reject(signal.reason) : resolve()
      }
      table.addEventListener('change', done)
      signal.addEventListener('abort', done)
      done()
    })
  }

  // Runs one of Blood's searches, which asks peers with `msg`, and gives its events as js-libp2p names them. The end of the generator
  // returns the result. There is one search path.
  async function * run (kind, key, want, msg, opts) {
    const signal = both(stopped.signal, opts?.signal ?? AbortSignal.timeout(180000))
    await somebody(signal)
    const log = told('query:' + base58key(key))
    log('query:start')
    const asked = new Map()
    const queue = []
    const all = new AbortController()
    let wake, result, failure, id
    let done = false
    let any = false
    const path = () => ({ index: 0, queued: 0, running: asked.size, total: asked.size })
    const push = e => { queue.push(e); wake?.() }
    const abort = () => { failure ??= error('AbortError'); wake?.() }
    async function ask (peer, addrs) {
      const own = new AbortController()
      const name = String(peer)
      any = true
      asked.set(name, own)
      let raw
      const options = { ...opts, signal: both(all.signal, own.signal), path: path(), addrs, heard: data => { raw = data } }
      for await (const e of network.sendRequest(peer, msg, options)) {
        if (done || own.signal.aborted) return
        if (e.name === 'PEER_RESPONSE' || e.name === 'QUERY_ERROR') {
          push(e)
          asked.delete(name)
          raw ? table.answered(id, peer, raw) : table.failed(id, peer)
        } else push(e)
      }
    }
    signal.addEventListener('abort', abort)
    const waiting = []
    try {
      id = table.search(kind, key, want, {
        ask: (...args) => { id === undefined ? waiting.push(args) : ask(...args) },
        drop: name => { asked.get(name)?.abort(error('AbortError')); asked.delete(name) },
        end (found, err) {
          if (done) return
          result = found
          failure ??= err
          asked.clear()
          const last = path()
          // js-libp2p has no path when there is nobody to ask.
          if (any) push(() => event('PATH_ENDED', { path: last }, opts))
          done = true
          wake?.()
        }
      })
      if (id < 0) throw error('InvalidParametersError')
      if (!done) for (const args of waiting) ask(...args)
      while (!done || queue.length) {
        if (failure) throw failure
        if (queue.length > 8192) throw error('QueryError', 'Query event consumer too slow')
        if (queue.length) {
          const e = queue.shift()
          yield typeof e === 'function' ? e() : e
        }
        else await new Promise(resolve => { wake = resolve })
      }
      if (failure) throw failure
      return result
    } finally {
      signal.removeEventListener('abort', abort)
      if (!done) table.cancel(id)
      done = true
      all.abort(error('AbortError'))
      log('query finished')
    }
  }
  // Runs several generators side by side and gives what each yields as it comes.
  async function * together (list) {
    const pending = new Map()
    const next = it => pending.set(it, it.next().then(r => ({ it, ...r })))
    for (const it of list) next(it)
    while (pending.size) {
      const { it, value, done } = await Promise.race(pending.values())
      if (done) pending.delete(it)
      else {
        next(it)
        yield value
      }
    }
  }

  const getClosestPeers = traced(node, 'getClosestPeers', async function * (key, opts) {
    logs.peers('getClosestPeers to %b', key)
    for (const row of yield * run('closest', key, 0, { type: 'FIND_NODE', key }, opts)) {
      yield event('FINAL_PEER', { peer: contact(row), path: { ...nowhere, index: 0 }, from: node.peerId }, opts)
    }
  }, { optionsIndex: 1 })

  const findPeer = traced(node, 'findPeer', async function * (id, opts) {
    logs.peers('findPeer %p', id)
    if (opts?.useCache !== false) {
      const known = await node.peerStore.get(id, opts).catch(err => { if (err.name !== 'NotFoundError') throw err })
      if (known) {
        yield event('FINAL_PEER', { peer: { id: known.id, multiaddrs: known.addresses.map(a => a.multiaddr) }, path: nowhere, from: node.peerId }, opts)
        return
      }
    }
    let found = false
    if (opts?.useNetwork !== false) {
      const key = id.toMultihash().bytes
      for await (const e of run('closest', key, 0, { type: 'FIND_NODE', key }, opts)) {
        yield e
        const peer = e.name === 'PEER_RESPONSE' && e.closer.find(p => p.id.equals(id))
        if (!peer) continue
        found = true
        yield event('FINAL_PEER', { peer, path: e.path, from: e.from }, opts)
      }
    }
    if (!found) throw error('NotFoundError', 'Not found')
  }, { optionsIndex: 1 })

  const findProviders = traced(node, 'findProviders', async function * (cid, opts) {
    const key = cid.multihash.bytes
    logs.content('findProviders %c', cid)
    await loaded
    const seen = new Set()
    const local = []
    for (const name of kept.of(key).slice(0, s.kBucketSize)) {
      seen.add(name)
      const id = peerIdFromString(name)
      const known = await node.peerStore.get(id, opts).catch(err => { if (err.name !== 'NotFoundError') throw err })
      if (known) local.push({ id, multiaddrs: known.addresses.map(a => a.multiaddr) })
    }
    if (seen.size) {
      const from = node.peerId
      yield event('PEER_RESPONSE', { from, closer: [], providers: local, messageName: 'GET_PROVIDERS', messageType: 'GET_PROVIDERS', path: nowhere }, opts)
      yield event('PROVIDER', { from, providers: local, path: nowhere }, opts)
    }
    let found = local.length
    if (found >= s.kBucketSize) return
    for await (const e of run('providers', key, 0, { type: 'GET_PROVIDERS', key }, opts)) {
      yield e
      if (e.name !== 'PEER_RESPONSE') continue
      const providers = e.providers.filter(p => !seen.has(String(p.id)) && seen.add(String(p.id)))
      if (!providers.length) continue
      yield event('PROVIDER', { from: e.from, providers, path: e.path }, opts)
      if ((found += providers.length) >= s.kBucketSize) return
    }
  }, {
    optionsIndex: 1,
    getAttributesFromYieldedValue: (e, attrs) => e.name === 'PROVIDER' ? { ...attrs, providers: [...attrs.providers ?? [], ...e.providers.map(p => String(p.id))] } : attrs
  })

  // Tells the nearest peers of a key that we provide it.
  async function * announce (key, opts) {
    await loaded
    await kept.add(key, node.peerId, { signal: opts?.signal })
    const msg = { type: 'ADD_PROVIDER', key, providers: [{ id: node.peerId, multiaddrs: node.addressManager.getAddresses() }] }
    const final = []
    for await (const e of getClosestPeers(key, opts)) {
      yield e
      if (e.name === 'FINAL_PEER') final.push(e)
    }
    let sent = 0
    for await (const e of together(final.map(({ peer, path }) => network.sendMessage(peer.id, msg, { ...opts, path })))) {
      if (e.name === 'PEER_RESPONSE') sent++
      yield e
    }
    logs.content('sent provider records to %d peers', sent)
  }
  const provide = traced(node, 'provide', (cid, opts) => {
    logs.content('provide %s', cid)
    return announce(cid.multihash.bytes, opts)
  }, {
    optionsIndex: 1,
    getAttributesFromYieldedValue: (e, attrs) => e.name === 'PEER_RESPONSE' && e.messageName === 'ADD_PROVIDER' ? { ...attrs, providers: [...attrs.providers ?? [], String(e.from)] } : attrs
  })

  // Keeps a record unless a better one is there.
  const keep = (key, value, opts, store) => locked(key, async () => {
    const held = await records.get(key, opts)
    if (await stale(key, value, held?.value, opts)) throw error('StaleRecordError', 'A preferred record is already stored for this key')
    await store()
  })
  async function accept (key, value, peer, opts) {
    await verify(key, value, opts)
    await keep(key, value, opts, () => records.accept(key, value, peer, opts))
  }

  const put = traced(node, 'put', async function * (key, value, opts) {
    logs.values('put key %b value %b', key, value)
    await verify(key, value, opts)
    await keep(key, value, opts, () => records.put(key, value, opts))
    const msg = { type: 'PUT_VALUE', key, record: new Record(key, value, new Date()).serialize() }
    async function * give ({ peer, path }) {
      for await (const e of network.sendRequest(peer.id, msg, { ...opts, path })) {
        yield e
        if (e.name === 'PEER_RESPONSE' && !equal(value, e.record?.value)) yield event('QUERY_ERROR', { from: peer.id, error: error('QueryError', 'Value not put correctly'), path: e.path }, opts)
      }
    }
    const final = []
    for await (const e of getClosestPeers(key, opts)) e.name === 'FINAL_PEER' ? final.push(e) : yield e
    yield * together(final.map(give))
  }, { optionsIndex: 2 })

  // Gives the best record to those that sent another, and keeps it here if ours was worse.
  async function * correct (key, found, best, opts) {
    const record = new Record(key, best, new Date()).serialize()
    for (const { value, from } of found) {
      if (equal(value, best)) continue
      if (node.peerId.equals(from)) {
        await keep(key, best, opts, () => records.put(key, best, opts)).catch(err => logs.values.error('failed error correcting self - %e', err))
        continue
      }
      let sent = false
      for await (const e of network.sendRequest(from, { type: 'PUT_VALUE', key, record }, { ...opts, path: nowhere })) {
        if (e.name === 'PEER_RESPONSE' && equal(best, e.record?.value)) sent = true
        yield e
      }
      if (!sent) throw error('QueryError', 'Could not send correction')
    }
  }

  const get = traced(node, 'get', async function * (key, opts) {
    logs.values('get %b', key)
    const found = []
    const own = await records.get(key, opts).catch(err => logs.values('error getting local value for %b - %e', key, err))
    if (own && await verify(key, own.value, opts).then(() => true, () => false)) {
      found.push(event('VALUE', { value: own.value, from: node.peerId, path: nowhere }, opts))
    }
    for await (const e of run('value', key, 0, { type: 'GET_VALUE', key }, opts)) {
      if (e.record) {
        const good = equal(e.record.key, key) && await verify(key, e.record.value, opts).then(() => true, () => false)
        opts?.signal?.throwIfAborted()
        if (!good) {
          yield event('QUERY_ERROR', { from: e.from, error: error('QueryError', 'invalid record received, discarded'), path: e.path }, opts)
          continue
        }
        found.push(event('VALUE', { value: e.record.value, from: e.from, path: e.path }, opts))
      }
      yield e
    }
    if (!found.length) return
    const best = found[await select(key, found.map(r => r.value), opts)]
    yield * correct(key, found, best.value, opts)
    yield best
  }, { optionsIndex: 1 })

  // Looks for our own neighbours, and in all parts of the table where we haven't heard of anybody for long.
  async function refresh (opts) {
    const signal = both(stopped.signal, opts?.signal)
    await somebody(signal)
    await race(new Promise((resolve, reject) => { table.search('refresh', new Uint8Array(), 0, { end: (_, err) => err ? reject(err) : resolve() }) }), signal)
  }
  async function lookAround () {
    const begun = Date.now()
    const log = told('query:' + node.peerId)
    log('query:start')
    try {
      for await (const _ of timed('SELF_QUERY', async function * () { await refresh() })());
      const detail = { peers: table.nearest(node.peerId.toMultihash().bytes, 20).length, duration: Date.now() - begun }
      log('query finished')
      logs.self('self-query found %d peers in %dms', detail.peers, detail.duration)
      node.events.dispatchEvent(new CustomEvent('kad-dht:query:self', { detail }))
    } catch (err) { if (started) logs.self.error('self-query error - %e', err) }
    if (started) timer = setTimeout(lookAround, s.querySelfInterval)
  }

  async function follow ({ detail }) {
    try {
      const next = detail.peer.addresses.some(isPublic) ? 'server' : 'client'
      if (next !== mode) await self.setMode(next)
    } catch (err) { log.error('error setting dht server mode - %e', err) }
  }
  if (s.clientMode === undefined) node.events.addEventListener('self:peer:update', follow)

  const content = {
    async provide (cid, opts) { for await (const _ of self.provide(cid, opts)); },
    cancelReprovide: (cid, opts) => self.cancelReprovide(cid, opts),
    async * findProviders (cid, opts) {
      for await (const e of self.findProviders(cid, opts)) if (e.name === 'PROVIDER') yield * e.providers.map(peer => ({ ...peer, routing: 'kad-dht' }))
    },
    async put (key, value, opts) { for await (const _ of self.put(key, value, opts)); },
    async get (key, opts) {
      for await (const e of self.get(key, opts)) if (e.name === 'VALUE') return e.value
      throw error('NotFoundError', 'Could not find value for key')
    }
  }
  const peers = {
    async findPeer (id, opts) {
      for await (const e of self.findPeer(id, opts)) if (e.name === 'FINAL_PEER') return e.peer
      throw error('NotFoundError', 'Peer not found')
    },
    async * getClosestPeers (key, opts) { for await (const e of self.getClosestPeers(key, opts)) if (e.name === 'FINAL_PEER') yield e.peer }
  }
  const { registrar } = node
  const serve = (stream, connection) => answers.serve(stream, connection)

  const self = Object.assign(Object.defineProperty(new Events(), Symbol.toStringTag, { value: '@libp2p/kad-dht' }), {
    [Symbol.for('@libp2p/service-capabilities')]: ['@libp2p/content-routing', '@libp2p/peer-routing', '@libp2p/peer-discovery', '@libp2p/kad-dht'],
    [Symbol.for('@libp2p/service-dependencies')]: ['@libp2p/identify', '@libp2p/ping'],
    [contentRouting]: content,
    [peerRouting]: peers,
    k: s.kBucketSize,
    a: s.alpha,
    d: s.disjointPaths,
    protocol: s.protocol,
    validators: s.validators,
    selectors: s.selectors,
    routingTable: { get size () { return table.size } },
    isStarted: () => started,
    async start () {
      if (started) return
      started = true
      stopped = new AbortController()
      network.running = true
      loaded = Promise.all([records.load(), kept.load()])
      loaded.catch(err => log.error('could not read what was stored - %e', err))
      await self.setMode(mode, { force: true })
      await table.start()
      topology = await registrar.register(s.protocol, {
        onConnect (peer) {
          logs.topology('observed peer %p with protocol %s', peer, s.protocol)
          table.update(peer, s.onPeerConnectTimeout)
        },
        // It has left, or it no longer serves.
        onDisconnect: peer => { node.connectionManager.getConnections(peer).length ? table.forget(peer) : table.gone(peer) }
      })
      again.start()
      timer = setTimeout(lookAround, s.initialQuerySelfInterval)
    },
    async stop () {
      if (!started) return
      started = false
      network.running = false
      clearTimeout(timer)
      again.stop()
      stopped.abort(error('AbortError'))
      registrar.unregister(topology)
      table.stop()
    },
    getClosestPeers: timed('GET_CLOSEST_PEERS', getClosestPeers),
    findPeer: timed('FIND_PEER', findPeer),
    get: timed('GET_VALUE', get),
    findProviders: timed('FIND_PROVIDERS', findProviders),
    put: timed('PUT_VALUE', put),
    provide: timed('PROVIDE', provide),
    async cancelReprovide (cid, opts) {
      opts?.signal?.throwIfAborted()
      await kept.remove(cid.multihash.bytes, node.peerId, opts)
    },
    getMode: () => mode,
    async setMode (next, opts) {
      if (!['server', 'client'].includes(next)) throw error('InvalidParametersError')
      if (next === mode && !opts?.force) return log('already in %s mode', mode)
      await registrar.unhandle(s.protocol, opts)
      log('enabling %s mode while in %s mode', next, mode)
      mode = next
      const { maxInboundStreams, maxOutboundStreams } = s
      if (next === 'server') await registrar.handle(s.protocol, serve, { signal: opts?.signal, maxInboundStreams, maxOutboundStreams })
    },
    async refreshRoutingTable (opts) {
      logs.table('refreshing routing table')
      await refresh(opts)
    }
  })
  self[peerDiscovery] = self
  return self
}
