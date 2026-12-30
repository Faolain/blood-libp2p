import { check, positive } from './options.js'
import { error, multiaddr, peerIdFromString } from './values.js'
import { Events } from './stream.js'

const target = addr => addr.getComponents().findLast(c => c.name === 'p2p')?.value

/** Names the peers of a list once, some time after the start, and connects to them. */
class Bootstrap extends Events {
  [Symbol.for('@libp2p/peer-discovery')] = this;
  [Symbol.for('@libp2p/service-capabilities')] = ['@libp2p/peer-discovery']
  #components
  #options
  #peers
  #log
  #timer
  constructor (components, { list, ...options }) {
    super()
    this.#components = components
    this.#options = options
    this.#log = components.logger.forComponent('libp2p:bootstrap')
    this.#peers = list.map(a => multiaddr(a)).filter(addr => {
      if (!target(addr)) this.#log.error('invalid bootstrap multiaddr without peer id %a', addr)
      return target(addr)
    }).map(addr => ({ id: peerIdFromString(target(addr)), multiaddrs: [addr] }))
  }
  get [Symbol.toStringTag] () { return '@libp2p/bootstrap' }
  isStarted () { return this.#timer !== undefined }
  start () {
    if (this.isStarted()) return
    const { timeout = 1000 } = this.#options
    this.#log('Starting bootstrap node discovery, discovering peers after %s ms', timeout)
    this.#timer = setTimeout(() => this.#discover().catch(err => this.#log.error('failed to discover bootstrap peers - %e', err)), timeout)
  }
  stop () {
    clearTimeout(this.#timer)
    this.#timer = undefined
  }
  async #discover () {
    const { tagName = 'bootstrap', tagValue: value = 50, tagTTL: ttl } = this.#options
    const { peerStore, connectionManager } = this.#components
    for (const peer of this.#peers) {
      await peerStore.merge(peer.id, { tags: { [tagName]: { value, ttl } }, multiaddrs: peer.multiaddrs })
      if (!this.isStarted()) return
      this.safeDispatchEvent('peer', { detail: peer })
      connectionManager.openConnection(peer.id).catch(err => this.#log.error('could not dial bootstrap peer %p - %e', peer.id, err))
    }
  }
}
export function bootstrap (options) {
  const init = { ...check('bootstrap', options, ['list', 'timeout', 'tagName', 'tagValue', 'tagTTL']) }
  if (init.timeout !== 0) positive('bootstrap.timeout', init.timeout, 2147483647)
  if (!init.list?.length) throw error('InvalidParametersError', 'Bootstrap requires a list of peer addresses')
  return components => new Bootstrap(components, init)
}
