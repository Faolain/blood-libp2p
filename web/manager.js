import { error, bytes } from './values.js'
import { multiaddr } from './multiaddr.js'
import { netConfig, isNetworkAddress, ipNet, contains, matches, defaultAddressSorter, dialTarget, peerOf } from './net.js'
import { dnsaddrResolver } from './dns.js'
import { Queue, progress, both } from './util.js'

const aborted = () => error('AbortError')
const total = list => [...list].reduce((n, x) => n + x, 0)
export const isDirect = ma => !matches.circuit(ma)

export async function resolveMultiaddr (ma, resolvers, options = {}) {
  const depth = options.depth ?? 0
  if (depth > (options.maxRecursiveDepth ?? 32)) throw error('RecursionLimitError', 'Max recursive depth reached')
  const usable = Object.values(resolvers).filter(r => r.canResolve(ma))
  if (!usable.length) return [ma]
  const out = []
  for (const r of usable) {
    // Whoever runs the name server must not make us ask forever.
    const budget = options.budget ?? { left: 256 }
    for (const found of await r.resolve(ma, options)) {
      if (--budget.left < 0) throw error('RecursionLimitError', 'Too many addresses')
      out.push(...await resolveMultiaddr(found, resolvers, { ...options, budget, depth: depth + 1 }))
    }
  }
  return out
}

// The connection to use instead of a dial, unless one of the addresses leads to a direct one for the first time
export function findExistingConnection (peer, connections, addresses) {
  if (!peer) return
  const open = (connections ?? []).filter(c => c.status === 'open' && !c.limits)
  const best = open.find(c => c.direct) ?? open[0]
  return !best || best.direct || !addresses?.some(isDirect) ? best : undefined
}

