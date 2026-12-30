import { error, bytes, text, invoke, bring, isPeerId, peerIdFromCID, peerIdFromMultihash, peerIdFromPublicKey, peerIdFromString, publicKeyFromProtobuf, publicKeyToProtobuf } from './values.js'
import { multiaddr, isMultiaddr } from './multiaddr.js'
import { Key } from './datastore.js'
import { tracked, equalBytes } from './util.js'

// The message is that of @libp2p/peer-store, so either store reads what the other has written.
export function varint (n) {
  const out = []
  for (n = BigInt(n); n > 127n; n >>= 7n) out.push(Number(n & 127n) + 128)
  return [...out, Number(n)]
}
export function message (fields) {
  const out = []
  for (const [num, value] of fields) {
    if (value == null) continue
    if (typeof value === 'object' || typeof value === 'string') {
      const data = bytes(value)
      out.push(varint(num * 8 + 2), varint(data.length), data)
    } else out.push(varint(num * 8), varint(value))
  }
  const all = new Uint8Array(out.reduce((n, part) => n + part.length, 0))
  let at = 0
  for (const part of out) { all.set(part, at); at += part.length }
  return all
}
export function * fields (buf) {
  let at = 0
  const number = () => {
    let n = 0n
    for (let shift = 0n; at < buf.length && shift < 70n; shift += 7n) {
      n |= BigInt(buf[at] & 127) << shift
      if (buf[at++] < 128) return n
    }
    throw error('InvalidMessageError')
  }
  while (at < buf.length) {
    const tag = Number(number())
    const wire = tag % 8
    let value
    if (wire === 0) value = number()
    else {
      const size = wire === 2 ? Number(number()) : wire === 1 ? 8 : wire === 5 ? 4 : Infinity
      if (at + size > buf.length) throw error('InvalidMessageError')
      value = buf.slice(at, at += size)
    }
    yield [Math.floor(tag / 8), value]
  }
}
const entry = (key, value) => message([[1, key || undefined], [2, value]])
function pair (buf, empty) {
  const row = ['', empty]
  for (const [num, value] of fields(buf)) if (num <= 2) row[num - 1] = num === 1 ? text(value) : value
  return row
}
export const encodePeer = peer => message([
  ...peer.addresses.map(a => [1, message([[1, a.multiaddr], [2, a.isCertified == null ? undefined : Number(a.isCertified)], [3, a.observed]])]),
  ...peer.protocols.map(p => [2, p]), [4, peer.publicKey], [5, peer.peerRecordEnvelope],
  ...[...peer.metadata].map(([key, value]) => [6, entry(key, value)]),
  ...[...peer.tags].map(([key, { value, expiry }]) => [7, entry(key, message([[1, value || undefined], [2, expiry]]))]),
  [8, peer.updated]
])
export function decodePeer (buf) {
  const peer = { addresses: [], protocols: [], metadata: new Map(), tags: new Map() }
  for (const [num, value] of fields(buf)) {
    if (num === 1) {
      const address = { multiaddr: new Uint8Array() }
      for (const [n, v] of fields(value)) {
        if (n === 1) address.multiaddr = v
        else if (n === 2) address.isCertified = v !== 0n
        else if (n === 3) address.observed = Number(v)
      }
      peer.addresses.push(address)
    } else if (num === 2) peer.protocols.push(text(value))
    else if (num === 4) peer.publicKey = value
    else if (num === 5) peer.peerRecordEnvelope = value
    else if (num === 6) peer.metadata.set(...pair(value, new Uint8Array()))
    else if (num === 7) {
      const [key, raw] = pair(value, new Uint8Array())
      const tag = { value: 0 }
      for (const [n, v] of fields(raw)) {
        if (n === 1) tag.value = Number(v)
        else if (n === 2) tag.expiry = v
      }
      peer.tags.set(key, tag)
    } else if (num === 8) peer.updated = Number(value)
  }
  return peer
}

