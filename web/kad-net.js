// Whom the DHT knows and what it says to them. Blood has the table and leads the searches; the messages go over streams of the page,
// through the parts that the application gave.
import { Record } from './helpers.js'
import { message, fields } from './store.js'
import { messages, write, during } from './frames.js'
import { Patience } from './monitor.js'
import { Queue, both, join, progress, tracked } from './util.js'
import { Events } from './stream.js'
import { invoke, text, error, multiaddr, peerIdFromMultihash, peerIdFromString } from './values.js'

const LONGEST = 4194304
const encoder = new TextEncoder()
export const kinds = ['PUT_VALUE', 'GET_VALUE', 'ADD_PROVIDER', 'GET_PROVIDERS', 'FIND_NODE', 'PING']
const known = kind => {
  if (!kind) throw Error('Invalid enum value')
  return kind
}
/** The kinds of messages, and how protons reads and writes them */
export const MessageType = {
  PUT_VALUE: 'PUT_VALUE',
  GET_VALUE: 'GET_VALUE',
  ADD_PROVIDER: 'ADD_PROVIDER',
  GET_PROVIDERS: 'GET_PROVIDERS',
  FIND_NODE: 'FIND_NODE',
  PING: 'PING',
  codec: () => ({
    name: 'enum',
    type: 0,
    encode: (kind, writer) => { writer.int32(kinds.indexOf(known(MessageType[kind]))) },
    decode: reader => known(kinds[reader.int32()]),
    * stream () {}
  })
}
const TYPES = ['SEND_QUERY', 'PEER_RESPONSE', 'FINAL_PEER', 'QUERY_ERROR', 'PROVIDER', 'VALUE', 'ADD_PEER', 'DIAL_PEER', 'PATH_ENDED']
export const nowhere = { index: -1, queued: 0, running: 0, total: 0 }

/** One step of a query, as js-libp2p names it */
export function event (name, fields, opts) {
  const e = { ...fields, name, type: TYPES.indexOf(name) }
  progress(opts, 'kad-dht:query:' + name.toLowerCase().replace('_', '-'), e)
  return e
}
/** Shows a function to the page's tracer, if it has one. */
export const traced = (node, name, fn, options) => node.metrics?.traceFunction('libp2p.kadDHT.' + name, fn, options) ?? fn

const peerOut = ({ id, multiaddrs }) => message([[1, id.toMultihash().bytes], ...multiaddrs.map(ma => [2, ma.bytes])])
export const encode = ({ type, clusterLevel, key, record, closer = [], providers = [] }) => message([
  [1, kinds.indexOf(type) || undefined], [2, key], [3, record], ...closer.map(p => [8, peerOut(p)]), ...providers.map(p => [9, peerOut(p)]),
  [10, clusterLevel && BigInt.asUintN(64, BigInt(clusterLevel))]
])
// Peers and addresses that can't be read are left out: others know more of them than we do.
const readable = (fn, raw) => { try { return [fn(raw)] } catch { return [] } }
function peerIn (raw, most) {
  let id
  const multiaddrs = []
  for (const [num, value] of fields(raw)) {
    if (num === 1) id = value
    else if (num === 2) {
      if (multiaddrs.length === most) throw error('InvalidMessageError', 'Too many addresses')
      multiaddrs.push(...readable(multiaddr, value))
    }
  }
  return { id: peerIdFromMultihash({ bytes: id }), multiaddrs }
}
/** Reads a message. A question names at most `one` peer, and an answer as many as anybody has use for. */
export function decode (raw, one) {
  const out = { type: kinds[0], closer: [], providers: [] }
  const add = (list, value, most) => {
    if (list.length < most) list.push(...one ? [peerIn(value, 2000)] : readable(peerIn, value))
    else if (one) throw error('InvalidMessageError', 'Too many peers')
  }
  for (const [num, value] of fields(raw)) {
    if ([2, 3, 8, 9].includes(num) && typeof value === 'bigint') throw error('InvalidMessageError')
    if (num === 1) out.type = kinds[value]
    else if (num === 2) out.key = value
    else if (num === 3) out.record = value
    else if (num === 8) add(out.closer, value, one ?? 1000)
    else if (num === 9) add(out.providers, value, one ?? 2000)
    else if (num === 10) out.clusterLevel = Number(BigInt.asIntN(32, value))
  }
  if (!out.type) throw error('InvalidMessageError', 'Unknown message type')
  return out
}