export class DialQueue {
  #components
  #init
  #log
  #queue
  #stop = new AbortController()
  constructor (components, init = {}) {
    this.#components = components
    this.#init = {
      maxParallelDials: 100, maxDialQueueLength: 500, maxPeerAddrsToDial: 25, dialTimeout: 10000, addressDialTimeout: 6000, resolvers: { dnsaddr: dnsaddrResolver },
      ...Object.fromEntries(Object.entries(init).filter(([, v]) => v !== undefined))
    }
    this.#log = components.logger.forComponent('libp2p:connection-manager:dial-queue')
    this.#queue = new Queue(this.#init.maxParallelDials, components.metrics, 'libp2p_dial_queue')
  }
  get jobs () { return this.#queue.jobs }
  start () { this.#stop = new AbortController() }
  stop () {
    this.#stop.abort(aborted())
    this.#queue.abort(aborted())
  }
  async dial (target, options = {}) {
    options.signal?.throwIfAborted()
    const { peerId, multiaddrs } = dialTarget(target)
    const existing = options.force === true ? undefined : findExistingConnection(peerId, this.#init.connections?.(peerId), multiaddrs)
    if (existing) {
      progress(options, 'dial-queue:already-connected', existing)
      return existing
    }
    const addrs = multiaddrs.map(String)
    const job = options.force === true ? undefined : this.jobs.find(({ options: o }) => o.joinable && ((peerId && o.peerId && peerId.equals(o.peerId)) || addrs.some(a => o.multiaddrs.has(a))))
    const patience = { signal: options.signal ?? AbortSignal.timeout(this.#init.dialTimeout), onProgress: options.onProgress }
    if (job) {
      for (const a of addrs) job.options.multiaddrs.add(a)
      progress(options, 'dial-queue:already-in-dial-queue')
      return job.join(patience)
    }
    if (this.jobs.length >= this.#init.maxDialQueueLength) throw error('DialError', 'Dial queue is full')
    progress(options, 'dial-queue:add-to-dial-queue')
    return this.#queue.add(opts => {
      progress(opts, 'dial-queue:start-dial')
      return this.#run({ ...opts, signal: both(opts.signal, this.#stop.signal) })
    }, { ...patience, joinable: options.force !== true, peerId, priority: options.priority ?? 50, multiaddrs: new Set(addrs) })
  }
  async #run (options) {
    const { peerId, signal, multiaddrs } = options
    const { transportManager } = this.#components
    const failed = new Set()
    const errors = []
    // Others may name more addresses of the peer meanwhile.
    do {
      const given = [...multiaddrs]
      multiaddrs.clear()
      const rows = (await this.addresses(peerId, given, options)).filter(row => !failed.has(String(row.multiaddr)))
      progress(options, 'dial-queue:calculated-addresses', rows)
      this.#log('dialing %p with %s', peerId, rows.map(row => String(row.multiaddr)))
      for (const { multiaddr: ma } of rows) {
        if (failed.size === this.#init.maxPeerAddrsToDial) throw error('DialError', 'Peer had more than maxPeerAddrsToDial')
        try {
          const conn = await transportManager.dial(ma, { ...options, signal: both(signal, AbortSignal.timeout(this.#init.addressDialTimeout)) })
          this.#log('dial to %a succeeded', ma)
          await this.#note(conn.remotePeer, 'last-dial-success', { multiaddrs: [conn.remoteAddr] })
          return conn
        } catch (err) {
          this.#log.error('dial failed to %a - %e', ma, err)
          failed.add(String(ma))
          if (peerId) await this.#note(peerId, 'last-dial-failure')
          if (signal.aborted) throw error('TimeoutError', err.message)
          errors.push(err)
        }
      }
    } while (multiaddrs.size)
    throw errors.length === 1 ? errors[0] : new AggregateError(errors, 'All multiaddr dials failed')
  }
  async #note (peer, key, data) {
    try { await this.#components.peerStore.merge(peer, { ...data, metadata: { [key]: bytes(String(Date.now())) } }) } catch (err) {
      this.#log.error('could not update %s for %p - %e', key, peer, err)
    }
  }
  async #known (peerId, options) {
    const { peerStore, peerRouting } = this.#components
    try {
      const { addresses } = await peerStore.get(peerId, { signal: options.signal })
      if (addresses.length) return addresses
    } catch (err) { if (err.name !== 'NotFoundError') throw err }
    try {
      const { multiaddrs } = await peerRouting.findPeer(peerId, options)
      return multiaddrs.map(multiaddr => ({ multiaddr, isCertified: false }))
    } catch (err) {
      if (err.name !== 'NoPeerRoutersError') this.#log.error('looking up multiaddrs for %p in the peer routing failed - %e', peerId, err)
      return []
    }
  }
  async addresses (peerId, given, options = {}) {
    const { peerId: self, connectionGater: gater, transportManager, dns } = this.#components
    if (peerId && self.equals(peerId)) throw error('DialError', 'Tried to dial self')
    if (peerId && await gater.denyDialPeer?.(peerId) === true) throw error('DialDeniedError', 'The dial request is blocked by gater.allowDialPeer')
    let rows = given.map(a => ({ multiaddr: multiaddr(a), isCertified: false }))
    if (peerId && !rows.length) rows = await this.#known(peerId, options)
    const resolved = await Promise.all(rows.map(async row => {
      const found = await resolveMultiaddr(row.multiaddr, this.#init.resolvers, { ...options, dns, log: this.#log })
      return found.length === 1 && found[0].equals(row.multiaddr) ? [row] : found.map(multiaddr => ({ multiaddr, isCertified: false }))
    }))
    const usable = new Map()
    for (let { multiaddr: ma, isCertified } of resolved.flat()) {
      if (peerId && ma.getComponents().at(-1)?.name !== 'p2p') ma = ma.encapsulate('/p2p/' + peerId)
      if (!transportManager.dialTransportForMultiaddr(ma) || (peerId && !peerId.equals(peerOf(ma)))) continue
      const known = usable.get(String(ma))
      if (known) known.isCertified ||= isCertified
      else usable.set(String(ma), { multiaddr: ma, isCertified })
    }
    const name = peerId ?? 'unknown peer'
    if (!usable.size) throw error('NoValidAddressesError', `The dial request has no valid addresses for peer: ${name}`)
    const allowed = []
    for (const row of usable.values()) if (!await gater.denyDialMultiaddr?.(row.multiaddr)) allowed.push(row)
    if (!allowed.length) throw error('DialDeniedError', `The connection gater denied all addresses in the dial request for peer: ${name}`)
    return this.#init.addressSorter ? allowed.sort(this.#init.addressSorter) : defaultAddressSorter(allowed)
  }
  calculateMultiaddrs (peerId, given, options) { return this.addresses(peerId, [...given ?? []], options) }
  async isDialable (target, options = {}) {
    try {
      const rows = await this.addresses(undefined, [target].flat(), options)
      return options.runOnLimitedConnection !== false || rows.some(row => isDirect(row.multiaddr))
    } catch { return false }
  }
}

const keepAlive = peer => [...peer.tags.keys()].filter(key => key.startsWith('keep-alive'))
const pause = (ms, signal) => new Promise((resolve, reject) => {
  const timer = setTimeout(resolve, ms)
  signal.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason) }, { once: true })
})

// Peers with a keep-alive tag are dialed again when they go.
export class ReconnectQueue {
  #components
  #init
  #log
  #queue
  #started = false
  constructor (components, { retries = 5, retryInterval = 1000, backoffFactor = 2, maxParallelReconnects = 5 } = {}) {
    this.#components = components
    this.#init = { retries, retryInterval, backoffFactor }
    this.#log = components.logger.forComponent('libp2p:reconnect-queue')
    this.#queue = new Queue(maxParallelReconnects, components.metrics, 'libp2p_reconnect_queue')
    components.events.addEventListener('peer:disconnect', ({ detail }) => {
      this.#lost(detail).catch(err => this.#log.error('failed to maybe reconnect to %p - %e', detail, err))
    })
  }
  start () { this.#started = true }
  async afterStart () {
    const { peerStore, connectionManager } = this.#components
    peerStore.all({ filters: [peer => keepAlive(peer).length > 0] }).then(peers => {
      for (const { id } of peers) connectionManager.openConnection(id).catch(err => this.#log.error('could not open connection to keepalive peer - %e', err))
    }, err => this.#log.error('could not read keepalive peers - %e', err))
  }
  stop () {
    this.#started = false
    this.#queue.abort(aborted())
  }
  async #lost (peerId) {
    const { peerStore, events } = this.#components
    if (!this.#started) return
    const peer = await peerStore.get(peerId).catch(err => { if (err.name !== 'NotFoundError') throw err })
    if (!peer || !keepAlive(peer).length || this.#queue.jobs.some(job => job.options.peerId.equals(peerId))) return
    try { await this.#queue.add(opts => this.#dial(opts), { peerId }) } catch (err) {
      if (!this.#started) return
      await peerStore.merge(peerId, { tags: Object.fromEntries(keepAlive(peer).map(key => [key, undefined])) })
      events.safeDispatchEvent('peer:reconnect-failure', { detail: peerId })
    }
  }
  async #dial ({ peerId, signal }) {
    const { retries, retryInterval, backoffFactor } = this.#init
    for (let attempt = 0; this.#started; attempt++) {
      try { return await this.#components.connectionManager.openConnection(peerId, { signal }) } catch (err) {
        if (attempt >= retries) throw err
        await pause(Math.min(2147483647, retryInterval * backoffFactor ** attempt), signal)
      }
    }
  }
}

// Protocols that are no reason to keep a connection
const idle = ['/ipfs/id/1.0.0', '/ipfs/id/push/1.0.0', '/libp2p/autonat/1.0.0', '/libp2p/dcutr']
export async function safelyCloseConnectionIfUnused (connection, options) {
  const closable = options?.closableProtocols ?? idle
  if (connection?.streams?.some(s => s.protocol != null && !closable.includes(s.protocol))) return
  try { await connection?.close(options) } catch (err) { connection?.abort(err) }
}

// Closes the least useful connections beyond the limit.
export class ConnectionPruner {
  #components
  #log
  #allow
  constructor (components, { allow = [] } = {}) {
    this.#components = components
    this.#log = components.logger.forComponent('libp2p:connection-manager:connection-pruner')
    this.#allow = allow.map(ipNet)
  }
  #opened = () => { this.maybePruneConnections() }
  start () { this.#components.events.addEventListener('connection:open', this.#opened) }
  stop () { this.#components.events.removeEventListener('connection:open', this.#opened) }
  maybePruneConnections () { this._maybePruneConnections().catch(err => this.#log.error('error while pruning connections - %e', err)) }
  async #value (peer) {
    try { return total([...(await this.#components.peerStore.get(peer)).tags.values()].map(tag => tag.value)) } catch (err) {
      if (err.name !== 'NotFoundError') this.#log.error('error loading peer tags - %e', err)
      return 0
    }
  }
  // The least useful first
  sortConnections (connections, values) {
    const order = c => [values.get(c.remotePeer) ?? 0, c.streams.length, Number(c.direction === 'outbound'), -c.timeline.open]
    return connections.map(c => ({ c, order: order(c) })).sort((a, b) => a.order.reduce((found, x, i) => found || x - b.order[i], 0)).map(row => row.c)
  }
  async _maybePruneConnections () {
    const { connectionManager, events } = this.#components
    const all = connectionManager.getConnections()
    const excess = all.length - connectionManager.getMaxConnections()
    if (excess <= 0) return
    const values = new Map(await Promise.all(all.map(async c => [c.remotePeer, await this.#value(c.remotePeer)])))
    const detail = this.sortConnections(all, values).filter(c => !contains(this.#allow, c.remoteAddr, true)).slice(0, excess)
    await Promise.all(detail.map(c => safelyCloseConnectionIfUnused(c, { signal: AbortSignal.timeout(1000) })))
    events.safeDispatchEvent('connection:prune', { detail })
  }
}

const statuses = { queued: 'queued', running: 'active', errored: 'error', complete: 'success' }
const tooFew = () => error('InvalidParametersError', 'Connection Manager maxConnections must be greater than 0')

export class ConnectionManager {
  #components
  #init
  #log
  #connections = new PeerMap()
  #started = false
  dialQueue
  #retries
  connectionPruner
  #allow
  #deny
  #pending = { inbound: 0, outbound: 0 }
  #recent = new Map()
  constructor (components, init = {}) {
    this.#components = components
    this.#init = { ...init, maxConnections: init.maxConnections ?? 300 }
    if (this.#init.maxConnections < 1) throw tooFew()
    this.#log = components.logger.forComponent('libp2p:connection-manager')
    this.#allow = (init.allow ?? []).map(ipNet)
    this.#deny = (init.deny ?? []).map(ipNet)
    const own = { events: components.events, peerStore: components.peerStore, logger: components.logger, metrics: components.metrics, connectionManager: this }
    this.connectionPruner = new ConnectionPruner(own, init)
    this.dialQueue = new DialQueue(components, { ...init, connections: peer => this.getConnections(peer) })
    this.#retries = new ReconnectQueue(own, {
      retries: init.reconnectRetries, retryInterval: init.reconnectRetryInterval, backoffFactor: init.reconnectBackoffFactor, maxParallelReconnects: init.maxParallelReconnects
    })
    this.#report(components.metrics)
  }
  get [Symbol.toStringTag] () { return '@libp2p/connection-manager' }
  #report (metrics) {
    const all = () => this.getConnections()
    const streams = conns => {
      const counts = {}
      for (const s of conns.flatMap(c => c.streams)) {
        const key = `${s.direction} ${s.protocol ?? 'unnegotiated'}`
        counts[key] = (counts[key] ?? 0) + 1
      }
      return counts
    }
    metrics?.registerMetricGroup('libp2p_connection_manager_connections', {
      calculate: () => {
        const count = direction => all().filter(c => c.direction === direction).length
        return { inbound: count('inbound'), 'inbound pending': this.#pending.inbound, outbound: count('outbound'), 'outbound pending': this.#pending.outbound }
      }
    })
    metrics?.registerMetricGroup('libp2p_protocol_streams_total', { label: 'protocol', calculate: () => streams(all()) })
    metrics?.registerMetricGroup('libp2p_connection_manager_protocol_streams_per_connection_90th_percentile', {
      label: 'protocol',
      calculate: () => {
        const counts = all().map(c => streams([c]))
        return Object.fromEntries([...new Set(counts.flatMap(Object.keys))].map(key => {
          const list = counts.map(c => c[key]).filter(Boolean).sort((a, b) => a - b)
          return [key, list[Math.floor(list.length * 0.9)]]
        }))
      }
    })
  }
  isStarted () { return this.#started }
  async start () {
    this.#components.events.addEventListener('connection:open', this.#opened)
    this.#components.events.addEventListener('connection:close', this.#closed)
    this.dialQueue.start()
    this.#retries.start()
    this.connectionPruner.start()
    this.#started = true
  }
  async afterStart () { await this.#retries.afterStart() }
  async stop () {
    this.#started = false
    this.#components.events.removeEventListener('connection:open', this.#opened)
    this.#components.events.removeEventListener('connection:close', this.#closed)
    this.#retries.stop()
    this.dialQueue.stop()
    this.connectionPruner.stop()
    await Promise.all(this.getConnections().map(c => finish(c, { signal: AbortSignal.timeout(500) })))
    this.#connections.clear()
  }
  getMaxConnections () { return this.#init.maxConnections }
  setMaxConnections (n) {
    if (n < 1) throw tooFew()
    const lower = n < this.#init.maxConnections
    this.#init.maxConnections = n
    if (lower) this.connectionPruner.maybePruneConnections()
  }
  #opened = ({ detail: conn }) => {
    if (!this.#started) return conn.close().catch(err => this.#log.error('could not close connection - %e', err))
    if (conn.status !== 'open') return
    this.#track(conn)
    const { remotePeer } = conn
    if (remotePeer.publicKey && remotePeer.type === 'RSA') {
      this.#components.peerStore.patch(remotePeer, { publicKey: remotePeer.publicKey }).catch(err => this.#log.error('could not store the key of %p - %e', remotePeer, err))
    }
  }
  #track (conn) {
    const list = this.#connections.get(conn.remotePeer)
    if (list?.some(c => c.id === conn.id)) return
    if (list) list.push(conn)
    else {
      this.#connections.set(conn.remotePeer, [conn])
      this.#components.events.safeDispatchEvent('peer:connect', { detail: conn.remotePeer })
    }
  }
  #closed = ({ detail: conn }) => {
    const list = this.#connections.get(conn.remotePeer)
    if (!list) return
    const rest = list.filter(c => c.id !== conn.id)
    if (rest.length) return this.#connections.set(conn.remotePeer, rest)
    this.#connections.delete(conn.remotePeer)
    this.#components.events.safeDispatchEvent('peer:disconnect', { detail: conn.remotePeer })
  }
  getConnections (peer) {
    if (peer != null) return [...this.#connections.get(peer) ?? []]
    return [...this.#connections.values()].flat()
  }
  getConnectionsMap () { return this.#connections }
  async openConnection (target, options = {}) {
    if (!this.#started) throw error('NotStartedError', 'Not started')
    this.#pending.outbound++
    try {
      options.signal?.throwIfAborted()
      progress(options, 'connection:open', target)
      const { peerId, multiaddrs } = dialTarget(target)
      if (peerId && this.#components.peerId.equals(peerId)) throw error('InvalidPeerIdError', 'Can not dial self')
      const existing = options.force === true ? undefined : findExistingConnection(peerId, this.getConnections(peerId ?? ''), multiaddrs)
      if (existing) {
        progress(options, 'dial-queue:already-connected')
        progress(options, 'connection:opened', existing)
        return existing
      }
      const conn = await this.dialQueue.dial(target, options)
      // Whoever shared this dial may have ended a duplicate already.
      const other = options.force !== true && this.getConnections(conn.remotePeer).find(c => c.id !== conn.id && c.status === 'open' && c.remoteAddr.equals(conn.remoteAddr))
      if (other) {
        if (conn.status === 'open') conn.abort(error('InvalidMultiaddrError', 'Duplicate multiaddr connection'))
        return other
      }
      if (conn.status !== 'open') throw error('ConnectionClosedError', 'Remote closed connection during opening')
      this.#track(conn)
      progress(options, 'connection:opened', conn)
      return conn
    } finally { this.#pending.outbound-- }
  }
  async openStream (target, protocols, options = {}) { return (await this.openConnection(target, options)).newStream(protocols, options) }
  async closeConnections (peer, options = {}) { await Promise.all(this.getConnections(peer).map(c => finish(c, options))) }
  acceptIncomingConnection ({ remoteAddr }) {
    if (contains(this.#deny, remoteAddr, false)) return false
    if (!contains(this.#allow, remoteAddr, true)) {
      if (this.#pending.inbound >= (this.#init.maxIncomingPendingConnections ?? 10)) return false
      if (isNetworkAddress(remoteAddr) && !this.#within(netConfig(remoteAddr).host)) return false
      if (this.getConnections().length >= this.#init.maxConnections) return false
    }
    this.#pending.inbound++
    return true
  }
  afterUpgradeInbound () { this.#pending.inbound-- }
  // How often a host may come within a second
  #within (host) {
    const now = Date.now()
    for (const [key, { start }] of this.#recent) if (now - start >= 1000) this.#recent.delete(key)
    const row = this.#recent.get(host) ?? { start: now, count: 0 }
    if (this.#recent.size >= 1024) return false
    this.#recent.set(host, row)
    return ++row.count <= (this.#init.inboundConnectionThreshold ?? 5)
  }
  getDialQueue () {
    return this.dialQueue.jobs.map(({ id, status, options }) => ({
      id, status: statuses[status], peerId: options.peerId, multiaddrs: [...options.multiaddrs].map(a => multiaddr(a))
    }))
  }
  async isDialable (target, options) { return this.dialQueue.isDialable(target, options) }
}
async function finish (conn, options) {
  try {
    const closed = conn.status === 'closed' ? undefined : new Promise((resolve, reject) => {
      conn.addEventListener('close', resolve, { once: true })
      options.signal?.addEventListener('abort', () => reject(options.signal.reason), { once: true })
    })
    await Promise.all([closed, conn.close(options)])
  } catch (err) { conn.abort(err) }
}

// Looks a peer up by its id rather than by the object that stands for it.
export class PeerMap {
  #rows
  constructor (rows = []) { this.#rows = new Map(rows.map(([peer, value]) => [String(peer), [peer, value]])) }
  get size () { return this.#rows.size }
  get (peer) { return this.#rows.get(String(peer))?.[1] }
  has (peer) { return this.#rows.has(String(peer)) }
  set (peer, value) { this.#rows.set(String(peer), [peer, value]) }
  delete (peer) { return this.#rows.delete(String(peer)) }
  clear () { this.#rows.clear() }
  * entries () { yield * this.#rows.values() }
  * keys () { for (const [peer] of this.entries()) yield peer }
  * values () { for (const [, value] of this.entries()) yield value }
  forEach (fn) { for (const [peer, value] of this.entries()) fn(value, peer, this) }
  [Symbol.iterator] () { return this.entries() }
}