const prefix = '/peers/'
export function peerKey (id) {
  if (!isPeerId(id) || id.type == null) throw error('InvalidParametersError', 'Invalid PeerId')
  return new Key(prefix + id.toCID())
}
const nameOf = key => String(key).slice(prefix.length)
const peerOf = key => peerIdFromString(nameOf(key))

function withKey (id, raw) {
  if (id.publicKey || !raw) return id
  const publicKey = publicKeyFromProtobuf(raw)
  const full = peerIdFromPublicKey(publicKey)
  return full.publicKey ? full : Object.assign(full, { publicKey })
}
function shown (id, peer, age) {
  const now = Date.now()
  return {
    ...peer,
    id: withKey(id, peer.publicKey),
    addresses: peer.addresses.filter(a => a.observed > now - age).map(a => ({ multiaddr: multiaddr(a.multiaddr), isCertified: a.isCertified ?? false })),
    peerRecordEnvelope: peer.peerRecordEnvelope,
    tags: new Map([...peer.tags].filter(([, tag]) => tag.expiry == null || tag.expiry >= now))
  }
}
const refuse = message => { throw error('InvalidParametersError', message) }

export async function sortedAddresses (id, filter, addresses, { maxAddresses = Infinity, signal, log } = {}) {
  const found = new Map()
  for (const address of addresses) {
    if (address == null) continue
    let addr = address.multiaddr
    if (addr instanceof Uint8Array) addr = multiaddr(addr)
    if (!isMultiaddr(addr)) refuse('Multiaddr was invalid')
    if (!await filter(id, addr, { signal })) continue
    const last = addr.getComponents().at(-1)
    if (last?.name === 'p2p' && id.equals(last.value)) addr = addr.decapsulateCode(421)
    const known = found.get(String(addr))
    if (known) known.isCertified ||= address.isCertified ?? false
    else found.set(String(addr), { isCertified: address.isCertified ?? false, multiaddr: addr.bytes })
  }
  let rows = [...found]
  if (rows.length > maxAddresses) {
    log?.('%p has %d addresses, only storing %d', id, rows.length, maxAddresses)
    rows = [...rows.filter(([, a]) => a.isCertified), ...rows.filter(([, a]) => !a.isCertified)].slice(0, maxAddresses)
  }
  return rows.sort(([a], [b]) => a.localeCompare(b)).map(([, address]) => address)
}

const entries = data => data instanceof Map ? [...data] : Object.entries(data)
const sorted = (rows, map = x => x) => new Map(rows.filter(([, v]) => v != null).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, map(k, v)]))
function metadata (_key, value) {
  if (!(value instanceof Uint8Array)) refuse('Metadata value must be a Uint8Array')
  return value
}
function tag (_key, { value = 0, ttl, expiry }) {
  if (!Number.isInteger(value)) refuse('Tag value must be an integer')
  if (value < 0 || value > 100) refuse('Tag value must be between 0-100')
  if (ttl != null) {
    if (!Number.isInteger(ttl)) refuse('Tag ttl must be an integer')
    if (ttl < 0) refuse('Tag ttl must be between greater than 0')
    expiry = BigInt(Date.now() + ttl)
  }
  return expiry == null ? { value } : { value, expiry }
}

