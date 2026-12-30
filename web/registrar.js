import { error } from './values.js'
import { tracked } from './util.js'

export class Registrar {
  #components
  #log
  #handlers
  #topologies = new Map()
  #middleware = new Map()
  #global = []
  #serial = 0
  #spoken = new Map()
  constructor (components) {
    this.#components = components
    this.#log = components.logger.forComponent('libp2p:registrar')
    this.#handlers = tracked(components.metrics, 'libp2p_registrar_protocol_handlers')
    components.metrics?.registerMetricGroup('libp2p_registrar_topologies', {
      calculate: () => Object.fromEntries([...this.#topologies].map(([protocol, map]) => [protocol, map.size]))
    })
    const { events } = components
    events.addEventListener('peer:identify', ({ detail }) => this.#each(detail.protocols, async t => {
      const { peerId, connection } = detail
      if ((connection.limits && t.notifyOnLimitedConnection !== true) || t.filter?.has(peerId)) return
      t.filter?.add(peerId)
      await t.onConnect?.(peerId, connection)
    }))
    events.addEventListener('peer:update', ({ detail: { peer, previous } }) => {
      this.#left(peer.id, (previous?.protocols ?? []).filter(p => !peer.protocols.includes(p)))
    })
    events.addEventListener('peer:disconnect', async ({ detail }) => {
      try {
        const { protocols } = await components.peerStore.get(detail, { signal: AbortSignal.timeout(5000) })
        await this.#left(detail, protocols)
      } catch (err) {
        if (err.name !== 'NotFoundError') this.#log.error('could not tell topologies of disconnected peer %p - %e', detail, err)
      }
    })
  }
  get [Symbol.toStringTag] () { return '@libp2p/registrar' }
  async #each (protocols, fn) {
    try {
      for (const p of protocols) {
        const told = this.getTopologies(p)
        if (told.length) await Promise.all(told.map(fn))
      }
    } catch (err) { this.#log.error('error in topology - %e', err) }
  }
  #left (peer, protocols) {
    return this.#each(protocols, async t => {
      if (t.filter && !t.filter.has(peer)) return
      t.filter?.remove(peer)
      await t.onDisconnect?.(peer)
    })
  }
  getProtocols () { return [...new Set([...this.#handlers.keys(), ...this.#spoken.keys()])].sort() }
  /** What a service says here, the swarm answers to. `row` has the handler and its options for the streams that aren't the swarm's. */
  async speak (protocols, on = true, row) {
    for (const p of protocols) on ? this.#spoken.set(p, row) : this.#spoken.delete(p)
    await this.#components.peerStore.patch(this.#components.peerId, { protocols: this.getProtocols() })
  }
  getHandler (protocol) {
    const found = this.#handlers.get(protocol) ?? this.#spoken.get(protocol)
    if (!found) throw error('UnhandledProtocolError', `No handler registered for protocol ${protocol}`)
    return found
  }
  getTopologies (protocol) { return [...this.#topologies.get(protocol)?.values() ?? []] }
  async handle (protocol, handler, opts) {
    opts?.signal?.throwIfAborted()
    if (this.#spoken.has(protocol) || (this.#handlers.has(protocol) && opts?.force !== true)) throw error('DuplicateProtocolHandlerError', `Handler already registered for protocol ${protocol}`)
    this.#components.engine?.accept(protocol)
    this.#handlers.set(protocol, { handler, options: { maxInboundStreams: 32, maxOutboundStreams: 64, ...opts } })
    await this.#components.peerStore.merge(this.#components.peerId, { protocols: [protocol] }, opts)
  }
  async unhandle (protocols, opts) {
    opts?.signal?.throwIfAborted()
    for (const p of [protocols].flat()) {
      this.#handlers.delete(p)
      this.#components.engine?.refuse(p)
    }
    await this.#components.peerStore.patch(this.#components.peerId, { protocols: this.getProtocols() }, opts)
  }
  async register (protocol, topology, opts) {
    opts?.signal?.throwIfAborted()
    if (topology == null) throw error('InvalidParametersError', 'invalid topology')
    const id = String(++this.#serial)
    this.#topologies.set(protocol, (this.#topologies.get(protocol) ?? new Map()).set(id, topology))
    return id
  }
  unregister (id) {
    for (const [protocol, map] of this.#topologies) if (map.delete(id) && !map.size) this.#topologies.delete(protocol)
  }
  use (protocol, middleware) {
    if (typeof protocol === 'function') this.#global.push(protocol)
    else if (middleware == null) throw error('InvalidParametersError', 'Protocol middleware is required')
    else this.#middleware.set(protocol, middleware)
  }
  unuse (protocol) {
    if (typeof protocol === 'function') this.#global = this.#global.filter(fn => fn !== protocol)
    else this.#middleware.delete(protocol)
  }
  getMiddleware (protocol) { return [...this.#global, ...this.#middleware.get(protocol) ?? []] }
}