const attributes = {
  optionsIndex: 2,
  getAttributesFromArgs: ([to, { type }], attrs) => ({ ...attrs, to: String(to), 'message type': type }),
  getAttributesFromYieldedValue (e, attrs) {
    if (e.name === 'PEER_RESPONSE') for (const list of ['providers', 'closer']) e[list].forEach(({ id }, i) => { attrs[`${list}-${i}`] = String(id) })
    return attrs
  }
}
/** Sends one message to one peer. */
export class Network {
  running = false
  #node
  #protocol
  #log
  #patience
  #requests
  #errors
  #found
  constructor (node, { protocol, logPrefix, metricsPrefix, networkDialTimeout }, found) {
    this.#node = node
    this.#protocol = protocol
    this.#log = node.logger.forComponent(logPrefix + ':network')
    this.#patience = new Patience(networkDialTimeout, node.metrics, metricsPrefix + '_network_message_send_times_milliseconds')
    this.#requests = node.metrics?.registerCounterGroup(metricsPrefix + '_outbound_rpc_requests_total')
    this.#errors = node.metrics?.registerCounterGroup(metricsPrefix + '_outbound_rpc_errors_total')
    this.#found = found
    this.sendRequest = traced(node, 'sendRequest', this.#send.bind(this, true), attributes)
    this.sendMessage = traced(node, 'sendMessage', this.#send.bind(this, false), attributes)
  }
  // `heard` gets the bytes of the answer, and `addrs` are for a peer that the peer store may not know yet.
  async * #send (reply, to, msg, { heard, addrs, ...opts }) {
    if (!this.running) return
    const { path } = opts
    const { signal, end } = this.#patience.begin(opts.signal)
    const { peerStore, connectionManager } = this.#node
    const options = { ...opts, signal }
    const { type } = msg
    let stream, over
    try {
      this.#requests?.increment({ [type]: true })
      this.#log('dialling %p', to)
      yield event('DIAL_PEER', { peer: to, path }, opts)
      if (addrs?.length && !connectionManager.getConnections(to).length) await peerStore.merge(to, { multiaddrs: addrs.map(a => multiaddr(a)) }, { signal })
      stream = await connectionManager.openStream(to, this.#protocol, options)
      this.#log('sending %s to %p', type, to)
      yield event('SEND_QUERY', { to, messageName: type, messageType: type, path }, opts)
      const input = reply && messages(stream, LONGEST)
      await write(stream, encode(msg), signal)
      const raw = reply && await input.read(signal)
      const answer = reply ? decode(raw) : { type, closer: [], providers: [] }
      const record = answer.record && Record.deserialize(answer.record)
      stream.close({ signal }).catch(err => {
        this.#log.error('error closing stream to %p - %e', to, err)
        stream.abort(err)
      })
      for (const peer of [...answer.closer, ...answer.providers.slice(0, 20)]) this.#found(peer)
      heard?.(raw)
      over = true
      yield event('PEER_RESPONSE', { from: to, messageName: answer.type, messageType: answer.type, closer: answer.closer, providers: answer.providers, record, path }, opts)
    } catch (err) {
      this.#errors?.increment({ [type]: true })
      stream?.abort(err)
      if (!opts.signal?.aborted) this.#log.error('could not send %s to %p - %e', type, to, err)
      over = true
      yield event('QUERY_ERROR', { from: to, error: err, path }, opts)
    } finally {
      end()
      // Nobody reads on.
      if (!over) stream?.abort(error('AbortError'))
    }
  }
}

const steps = { response: 1, failed: 2, cancel: 3, met: 4, gone: 5, forget: 6, nearest: 7, end: 9 }
const searches = { refresh: 10, closest: 11, value: 12, providers: 13 }
const direct = c => !c.limits
/** The servers that are known, in Blood. Emits `change` when somebody comes or leaves. */
export class Table extends Events {
  members = new Map()
  #node
  #s
  #log
  #network
  #handle
  #timer
  #tagger
  #stop
  #running = new Map()
  #asked = new Map()
  #near
  #close = new Map()
  #updates
  #adding
  #pings
  #metrics
  constructor (node, s, network) {
    super()
    const { logPrefix, metricsPrefix: name } = s
    const { metrics } = node
    Object.assign(this, { kBucketSize: s.kBucketSize })
    this.#node = node
    this.#s = s
    this.#network = network
    this.#log = node.logger.forComponent(logPrefix + ':routing-table')
    this.#updates = new Queue(s.routingTableUpdateQueueConcurrency ?? Math.min(s.alpha * 2, 16), metrics, name + '_routing_table_update_queue')
    this.#adding = tracked(metrics, name + '_adding_peer_map')
    const pings = kind => {
      const option = `ping${kind}Contact`
      const label = `ping_${kind.toLowerCase()}_contact`
      return {
        label,
        most: s[option + 'MaxQueueSize'] ?? 100,
        queue: new Queue(s[option + 'Concurrency'] ?? 20, metrics, `${name}_${label}_queue`),
        patience: new Patience(s[option + 'Timeout'], metrics, `${name}_routing_table_${label}_time_milliseconds`)
      }
    }
    this.#pings = { old: pings('Old'), new: pings('New') }
    const bucket = what => metrics.registerMetric(`${name}_routing_table_kad_bucket_${what}`)
    this.#metrics = metrics && {
      size: metrics.registerMetric(name + '_routing_table_size'), total: bucket('total'), average: bucket('average_occupancy'), least: bucket('min_occupancy'),
      most: bucket('max_occupancy'), depth: bucket('max_depth'), events: metrics.registerCounterGroup(name + '_kad_bucket_events_total')
    }
  }
  get size () { return this.members.size }
  #me () { return this.#node.peerId.toMultihash().bytes }

  async start () {
    const s = this.#s
    const numbers = [s.kBucketSize, s.alpha, (s.networkDialTimeout?.maxTimeout ?? 60000) + 5000, s.prefixLength, Number(!s.anyAddress)]
    const handle = this.#node.send(70, 0, JSON.stringify([[String(this.#node.peerId), ...Object.keys(s.validators)], numbers.map(String)]))
    if (handle < 0) throw error('InvalidParametersError')
    this.#handle = handle
    this.#stop = new AbortController()
    this.#tagger = setInterval(() => this.#tag().catch(err => this.#log.error('error updating peer tags - %e', err)), 5000)
    this.#remember().catch(err => { if (this.#handle) this.#log.error('error adding peer store peers to the routing table - %e', err) })
  }
  stop () {
    if (!this.#handle) return
    clearTimeout(this.#timer)
    clearInterval(this.#tagger)
    const over = error('AbortError')
    this.#stop.abort(over)
    for (const queue of [this.#updates, this.#pings.old.queue, this.#pings.new.queue]) queue.abort(over)
    this.#call(steps.end)
    this.#handle = undefined
    for (const search of [...this.#running.values()]) search.end(null, over)
    this.#running.clear()
    this.members.clear()
    this.#adding.clear()
  }
  // Blood does one step and says what comes of it.
  #call (op, { id = 0, peer = new Uint8Array(), data = new Uint8Array() } = {}, search) {
    if (!this.#handle) return -1
    const head = new DataView(new ArrayBuffer(9))
    head.setUint32(0, id)
    head.setUint8(4, op)
    head.setUint32(5, peer.length)
    const { status: code, result, parts } = this.#node.command(71, this.#handle, join(new Uint8Array(head.buffer), peer, data))
    if (result) parts.push(result)
    if (search && code >= 0) this.#running.set(String(code), search)
    for (let i = 0; i < parts.length; i += 2) {
      const [kind, about, ...rest] = text(parts[i + 1]).split(' ')
      this.#told(kind, about, rest, parts[i])
    }
    return code
  }
  #told (kind, about, rest, data) {
    if (kind === 'due') {
      clearTimeout(this.#timer)
      this.#timer = setTimeout(() => this.#call(0), Number(about))
    } else if (kind === 'near') this.#near = JSON.parse(rest[0])
    else if (kind === 'add' || kind === 'remove') this.#moved(kind === 'add', peerIdFromString(about))
    else if (kind === 'check') this.#check(about, peerIdFromString(rest[0]), data)
    else if (kind === 'ask') {
      const search = this.#running.get(about)
      if (search?.ask) search.ask(peerIdFromString(rest[0]), JSON.parse(rest[1]))
      else this.#upkeep(about, peerIdFromString(rest[0]), JSON.parse(rest[1]), data)
    } else {
      const search = this.#running.get(about)
      if (kind === 'drop') search?.drop ? search.drop(rest[0]) : this.#asked.get(about + rest[0])?.abort(error('AbortError'))
      else if (search) {
        this.#running.delete(about)
        search.end(JSON.parse(rest[0]))
      }
    }
  }
  /** Starts a search. `ask`, `drop` and `end` of `search` are called for it, and the answers have to come back here. */
  search (kind, key, want, search) { return this.#call(searches[kind], { id: want, peer: key }, search) }
  cancel (id) { if (this.#running.delete(String(id))) this.#call(steps.cancel, { id }) }
  answered (id, peer, data) { this.#call(steps.response, { id: Number(id), peer: peer.toMultihash().bytes, data }) }
  failed (id, peer) { this.#call(steps.failed, { id: Number(id), peer: peer.toMultihash().bytes }) }
  /** The `most` nearest peers to a key that we know, with their addresses */
  nearest (key, most) {
    this.#near = []
    this.#call(steps.nearest, { id: most, peer: key })
    return this.#near.map(([id, ...addrs]) => ({ id: peerIdFromString(id), multiaddrs: addrs.map(a => multiaddr(a)) }))
  }

  // Blood's searches to fill the table
  async #upkeep (id, to, addrs, data) {
    const { key } = decode(data)
    const own = new AbortController()
    const name = id + to
    this.#asked.set(name, own)
    const heard = raw => this.answered(id, to, raw)
    for await (const e of this.#network.sendRequest(to, { type: 'FIND_NODE', key }, { path: nowhere, signal: both(this.#stop.signal, own.signal), heard, addrs })) {
      if (e.name === 'QUERY_ERROR') this.failed(id, to)
    }
    this.#asked.delete(name)
  }
  // Blood wants to know whether a member is alive that somebody else could have the place of.
  async #check (id, peer, data) { await this.#ping('old', peer) ? this.answered(id, peer, data) : this.failed(id, peer) }
  async #ping (which, peer, signal) {
    const { label, most, queue, patience } = this.#pings[which]
    const joined = queue.jobs.find(j => j.options.peerId.equals(peer))
    const run = opts => patience.run(opts.signal, async signal => {
      this.#log('pinging contact %p', peer)
      await this.#node.ping.ping(peer, { signal })
      this.#log('contact %p ping ok', peer)
    })
    this.#metrics?.events.increment({ [label]: true })
    try {
      if (!joined && queue.jobs.length >= most) throw error('QueueFullError', 'The queue was full')
      await (joined ? joined.join({ signal }) : queue.add(run, { peerId: peer, signal: both(this.#stop.signal, signal) }))
      return true
    } catch (err) {
      // The answer that it doesn't know ping proves it alive as well. And an application may have no ping.
      if (['UnsupportedProtocolError', 'MissingServiceError'].includes(err.name)) return true
      this.#log('error pinging contact %p - %e', peer, err)
      this.#metrics?.events.increment({ [label + '_error']: true })
      return false
    }
  }

  /** Somebody serves the DHT, or has other addresses now. Whoever is connected takes a place at once and loses it if a ping fails. */
  update (peer, timeout) {
    if (this.#updates.jobs.some(j => j.options.peerId.equals(peer))) return
    if (this.#updates.jobs.length >= (this.#s.routingTableUpdateMaxQueueSize ?? 16384)) return this.#log.error('could not update routing table for peer %p - %e', peer, error('QueueFullError', 'The queue was full'))
    const signal = timeout ? both(this.#stop.signal, AbortSignal.timeout(timeout)) : this.#stop.signal
    this.#updates.add(({ signal }) => this.#add(peer, signal), { peerId: peer, signal }).catch(err => {
      if (!this.#stop.signal.aborted && err.name !== 'AbortError') this.#log.error('could not update routing table for peer %p - %e', peer, err)
    })
  }
  async #add (peer, signal) {
    const open = this.#node.connectionManager.getConnections(peer).filter(direct)
    const { addresses, protocols } = await this.#node.peerStore.get(peer, { signal })
    const dialed = open.filter(c => c.direction === 'outbound').map(c => c.remoteAddr)
    const named = addresses.map(a => a.multiaddr)
    const known = ma => String(ma).replace(/\/p2p\/[^/]+$/, '')
    const { multiaddrs } = this.#s.peerInfoMapper({ id: peer, multiaddrs: [...named, ...dialed.filter(a => !named.some(n => known(n) === known(a)))], protocols })
    if (!multiaddrs.length) return this.#log.trace('ignoring %p as there were no valid addresses after filtering', peer)
    const meet = () => this.#call(steps.met, { peer: peer.toMultihash().bytes, data: encoder.encode([open[0]?.remoteAddr ?? multiaddrs[0], ...multiaddrs].join('\n')) })
    const had = this.members.has(String(peer))
    if (open.length) meet()
    if (had) return
    this.#adding.set(String(peer), peer)
    const alive = await this.#ping('new', peer, signal).finally(() => this.#adding.delete(String(peer)))
    if (!alive) return this.forget(peer)
    if (open.length) return
    meet()
    this.gone(peer)
  }
  gone (peer) { this.#call(steps.gone, { peer: peer.toMultihash().bytes }) }
  forget (peer) { this.#call(steps.forget, { peer: peer.toMultihash().bytes }) }

  // Those that the application's datastore still knows from the last time
  async #remember () {
    const { signal } = this.#stop
    const had = await this.#node.peerStore.all({ filters: [p => p.protocols.includes(this.#s.protocol) && p.tags.has('kad-peer')], limit: 1000, signal })
    for (const { id } of had) {
      if (signal.aborted) return
      await this.#add(id, both(signal, AbortSignal.timeout(20000)))
      if (!this.members.has(String(id))) await this.#mark(id, { 'kad-peer': undefined })
    }
  }
  #mark (peer, tags) { return this.#node.peerStore.merge(peer, { tags }) }
  #moved (here, peer) {
    if (here) this.members.set(String(peer), this.#metrics && invoke((e, ...args) => e.web_codec(20, ...args), peer.toMultihash().bytes)[1][0])
    else this.members.delete(String(peer))
    this.#mark(peer, { 'kad-peer': here ? { value: 1 } : undefined }).catch(err => this.#log.error('could not tag %p - %e', peer, err))
    if (this.#metrics) this.#count(here)
    this.dispatchEvent(new CustomEvent('change'))
  }
  // Blood has one bucket for each number of leading bits that a peer shares with us. js-libp2p has a tree, in which it splits every
  // bucket that is full, and these numbers are about that.
  #count (here) {
    const { size, total, average, least, most, depth, events } = this.#metrics
    events.increment({ [here ? 'peer_added' : 'peer_removed']: true })
    const { kBucketSplitThreshold: full = this.#s.kBucketSize, prefixLength } = this.#s
    const all = []
    let deepest = 0
    const split = (list, at) => {
      if (list.length <= full || at >= prefixLength) {
        all.push(list.length)
        deepest = Math.max(deepest, at)
      } else for (const bit of [0, 1]) split(list.filter(d => (d[at >> 3] >> (7 - at % 8) & 1) === bit), at + 1)
    }
    split([...this.members.values()], 0)
    size.update(this.size)
    total.update(all.length)
    average.update(Math.round(this.size / all.length))
    least.update(Math.min(20, ...all))
    most.update(Math.max(...all))
    depth.update(deepest)
  }
  // Keeps the connections to our neighbours, for whose keys others will ask us.
  async #tag () {
    const next = new Map(this.nearest(this.#me(), 20).map(p => [String(p.id), p.id]))
    const before = this.#close
    this.#close = next
    const mark = (list, value) => list.map(id => this.#mark(id, { 'kad-close': value && { value: 50 }, 'keep-alive-kad-dht': value && { value: 1 } }))
    await Promise.all([
      ...mark([...next].filter(([k]) => !before.has(k)).map(([, id]) => id), true),
      ...mark([...before].filter(([k]) => !next.has(k)).map(([, id]) => id))
    ])
  }
}