async function updated (id, data, merge, existing, options) {
  if (data == null) refuse('Invalid PeerData')
  if (data.publicKey && !id.equals(data.publicKey.toMultihash().bytes)) refuse('publicKey does not match peer id')
  const old = existing?.peer
  const given = [...(data.multiaddrs ?? []).map(multiaddr => ({ multiaddr, isCertified: false })), ...data.addresses ?? []]
  const replaced = !merge && (data.multiaddrs != null || data.addresses != null)
  const join = (field, check) => {
    if (data[field] == null) return old?.[field] ?? new Map()
    const rows = entries(data[field])
    return sorted(merge ? [...new Map([...old?.[field] ?? [], ...rows])] : rows, check)
  }
  const publicKey = id.type === 'RSA' ? old?.id.publicKey ?? data.publicKey ?? id.publicKey : undefined
  const peer = {
    addresses: await sortedAddresses(id, options.filter, [...replaced ? [] : old?.addresses ?? [], ...given], options),
    protocols: [...new Set([...(merge || data.protocols == null) ? old?.protocols ?? [] : [], ...data.protocols ?? []])].sort((a, b) => a.localeCompare(b)),
    metadata: join('metadata', metadata),
    tags: join('tags', tag),
    ...publicKey && { publicKey: publicKeyToProtobuf(publicKey) },
    peerRecordEnvelope: data.peerRecordEnvelope ?? old?.peerRecordEnvelope
  }
  // An address that has expired counts as new.
  const unexpired = new Set(old?.addresses.map(a => String(a.multiaddr.bytes)))
  const observed = new Map()
  for (const a of existing?.raw.addresses ?? []) {
    const key = String(a.multiaddr)
    if (a.observed != null && unexpired.has(key) && !observed.has(key)) observed.set(key, a.observed)
  }
  const now = Date.now()
  for (const a of peer.addresses) a.observed = observed.get(String(a.multiaddr)) ?? now
  return peer
}
const sameMap = (a, b, same) => a.size === b.size && [...a].every(([key, value]) => b.has(key) && same(value, b.get(key)))
const same = (a, b) => a.addresses.length === b.addresses.length &&
  a.addresses.every((x, i) => x.isCertified === b.addresses[i].isCertified && equalBytes(x.multiaddr, b.addresses[i].multiaddr)) &&
  String(a.protocols) === String(b.protocols) && equalBytes(a.publicKey, b.publicKey) && equalBytes(a.peerRecordEnvelope, b.peerRecordEnvelope) &&
  sameMap(a.metadata, b.metadata, equalBytes) && sameMap(a.tags, b.tags, (x, y) => x.value === y.value && x.expiry === y.expiry)

// Readers share a peer's lock and writers have it alone, in the order they came.
class Lock {
  #queue = []
  #readers = 0
  #writing = false
  users = 0
  #next () {
    while (this.#queue.length && !this.#writing && (!this.#queue[0].write || !this.#readers)) {
      const { write, resolve } = this.#queue.shift()
      if (write) this.#writing = true
      else this.#readers++
      resolve(() => {
        if (write) this.#writing = false
        else this.#readers--
        this.#next()
      })
    }
  }
  take (write, signal) {
    return new Promise((resolve, reject) => {
      signal?.throwIfAborted()
      const place = { write }
      const abort = () => {
        this.#queue = this.#queue.filter(p => p !== place)
        reject(signal.reason)
        this.#next()
      }
      place.resolve = release => { signal?.removeEventListener('abort', abort); resolve(release) }
      signal?.addEventListener('abort', abort, { once: true })
      this.#queue.push(place)
      this.#next()
    })
  }
}

// How many peers a store keeps. Peers name others as they like, and each of those would stay for hours.
const MOST = 4096

