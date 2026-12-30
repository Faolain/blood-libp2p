import { RELAY_V2_HOP_CODEC } from './interface.js'
import { error, text } from './values.js'
import { matches } from './net.js'
import { Queue, both } from './util.js'

const tag = 'keep-alive-circuit-relay'
const lastDial = ({ metadata }) => Number(metadata.has('last-dial-success') && text(metadata.get('last-dial-success')))

// The relays that a page holds a place at: those that an address to listen on names, and one for each listener on '/p2p-circuit',
// which it looks for among all that it meets.
export class Relays {
  #node
  #ask
  #release
  #filter
  #timeout
  #most
  #queue
  #dials = new Queue(5)
  #log
  #store
  #wanted = []
  #held = new Map()
  #refused = new Set()
  #discovery
  #topology
  #stopped = false
  // `ask` gets a place at a relay that we are connected to, and `release` gives it back.
  constructor (node, { ask, release, discoveryFilter, reservationConcurrency = 1, reservationCompletionTimeout = 5000, maxReservationQueueLength = 100 }) {
    this.#node = node
    this.#ask = ask
    this.#release = release
    this.#filter = discoveryFilter
    this.#timeout = reservationCompletionTimeout
    this.#most = maxReservationQueueLength
    this.#queue = new Queue(reservationConcurrency, node.metrics, 'libp2p_relay_reservation_queue')
    this.#log = node.logger.forComponent('libp2p:circuit-relay:discover-relays')
    this.#store = node.logger.forComponent('libp2p:circuit-relay:transport:reservation-store')
  }
  async start () {
    this.#stopped = false
    this.#topology = await this.#node.registrar.register(RELAY_V2_HOP_CODEC, { filter: this.#filter, onConnect: peer => this.#found(peer) })
    this.#again().catch(err => this.#store.error('failed to clean up and redial old relays during afterStart - %e', err))
  }
  // Relays of the last time may be gone, and the page would try to stay connected to them.
  async #again () {
    const { peerStore } = this.#node
    const old = await peerStore.all({ filters: [peer => peer.tags.has(tag)] })
    this.#store('removing tag from %d old relays', old.length)
    await Promise.all(old.map(({ id }) => peerStore.merge(id, { tags: { [tag]: undefined } })))
    this.#store('redialing %d old relays', old.length)
    for (const { id } of old) this.#found(id)
    this.#check()
  }
  stop () {
    this.#stopped = true
    this.#node.registrar.unregister(this.#topology)
    if (this.#discovery) this.#end()
    this.#queue.abort(error('AbortError'))
    this.#held.clear()
    this.#wanted = []
  }
  want (listener) {
    this.#wanted.push(listener)
    this.#check()
  }
  leave (listener) {
    this.#wanted = this.#wanted.filter(l => l !== listener)
    for (const [id, l] of this.#held) {
      if (l !== listener) continue
      this.#held.delete(id)
      this.#release(id)
    }
    if (!this.#wanted.length && this.#discovery) this.#end()
  }
  #check () {
    if (!this.#wanted.length) return this.#end()
    this.#refused.clear()
    this.#store('not discovered enough relays %d/%d', this.#held.size, this.#wanted.length)
    this.#discover()
  }
  #found (peer) {
    if (!this.#wanted.length || this.#held.has(String(peer))) return
    this.add(peer).catch(err => { if (err.name !== 'RelayQueueFullError') this.#log.error('could not add discovered relay %p - %e', peer, err) })
  }
  /** Asks the relay for a place, which is for `listener` or else for one that has none yet. */
  async add (peer, listener) {
    const id = String(peer)
    if (this.#node.peerId.equals(peer)) throw error('ListenError', 'Cannot use self as relay')
    if (this.#queue.jobs.length > this.#most) throw error('RelayQueueFullError', 'The reservation queue is full')
    const asked = this.#queue.jobs.find(job => job.options.id === id)
    if (asked) return asked.join()
    if (this.#refused.has(id)) throw error('ListenError', 'The relay was previously invalid')
    return this.#queue.add(async () => {
      if (!listener && !this.#wanted.length) return
      const signal = AbortSignal.timeout(this.#timeout)
      const start = Date.now()
      try {
        const connection = await this.#node.connectionManager.openConnection(peer, { signal })
        if (matches.circuit(connection.remoteAddr)) throw error('DoubleRelayError', 'not creating reservation over relayed connection')
        this.#store('requesting reservation from %p', peer)
        const [addrs, expire] = await this.#ask(connection, (addrs, expire) => this.#moved(peer, addrs, expire), { signal })
        this.#store('created reservation on relay peer %p, expiry date is %s', peer, new Date(expire).toString())
        const taker = listener ?? this.#wanted.shift()
        if (!taker || taker.closed) return this.#release(id)
        this.#held.set(id, taker)
        await this.#tag(peer, expire)
        this.#check()
        taker.reached(peer, addrs)
      } catch (err) {
        this.#store.error('could not reserve slot on %p after %dms - %e', peer, Date.now() - start, err)
        if (['DialError', 'UnsupportedProtocolError'].includes(err.name)) this.#refused.add(id)
        this.#release(id)
        throw err
      }
    }, { id })
  }
  // Without the relay nobody finds us, so the node goes back to it after a loss, as long as the place would have lasted.
  #tag (peer, expire) { return this.#node.peerStore.merge(peer, { tags: { [tag]: expire && { value: 1, ttl: Math.max(0, expire - Date.now()) } } }) }
  // The relay has other addresses, or none any more.
  #moved (peer, addrs, expire) {
    const id = String(peer)
    const listener = this.#held.get(id)
    if (!listener) return
    if (!addrs.length) {
      this.#store('removing relay reservation with %p from local store', peer)
      this.#held.delete(id)
      if (listener.searching) this.#wanted.push(listener)
      else this.#back(peer, listener)
    }
    listener.reached(peer, addrs)
    this.#check()
    this.#tag(peer, addrs.length ? expire : undefined).catch(err => this.#store.error('could not remove relay %p - %e', peer, err))
  }
  // Whoever listens at one relay has no other. js-libp2p leaves it without one, so a page that has changed networks couldn't be called again.
  async #back (peer, listener) {
    for (let wait = 500; !listener.closed && !this.#stopped; wait = Math.min(2 * wait, 30000)) {
      try { return await this.add(peer, listener) } catch {}
      await new Promise(resolve => {
        const timer = setTimeout(go, wait)
        function go () {
          clearTimeout(timer)
          globalThis.removeEventListener?.('online', go)
          resolve()
        }
        globalThis.addEventListener?.('online', go)
      })
    }
  }
  #end () {
    this.#log('stop discovery')
    if (!this.#discovery) return
    this.#discovery.abort(error('AbortError'))
    this.#discovery = undefined
    this.#node.events.removeEventListener('peer:discovery', this.#met)
    this.#dials.abort(error('AbortError'))
    for (const job of [...this.#queue.jobs]) if (job.status === 'queued') job.abort(error('AbortError'))
  }
  async #discover () {
    if (this.#discovery) return
    this.#log('start discovery')
    const { signal } = this.#discovery = new AbortController()
    const { peerStore, events, randomWalk } = this.#node
    events.addEventListener('peer:discovery', this.#met)
    try {
      this.#log('searching peer store for relays')
      const known = await peerStore.all({ filters: [peer => peer.protocols.includes(RELAY_V2_HOP_CODEC)], orders: [() => Math.random() - 0.5, (a, b) => lastDial(b) - lastDial(a)] })
      this.#log('found %d relay peers in peer store', known.length)
      for (const { id } of known) this.#found(id)
      this.#log('start random walk')
      for await (const peer of randomWalk.walk({ signal })) await this.#meet(peer, signal)
    } catch (err) { if (!signal.aborted) this.#log.error('failed when finding relays on the network - %e', err) }
  }
  #met = ({ detail }) => { this.#meet(detail, this.#discovery.signal).catch(() => {}) }
  // Identify follows a new connection and says whether it is a relay.
  async #meet ({ id, multiaddrs }, signal) {
    const { connectionManager } = this.#node
    const key = String(id)
    const known = () => this.#dials.jobs.some(job => job.options.id === key) || connectionManager.getConnections(id).length > 0
    if (known() || !await connectionManager.isDialable(multiaddrs, { signal }) || known()) return
    // Whoever walks waits for a place, and what a peer tells us of others has to be bounded.
    while (this.#dials.jobs.length > 64) await Promise.race(this.#dials.jobs.map(job => job.join().catch(() => {})))
    signal.throwIfAborted()
    this.#dials.add(async ({ signal }) => connectionManager.openConnection(id, { signal: both(signal, AbortSignal.timeout(5000)) }), { id: key })
      .catch(err => { if (!signal.aborted) this.#log.error('error opening connection to random peer %p - %e', id, err) })
  }
}
