import { error } from './values.js'
import { tryNetConfig } from './net.js'
import { tracked } from './util.js'

const family = ma => tryNetConfig(ma)?.type
export class TransportManager {
  #components
  #log
  #transports
  #listeners
  #requests = new WeakMap()
  #faultTolerance
  #started = false
  constructor (components, { faultTolerance = 0 } = {}) {
    this.#components = components
    this.#log = components.logger.forComponent('libp2p:transports')
    this.#transports = tracked(components.metrics, 'libp2p_transport_manager_transports')
    this.#listeners = tracked(components.metrics, 'libp2p_transport_manager_listeners')
    this.#faultTolerance = faultTolerance
  }
  get [Symbol.toStringTag] () { return '@libp2p/transport-manager' }
  isStarted () { return this.#started }
  start () { this.#started = true }
  async afterStart () { await this.listen(this.#components.addressManager.getListenAddrs()) }
  async stop () {
    await Promise.all([...this.#listeners.keys()].map(tag => this.#closeAll(tag)))
    this.#started = false
  }
  async #closeAll (tag) { await Promise.all((this.#listeners.get(tag) ?? []).splice(0).map(l => l.close())) }
  add (transport) {
    const tag = transport[Symbol.toStringTag]
    if (tag == null) throw error('InvalidParametersError', 'Transport must have a valid tag')
    if (this.#transports.has(tag)) throw error('InvalidParametersError', `There is already a transport with the tag ${tag}`)
    this.#transports.set(tag, transport)
    this.#listeners.set(tag, [])
  }
  async remove (tag) {
    await this.#closeAll(tag)
    this.#transports.delete(tag)
    this.#listeners.delete(tag)
  }
  async removeAll () { await Promise.all([...this.#transports.keys()].map(tag => this.remove(tag))) }
  getTransports () { return [...this.#transports.values()] }
  getListeners () { return [...this.#listeners.values()].flat() }
  getAddrs () { return this.getListeners().flatMap(l => l.getAddrs()) }
  dialTransportForMultiaddr (ma) { return this.getTransports().find(t => t.dialFilter([ma]).length) }
  listenTransportForMultiaddr (ma) { return this.getTransports().find(t => t.listenFilter([ma]).length) }
  async dial (ma, options) {
    const transport = this.dialTransportForMultiaddr(ma)
    if (!transport) throw error('TransportUnavailableError', `No transport available for address ${ma}`)
    options?.onProgress?.(new CustomEvent('transport-manager:selected-transport', { detail: transport[Symbol.toStringTag] }))
    return transport.dial(ma, { ...options, upgrader: this.#components.upgrader })
  }
  #untrack (listener) {
    for (const list of this.#listeners.values()) if (list.includes(listener)) list.splice(list.indexOf(listener), 1)
  }
  #start (tag, transport, addr) {
    const { events, upgrader } = this.#components
    const listener = transport.createListener({ upgrader })
    this.#listeners.get(tag).push(listener)
    listener.addEventListener('listening', () => events.safeDispatchEvent('transport:listening', { detail: listener }))
    listener.addEventListener('close', () => {
      this.#untrack(listener)
      events.safeDispatchEvent('transport:close', { detail: listener })
    }, { once: true })
    const listening = listener.listen(addr).catch(err => {
      this.#untrack(listener)
      throw err
    })
    this.#requests.set(listener, { addr, listening })
    return { addr, listening }
  }
  async listen (addrs) {
    if (!this.#started) throw error('NotStartedError', 'Not started')
    if (!addrs?.length) return
    const failed = new Map(addrs.map(ma => [String(ma), error('UnsupportedListenAddressError')]))
    const requests = [...this.#transports].flatMap(([tag, t]) => t.listenFilter(addrs).map(addr => this.#start(tag, t, addr)))
    const results = await Promise.allSettled(requests.map(r => r.listening))
    results.forEach(({ status, reason }, i) => {
      const addr = String(requests[i].addr)
      if (status === 'fulfilled') failed.delete(addr)
      else failed.set(addr, reason)
      if (reason) this.#log.error('could not listen on %s - %e', addr, reason)
    })
    if (results.length && results.every(r => r.status === 'fulfilled')) return
    // A machine without IPv6 is no reason to fail.
    const worked = type => results.filter((_, i) => family(requests[i].addr) === type).map(r => r.status === 'fulfilled')
    const v4 = worked('ip4')
    const v6 = worked('ip6')
    if ((v4.length && v6.length && v4.every(Boolean) && !v6.some(Boolean)) || this.#faultTolerance === 1) return
    throw error('UnsupportedListenAddressesError', 'Some configured addresses failed to be listened on, you may need to remove one or more listen addresses from your configuration or set `transportManager.faultTolerance` to NO_FATAL:\n' +
      [...failed].map(([addr, err]) => `\n  ${addr}: ${err.stack || err.message}\n`).join(''))
  }
  async unlisten (addrs) {
    const chosen = this.getListeners().filter(l => {
      const request = this.#requests.get(l)
      return [...request ? [request.addr] : [], ...l.getAddrs()].some(a => addrs.some(b => b.equals(a)))
    })
    const results = await Promise.allSettled(chosen.map(async l => {
      this.#untrack(l)
      try { await this.#requests.get(l)?.listening } catch { return }
      await l.close()
    }))
    const errors = results.filter(r => r.status === 'rejected').map(r => r.reason)
    if (errors.length) throw new AggregateError(errors, 'Some listeners failed to close')
  }
}