class PeerStore {
  #components
  #init
  #log
  #locks
  // Connected peers never expire. The number tells a new connection from the one whose end is being written down.
  #connected = new Map()
  #count = 0
  // The names of all peers in the datastore, the one that was written longest ago first
  #names = new Set()
  #limit = MOST
  #trimming = false
  constructor (components, init) {
    this.#components = components
    this.#init = { addressFilter: () => true, maxAddressAge: 3600000, maxPeerAge: 21600000, maxAddresses: 100, ...init }
    this.#log = components.logger.forComponent('libp2p:peer-store')
    this.#locks = tracked(components.metrics, 'libp2p_peer_store_locks')
    components.events.addEventListener('peer:connect', ({ detail }) => { this.#connected.set(String(detail), [detail, ++this.#count]) })
    components.events.addEventListener('peer:disconnect', ({ detail }) => { this.#left(detail) })
  }
  get [Symbol.toStringTag] () { return '@libp2p/peer-store' }
  start () {
    this.#recall().catch(err => this.#log.error('could not count the peers of the datastore - %e', err))
  }
  stop () {}
  async #recall () {
    const before = []
    for await (const key of this.#components.datastore.queryKeys({ prefix })) before.push(nameOf(key))
    this.#names = new Set([...before, ...this.#names])
    this.#trim()
  }
  async #read (id) {
    try { return decodePeer(await this.#components.datastore.get(peerKey(id))) } catch (err) { if (err.name !== 'NotFoundError') throw err }
  }
  #note (id) {
    if (this.#self(id)) return
    const name = nameOf(peerKey(id))
    this.#names.delete(name)
    this.#names.add(name)
    this.#trim()
  }
  // Forgets the oldest ones beyond the limit, but none that is connected or has a tag. If too many have one, the limit moves.
  async #trim () {
    if (this.#trimming || this.#names.size <= this.#limit) return
    this.#trimming = true
    const { datastore } = this.#components
    try {
      for (const name of this.#names) {
        if (this.#names.size <= this.#limit) return
        const id = peerIdFromString(name)
        await this.#locked(id, true, undefined, async () => {
          if (this.#self(id) || this.#connected.has(String(id))) return
          const raw = await this.#read(id)
          if (raw && [...raw.tags.values()].some(({ expiry }) => expiry == null || expiry >= Date.now())) return
          if (raw) await datastore.delete(peerKey(id))
          this.#names.delete(name)
        })
      }
      this.#limit = this.#names.size + MOST / 16
    } catch (err) { this.#log.error('could not forget old peers - %e', err) } finally { this.#trimming = false }
  }
  async afterStop () { await Promise.all([...this.#connected.values()].map(([id]) => this.#left(id))) }
  async #locked (id, write, opts, fn) {
    const name = String(id)
    const lock = this.#locks.get(name) ?? new Lock()
    if (!lock.users++) this.#locks.set(name, lock)
    try {
      const release = await lock.take(write, opts?.signal)
      try { return await fn() } finally { release() }
    } finally { if (!--lock.users) this.#locks.delete(name) }
  }
  #self (id) { return this.#components.peerId.equals(id) }
  #age (id) { return this.#self(id) ? Infinity : this.#init.maxAddressAge }
  #expired (id, peer) {
    if (peer.updated == null) return true
    if (this.#self(id) || this.#connected.has(String(id))) return false
    const now = Date.now()
    return peer.updated < now - this.#init.maxPeerAge && !peer.addresses.some(a => a.observed > now - this.#init.maxAddressAge)
  }
  async #left (id) {
    const count = this.#connected.get(String(id))?.[1]
    const { datastore } = this.#components
    try {
      await this.#locked(id, true, undefined, async () => {
        try {
          const peer = decodePeer(await datastore.get(peerKey(id)))
          await datastore.put(peerKey(id), encodePeer({ ...peer, updated: Date.now() }))
          this.#note(id)
        } catch (err) { if (err.name !== 'NotFoundError') throw err } finally {
          if (this.#connected.get(String(id))?.[1] === count) this.#connected.delete(String(id))
        }
      })
    } catch (err) { this.#log.error('could not record disconnect of %p - %e', id, err) }
  }
  async #load (id, opts) {
    const key = peerKey(id)
    const { datastore } = this.#components
    const raw = decodePeer(await datastore.get(key, opts))
    if (this.#expired(id, raw)) {
      await datastore.delete(key, opts)
      throw error('NotFoundError')
    }
    return { raw, peer: shown(id, raw, this.#age(id)) }
  }
  async get (id, opts) { return this.#locked(id, false, opts, async () => (await this.#load(id, opts)).peer) }
  async has (id, opts) {
    return this.get(id, opts).then(() => true, err => {
      if (err.name === 'NotFoundError') return false
      throw err
    })
  }
  async getInfo (id, opts) {
    const peer = await this.get(id, opts)
    return { id: peer.id, multiaddrs: peer.addresses.map(a => a.multiaddr) }
  }
  async delete (id, opts) {
    await this.#locked(id, false, opts, async () => {
      if (this.#self(id)) return
      await this.#components.datastore.delete(peerKey(id), opts)
      this.#names.delete(nameOf(peerKey(id)))
    })
  }
  async * #all (query = {}) {
    const { datastore } = this.#components
    const read = ({ key, value }) => {
      const id = peerOf(key)
      return shown(id, decodePeer(value), this.#age(id))
    }
    const { offset = 0, limit = Infinity } = query
    let at = 0
    for await (const { key, value } of datastore.query({
      prefix,
      filters: (query.filters ?? []).map(fn => row => fn(read(row))),
      orders: (query.orders ?? []).map(fn => (a, b) => fn(read(a), read(b)))
    }, query)) {
      const id = peerOf(key)
      if (this.#self(id)) continue
      const raw = decodePeer(value)
      if (this.#expired(id, raw)) await datastore.delete(key, query)
      else if (at++ >= offset) {
        if (at > offset + limit) return
        yield shown(id, raw, this.#age(id))
      }
    }
  }
  async all (query) {
    const out = []
    for await (const peer of this.#all(query)) out.push(peer)
    return out
  }
  async forEach (fn, query) { for await (const peer of this.#all(query)) fn(peer) }
  async #write (id, data, kind, opts) {
    return this.#locked(id, true, opts, async () => {
      const existing = await this.#load(id, opts).catch(err => {
        if (err.name !== 'NotFoundError') this.#log.error('invalid peer data found in peer store - %e', err)
      })
      const peer = await updated(id, data, kind === 'merge', kind === 'save' ? undefined : existing, {
        signal: opts?.signal, log: this.#log, filter: this.#init.addressFilter, maxAddresses: this.#self(id) ? Infinity : this.#init.maxAddresses
      })
      const old = existing?.raw
      const changed = !old || !same(peer, old)
      const now = Date.now()
      if (changed || peer.addresses.some((a, i) => a.observed !== old.addresses[i].observed) ||
          old.updated <= now - this.#init.maxPeerAge / 10 || old.updated > now) {
        peer.updated = now
        await this.#components.datastore.put(peerKey(id), encodePeer(peer), opts)
        this.#note(id)
      } else peer.updated = old.updated
      const detail = { peer: shown(id, peer, this.#age(id)), previous: existing?.peer }
      detail.updated = changed || detail.peer.addresses.length !== existing.peer.addresses.length
      if (detail.updated) this.#components.events.safeDispatchEvent(this.#self(id) ? 'self:peer:update' : 'peer:update', { detail })
      return detail.peer
    })
  }
  async save (id, data, opts) { return this.#write(id, data, 'save', opts) }
  async patch (id, data, opts) { return this.#write(id, data, 'patch', opts) }
  async merge (id, data, opts) { return this.#write(id, data, 'merge', opts) }
  async consumePeerRecord (buf, first, second) {
    const expected = isPeerId(first) ? first : first?.expectedPeer
    const opts = isPeerId(first) ? second : first ?? second
    opts?.signal?.throwIfAborted()
    const [record, id, addrs] = await openRecord(buf)
    if (expected?.equals(id) === false || record === undefined) return false
    const stored = await this.get(id, opts).catch(err => { if (err.name !== 'NotFoundError') throw err })
    if (stored?.peerRecordEnvelope && (await openRecord(stored.peerRecordEnvelope))[0] >= record) return false
    await this.patch(id, { peerRecordEnvelope: buf, addresses: addrs.map(addr => ({ isCertified: true, multiaddr: multiaddr(addr) })) }, opts)
    return true
  }
}
// The sequence number, unless another peer than the one described has signed it. `forPeer`: a peer has just sent the record.
export async function openRecord (buf, forPeer) {
  await bring('ed25519', forPeer)
  const read = () => invoke((e, p, n) => e.web_record(p, n), buf)
  let [code, [id, seq, ...addrs]] = read()
  if (code === -3) {
    await bring('keys', forPeer)
    ;[code, [id, seq, ...addrs]] = read()
  }
  if (code === -1) throw error('InvalidSignatureError', 'Envelope signature is not valid for the given domain')
  if (code < 0) throw error('InvalidMessageError')
  return [seq && BigInt(text(seq)), peerIdFromMultihash({ bytes: id }), addrs]
}

export const persistentPeerStore = (components, init = {}) => new PeerStore(components, init)
