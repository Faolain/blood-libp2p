// What the DHT keeps for others and for ourselves, in the application's datastore. Keys and values are those of js-libp2p, so either finds
// what the other has stored.
import { Record } from './helpers.js'
import { Key } from './datastore.js'
import { varint } from './store.js'
import { messages, write } from './frames.js'
import { Patience } from './monitor.js'
import { Queue, both } from './util.js'
import { kinds, encode, decode } from './kad-net.js'
import { base32 } from './keys.js'
import { bytes, text, equal, error, multiaddr, peerIdFromMultihash, publicKeyToProtobuf } from './values.js'

const HOUR = 3600000
const TWO_DAYS = 48 * HOUR
const LONGEST = 4194304
// rust-libp2p reads no longer answers, unless it is told to.
const SHORT = 16384
const name32 = data => base32(data).slice(1)
function from32 (name) {
  const out = []
  let bits = 0
  let n = 0
  for (const c of name) {
    n = n << 5 | 'abcdefghijklmnopqrstuvwxyz234567'.indexOf(c)
    if ((bits += 5) > 7) out.push(n >> (bits -= 8) & 255)
    n &= 255
  }
  return Uint8Array.from(out)
}
// How many entries a peer may have had us keep since we started. It gets none of them back.
class Quota {
  #most
  #by = new Map()
  constructor (most) { this.#most = most }
  used (peer) { return (this.#by.get(String(peer)) ?? 0) >= this.#most }
  take (peer) { this.#by.set(String(peer), (this.#by.get(String(peer)) ?? 0) + 1) }
}

/** Values by key */
export class Records {
  #datastore
  #prefix
  // The names of all that is kept. Others can add none once there are so many, but we can.
  #names = new Set()
  #most = 1024
  #quota = new Quota(128)
  #cleaning
  #cleaned = -Infinity
  constructor ({ datastore }, { datastorePrefix }) {
    this.#datastore = datastore
    this.#prefix = datastorePrefix + '/record'
  }
  async load () {
    this.#names.clear()
    for await (const key of this.#datastore.queryKeys({ prefix: this.#prefix + '/' })) this.#names.add(String(key))
  }
  #key (key) { return new Key(this.#prefix + '/' + name32(key), false) }
  async get (key, opts) {
    const raw = await this.#datastore.get(this.#key(key), opts).catch(err => { if (err.name !== 'NotFoundError') throw err })
    return raw && Record.deserialize(raw)
  }
  /** The same for others, who get nothing that is two days old */
  async fresh (key) {
    const record = await this.get(key)
    if (!record || Date.now() - record.timeReceived <= TWO_DAYS) return record
    await this.#remove(this.#key(key))
  }
  async #remove (key) {
    await this.#datastore.delete(key)
    this.#names.delete(String(key))
  }
  async put (key, value, opts) {
    const at = this.#key(key)
    await this.#datastore.put(at, new Record(key, value, new Date()).serialize(), opts)
    this.#names.add(String(at))
  }
  /** Keeps it for a peer. */
  async accept (key, value, peer, opts) {
    const at = this.#key(key)
    const name = String(at)
    let added = false
    if (!this.#names.has(name) && !await this.#datastore.has(at, opts)) {
      if (value.length > 66560) throw error('InvalidMessageError', 'The record is too large')
      if (!this.#quota.used(peer) && this.#names.size >= this.#most) await this.#clean()
      // Another request may have brought the same one meanwhile.
      if (!this.#names.has(name)) {
        if (this.#quota.used(peer) || this.#names.size >= this.#most) throw error('QueueFullError', 'No room for another record')
        this.#quota.take(peer)
        this.#names.add(name)
        added = true
      }
    }
    try { await this.put(key, value, opts) } catch (err) {
      if (added) this.#names.delete(name)
      throw err
    }
  }
  // Reads the whole store, so all who wait share one look, and the next is a minute later.
  async #clean () {
    if (!this.#cleaning && performance.now() - this.#cleaned < 60000) return
    this.#cleaning ??= this.#sweep().finally(() => {
      this.#cleaning = undefined
      this.#cleaned = performance.now()
    })
    await this.#cleaning
  }
  async #sweep () {
    for await (const { key, value } of this.#datastore.query({ prefix: this.#prefix + '/' })) {
      let time
      try { time = Record.deserialize(value).timeReceived } catch {}
      if (!(Date.now() - time <= TWO_DAYS)) await this.#remove(key)
    }
  }
}

/** Who has which content, by multihash */
export class Providers {
  #datastore
  #prefix
  #log
  #known = new Map()
  #size = 0
  #most = 65536
  #quota = new Quota(2048)
  constructor ({ datastore, logger }, { datastorePrefix, logPrefix }) {
    this.#datastore = datastore
    this.#prefix = datastorePrefix + '/provider'
    this.#log = logger.forComponent(logPrefix + ':providers')
  }
  async load () {
    this.#known.clear()
    this.#size = 0
    for await (const { key, value } of this.#datastore.query({ prefix: this.#prefix + '/' })) {
      const [name, peer] = String(key).split('/').slice(-2)
      this.#note(name, peer, value.reduceRight((n, b) => n * 128 + (b & 127), 0))
    }
  }
  #note (name, peer, time) {
    const peers = this.#known.get(name) ?? new Map()
    if (!peers.has(peer)) this.#size++
    this.#known.set(name, peers.set(peer, time))
  }
  #forget (name, peer) {
    const peers = this.#known.get(name)
    if (peers?.delete(peer)) this.#size--
    if (!peers?.size) this.#known.delete(name)
  }
  #key (name, peer) { return new Key([this.#prefix, name, peer].join('/')) }
  // `by` is the peer that wants us to keep it.
  async add (mh, id, { by, ...opts } = {}) {
    const [name, peer] = [name32(mh), String(id)]
    this.#log.trace('%p provides %s', id, name)
    const had = this.#known.get(name)
    const before = had?.get(peer)
    if (by && before === undefined) {
      if (had?.size >= 20) throw error('QueueFullError', 'Enough providers for this key')
      if (this.#quota.used(by) || this.#size >= this.#most) throw error('QueueFullError', 'No room for another provider')
      this.#quota.take(by)
    }
    // It has its place before it is stored, so that others who come meanwhile find it taken.
    const now = Date.now()
    this.#note(name, peer, now)
    try { await this.#datastore.put(this.#key(name, peer), Uint8Array.from(varint(now)), opts) } catch (err) {
      before === undefined ? this.#forget(name, peer) : this.#note(name, peer, before)
      throw err
    }
  }
  async remove (mh, id, opts) { await this.#drop(name32(mh), String(id), opts) }
  async #drop (name, peer, opts) {
    this.#log.trace('%p no longer provides %s', peer, name)
    await this.#datastore.delete(this.#key(name, peer), opts)
    this.#forget(name, peer)
  }
  of (mh) { return [...this.#known.get(name32(mh))?.keys() ?? []] }
  /** Forgets the others' entries that are older than `validity`, and gives the age of our own. */
  async * sweep (me, validity) {
    const now = Date.now()
    for (const [name, peers] of [...this.#known]) {
      for (const [peer, time] of [...peers]) {
        if (peer === me) yield [name, now - time]
        else if (now - time > validity) await this.#drop(name, peer)
      }
    }
  }
}

/** Announces what we provide again before others forget it, for as long as we don't take it back. */
export class Reprovider {
  #providers
  #s
  #me
  #log
  #queue
  #patience
  #provide
  #timers
  #stop
  constructor (node, s, providers, provide) {
    const { interval = HOUR, threshold = 24 * HOUR, maxQueueSize = 16384, concurrency = 10, timeout } = s.reprovide ?? {}
    this.#s = { interval, threshold, maxQueueSize, validity: s.validity, sweep: s.sweep }
    this.#me = String(node.peerId)
    this.#providers = providers
    this.#provide = provide
    this.#log = node.logger.forComponent(s.logPrefix + ':reprovider')
    this.#queue = new Queue(concurrency, node.metrics, s.metricsPrefix + '_reprovide_queue')
    this.#patience = new Patience(timeout, node.metrics, s.metricsPrefix + '_reprovide_timeout_milliseconds')
  }
  start () {
    this.#stop = new AbortController()
    this.#timers = [this.#every(this.#s.interval, true)]
    if (this.#s.sweep) this.#timers.push(this.#every(this.#s.sweep, false))
  }
  stop () {
    this.#timers?.forEach(clearInterval)
    this.#stop?.abort(error('AbortError'))
    this.#queue.abort(error('AbortError'))
  }
  #every (ms, again) {
    let busy = false
    return setInterval(async () => {
      if (busy) return
      busy = true
      try { await this.#look(again) } catch (err) { this.#log.error('error running re-provide - %e', err) }
      busy = false
    }, Math.min(ms, 2147483647))
  }
  async #look (again) {
    this.#log('starting reprovide/cleanup')
    const { validity, threshold, maxQueueSize } = this.#s
    const { signal } = this.#stop
    for await (const [name, age] of this.#providers.sweep(this.#me, validity)) {
      if (!again || validity - age >= threshold) continue
      // The queue has a limit, so that a page with very many entries doesn't build all of them at once.
      while (this.#queue.jobs.length >= maxQueueSize) await new Promise(resolve => setTimeout(resolve, 50))
      if (signal.aborted) return
      if (this.#queue.jobs.some(j => j.options.name === name)) continue
      this.#log('reproviding %s as it is within the reprovide threshold (%d)', name, threshold)
      this.#queue.add(({ signal }) => this.#patience.run(signal, signal => this.#provide(from32(name), { signal })), { name, signal })
        .catch(err => { if (!signal.aborted) this.#log.error('could not re-provide key %s - %e', name, err) })
    }
    this.#log('reprovide/cleanup successful')
  }
}

/** Answers other peers. `parts` has the table, the records and the providers, and `accept` that decides about a record. */
export class Answers {
  #node
  #s
  #log
  #logs
  #parts
  #requests
  #errors
  #time
  constructor (node, s, parts) {
    this.#node = node
    this.#s = s
    this.#parts = parts
    this.#log = node.logger.forComponent(s.logPrefix + ':rpc')
    this.#logs = Object.fromEntries(kinds.map(type => [type, node.logger.forComponent(`${s.logPrefix}:rpc:handlers:${type.toLowerCase().replace('_', '-')}`)]))
    this.#requests = node.metrics?.registerCounterGroup(s.metricsPrefix + '_inbound_rpc_requests_total')
    this.#errors = node.metrics?.registerCounterGroup(s.metricsPrefix + '_inbound_rpc_errors_total')
    this.#time = node.metrics?.registerMetricGroup(s.metricsPrefix + '_inbound_rpc_time_seconds', { label: 'operation' })
  }
  async serve (stream, { remotePeer }) {
    const input = messages(stream, LONGEST)
    for (;;) {
      const signal = AbortSignal.timeout(this.#s.incomingMessageTimeout)
      let raw
      try { raw = await input.read(signal) } catch (err) {
        if (signal.aborted) return stream.abort(error('TimeoutError'))
        if (err.name !== 'UnexpectedEOFError') throw err
        return stream.close({ signal })
      }
      const msg = decode(raw, 1)
      const { type } = msg
      const done = this.#time?.timer(type)
      try {
        this.#log('incoming %s from %p', type, remotePeer)
        this.#requests?.increment({ [type]: true })
        const answer = await this.#answer(msg, remotePeer, signal)
        if (answer) await write(stream, fit({ type, clusterLevel: msg.clusterLevel, ...answer }), signal)
      } catch (err) {
        this.#errors?.increment({ [type]: true })
        if (err.name === 'StaleRecordError') this.#log('refused stale record from %p', remotePeer)
        else this.#log.error('error handling incoming message - %e', err)
        return stream.abort(err)
      } finally { done?.() }
    }
  }
  #shown (peers) { return peers.map(this.#s.peerInfoMapper).filter(p => p.multiaddrs.length) }
  #closer (key, asker) {
    const { kBucketSize: k } = this.#s
    return this.#shown(this.#parts.table.nearest(key, k + 1).filter(p => !asker.equals(p.id)).slice(0, k))
  }
  async #known (id) {
    const peer = await this.#node.peerStore.get(id).catch(err => { if (err.name !== 'NotFoundError') throw err })
    return peer && { id: peer.id, multiaddrs: peer.addresses.map(a => a.multiaddr) }
  }
  async #answer ({ type, key, record, providers }, asker, signal) {
    const { records, providers: kept, accept } = this.#parts
    const { peerId, peerStore, addressManager } = this.#node
    this.#logs[type]('%s from %p for %b', type, asker, key)
    if (type === 'PING') return {}
    if (!key || (!key.length && type !== 'FIND_NODE')) throw error('InvalidMessageError', 'Missing key')
    if (type === 'FIND_NODE') {
      let target
      try { target = peerIdFromMultihash({ bytes: key }) } catch {}
      const closer = this.#closer(key, asker).filter(p => !target?.equals(p.id))
      const own = target?.equals(peerId) ? { id: peerId, multiaddrs: addressManager.getAddresses().map(ma => ma.decapsulateCode(421)) } : target && await this.#known(target)
      return { closer: [...own ? this.#shown([own]) : [], ...closer] }
    }
    if (type === 'GET_VALUE') {
      const known = text(key.subarray(0, 4)) === '/pk/' && await peerStore.get(peerIdFromMultihash({ bytes: key.slice(4) })).catch(() => {})
      if (known?.id?.publicKey) return { key, record: new Record(key, publicKeyToProtobuf(known.id.publicKey), new Date()).serialize() }
      return { key, record: (await records.fresh(key))?.serialize(), closer: this.#closer(key, asker) }
    }
    if (type === 'PUT_VALUE') {
      if (!record) throw error('InvalidMessageError', 'Empty record from: ' + asker)
      const { key: own, value } = Record.deserialize(record)
      if (!equal(key, own)) throw error('InvalidMessageError', 'PUT_VALUE record key did not match the message key')
      await accept(key, value, asker, { signal })
      return { key, record }
    }
    if (key.length > 80) throw error('InvalidMessageError', 'The key is too long')
    if (type === 'GET_PROVIDERS') {
      const found = await Promise.all(kept.of(key).map(peer => this.#known(this.#parts.idOf(peer))))
      return { key, providers: this.#shown(found.filter(Boolean)), closer: this.#closer(key, asker) }
    }
    for (const { id, multiaddrs } of providers) {
      // Nobody can speak for others.
      if (!asker.equals(id) || !multiaddrs.length) continue
      await kept.add(key, id, { by: asker })
      await peerStore.merge(id, { multiaddrs })
    }
  }
}
// Leaves out addresses and then peers until the answer is short enough. A record is never cut.
function fit (msg) {
  let most = 8
  for (;;) {
    const out = encode(msg)
    const list = msg.closer?.length > 1 ? 'closer' : msg.providers?.length > 1 ? 'providers' : undefined
    if (out.length - (msg.record?.length ?? 0) <= SHORT || (most < 1 && !list)) return out
    if (most >= 1) for (const l of ['closer', 'providers']) msg[l] = msg[l]?.map(p => ({ ...p, multiaddrs: p.multiaddrs.slice(0, most) }))
    else msg[list] = msg[list].slice(0, msg[list].length / 2)
    most /= 2
  }
}
