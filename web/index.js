export * from './helpers.js'
export * from './logger.js'
export { dnsaddrResolver } from './dns.js'
export * from './interface.js'
export { publicKeyFromMultihash, publicKeyForPeer } from './values.js'
import { unknown, unsupported, validate } from './options.js'
export { gossipsub, fetch, kadDHT, autoNAT, dcutr, identify, identifyPush, ping } from './services.js'
export { MessageType } from './kad-net.js'
import { PeerRouting, ContentRouting, RandomWalk } from './routing.js'
export { bootstrap } from './routing.js'
import { multiaddr, isMultiaddr, peerIdFromPrivateKey, publicKeyForPeer, generateKeyPair, error, invoke, bytes } from './values.js'
import { Events } from './stream.js'
export { privateKeyFromProtobuf, privateKeyFromRaw, privateKeyToProtobuf, publicKeyFromProtobuf, publicKeyFromRaw, publicKeyToProtobuf, multiaddr, isMultiaddr, registry, V, isPeerId, peerIdFromString, peerIdFromMultihash, peerIdFromCID, peerIdFromPrivateKey, peerIdFromPublicKey, generateKeyPair, generateKeyPairFromSeed } from './values.js'
import { noise, yamux } from './upgrade.js'
export { noise, yamux }
export { noiseHFS } from './upgrade.js'
export { NOISE_HFS_PROTOCOL_ID } from './init.js'
import { defaultComponents, checkServiceDependencies } from './components.js'
import { MemoryDatastore } from './datastore.js'
import { persistentPeerStore } from './store.js'
import { AddressManager } from './addresses.js'
import { ConnectionManager } from './manager.js'
import { ConnectionMonitor } from './monitor.js'
import { Registrar } from './registrar.js'
import { TransportManager } from './transports.js'
import { Upgrader } from './upgrader.js'
import { Engine } from './engine.js'
import { builtin, prepare } from './builtin.js'
import { transportOptions } from './init.js'
import { peerOf } from './net.js'

const list = x => Array.isArray(x) ? x : [x]
const factory = name => options => builtin(name, transportOptions(name, options))
export const webRTCDirect = factory('webRTCDirect')
export const webRTC = factory('webRTC')
export const circuitRelayTransport = factory('circuitRelayTransport')
export const webTransport = factory('webTransport')
export const webSockets = factory('webSockets')
export const connectionGater = (options = {}) => {
  const names = ['denyDialPeer', 'denyDialMultiaddr', 'filterMultiaddrForPeer', 'denyInboundRelayedConnection',
    'denyInboundConnection', 'denyOutboundConnection', 'denyInboundEncryptedConnection',
    'denyOutboundEncryptedConnection', 'denyInboundUpgradedConnection', 'denyOutboundUpgradedConnection',
    // Only a relay asks these two, and a page is none.
    'denyInboundRelayReservation', 'denyOutboundRelayedConnection']
  // It may have anything else, but not a callback that looks as if it protected and is never asked.
  for (const key of unknown('connectionGater', options, names)) if (/^(deny|filter)/.test(key)) unsupported('connectionGater.' + key)
  const hooks = { denyDialMultiaddr: defaultDeny }
  for (const key of names) {
    if (options[key] === undefined) continue
    if (typeof options[key] !== 'function') unsupported('connectionGater.' + key)
    hooks[key] = options[key].bind(options)
  }
  return hooks
}
function defaultDeny (addr) {
  const [status] = invoke((e, ...a) => e.web_codec(16, ...a), multiaddr(addr).bytes)
  return status !== 0
}
const methods = ['dial', 'dialProtocol', 'hangUp', 'handle', 'unhandle', 'getMultiaddrs', 'getProtocols']
export const isLibp2p = x => x instanceof Libp2p || (x != null && methods.every(name => typeof x[name] === 'function'))

// js-libp2p dispatches what happens inside on the components first, then on the node.
class Relayed extends Events {
  #out
  constructor (out) { super(); this.#out = out }
  dispatchEvent (evt) {
    const inside = super.dispatchEvent(evt)
    return this.#out.dispatchEvent(new CustomEvent(evt.type, { detail: evt.detail })) || inside
  }
}

class Libp2p extends Events {
  status = 'stopped'
  services = {}
  #log
  /** What services need besides the main module. */
  parts = new Set()
  constructor (options, key) {
    super()
    const { name = 'js-libp2p', version = '3.6.2', userAgent } = options.nodeInfo ?? {}
    const events = new Relayed(this)
    const components = this.components = defaultComponents({
      events, peerId: peerIdFromPrivateKey(key), privateKey: key, dns: options.dns, logger: options.logger,
      datastore: options.datastore ?? new MemoryDatastore(), connectionGater: connectionGater(options.connectionGater),
      nodeInfo: { name, version, userAgent: userAgent ?? `${name}/${version} browser/${globalThis.navigator?.userAgent}` }
    }, this)
    this.peerId = components.peerId
    this.logger = components.logger
    this.#log = components.logger.forComponent('libp2p')
    const add = (name, part) => {
      components[name] = part
      return part
    }
    const all = (prefix, factories = []) => factories.map((fn, i) => add(`${prefix}-${i}`, fn(components)))
    if (options.metrics) this.metrics = add('metrics', options.metrics(components))
    const { filterMultiaddrForPeer: addressFilter } = components.connectionGater
    this.peerStore = add('peerStore', persistentPeerStore(components, { ...addressFilter && { addressFilter }, ...options.peerStore }))
    events.addEventListener('peer:update', ({ detail: { peer, previous } }) => {
      if (!previous) events.emit('peer:discovery', { id: peer.id, multiaddrs: peer.addresses.map(a => a.multiaddr) })
    })
    if (options.connectionProtector) add('connectionProtector', options.connectionProtector(components))
    add('upgrader', new Upgrader(components, {
      ...options.connectionManager,
      connectionEncrypters: all('connection-encryption', options.connectionEncrypters ?? [noise()]),
      streamMuxers: all('stream-muxers', options.streamMuxers ?? [yamux()])
    }))
    add('transportManager', new TransportManager(components, options.transportManager))
    add('connectionManager', new ConnectionManager(components, options.connectionManager))
    if (options.connectionMonitor?.enabled !== false) add('connectionMonitor', new ConnectionMonitor(components, options.connectionMonitor))
    add('registrar', new Registrar(components))
    add('addressManager', new AddressManager(components, options.addresses))
    add('engine', new Engine(components, {
      connectionManager: options.connectionManager, parts: this.parts, privateKey: key, made: !options.privateKey, failed: err => {
        this.emit('error', err)
        this.stop().catch(e => this.emit('error', e))
      }
    }))
    const peerRouters = all('peer-router', options.peerRouters)
    const contentRouters = all('content-router', options.contentRouters)
    this.peerRouting = add('peerRouting', new PeerRouting(components, { routers: peerRouters }))
    this.contentRouting = add('contentRouting', new ContentRouting(components, { routers: contentRouters }))
    add('randomWalk', new RandomWalk(components))
    const discovers = part => part.addEventListener?.('peer', ({ detail }) => {
      if (this.peerId.equals(detail.id)) return
      this.peerStore.merge(detail.id, { multiaddrs: detail.multiaddrs }).catch(err => this.#log.error('could not update multiaddrs of discovered peer - %e', err))
    })
    all('peer-discovery', options.peerDiscovery).forEach(discovers)
    for (const transport of all('transport', options.transports)) {
      components.transportManager.add(transport)
    }
    for (const [name, init] of Object.entries(options.services ?? {})) {
      const part = init(components)
      if (part == null) continue
      this.services[name] = add(name, part)
      const offered = kind => part[Symbol.for('@libp2p/' + kind)]
      if (offered('content-routing')) contentRouters.push(offered('content-routing'))
      if (offered('peer-routing')) peerRouters.push(offered('peer-routing'))
      if (offered('peer-discovery')) discovers(offered('peer-discovery'))
    }
    checkServiceDependencies(components)
  }
  async start () {
    if (this.status !== 'stopped') return
    this.status = 'starting'
    this.#log('libp2p is starting')
    try {
      await this.components.beforeStart()
      await this.components.start()
      await this.components.afterStart()
      this.status = 'started'
      this.#log('libp2p has started with peer id %p', this.peerId)
      this.emit('start', this)
    } catch (err) {
      this.status = 'started'
      await this.stop()
      throw err
    }
  }
  async stop () {
    if (this.status !== 'started') return
    this.status = 'stopping'
    this.#log('libp2p is stopping')
    await this.components.beforeStop()
    await this.components.stop()
    await this.components.afterStop()
    this.status = 'stopped'
    this.#log('libp2p has stopped')
    this.emit('stop', this)
  }
  getConnections (peer) { return this.components.connectionManager.getConnections(peer) }
  getPeers () { return [...new Map(this.getConnections().map(c => [String(c.remotePeer), c.remotePeer])).values()] }
  getDialQueue () { return this.components.connectionManager.getDialQueue() }
  getMultiaddrs () { return this.components.addressManager.getAddresses() }
  getProtocols () { return this.components.registrar.getProtocols() }
  async listen (addrs) { await this.components.transportManager.listen(list(addrs)) }
  async unlisten (addrs) {
    await this.components.transportManager.unlisten(list(addrs).flatMap(ma => {
      if (ma.getComponents().at(-1)?.name !== 'p2p') return [ma]
      let peer
      try { peer = peerOf(ma) } catch (err) { throw error('InvalidMultiaddrError', `Invalid peer id in multiaddr ${ma}: ${err.message}`) }
      if (!peer.equals(this.peerId)) throw error('InvalidParametersError', `Cannot stop listening on ${ma} as it ends with a different peer id`)
      return [ma, ma.decapsulateCode(421)]
    }))
  }
  async isDialable (addrs, opts) { return this.components.connectionManager.isDialable(addrs, opts) }
  async dial (target, opts) { return this.components.connectionManager.openConnection(target, { priority: 75, ...opts }) }
  async dialProtocol (target, protocols, opts) {
    if (protocols == null || !list(protocols).length) throw error('InvalidParametersError', 'no protocols were provided to open a stream')
    return this.components.connectionManager.openStream(target, list(protocols), opts)
  }
  async hangUp (target, opts) {
    const peer = isMultiaddr(target) ? peerOf(target) : target
    if (!peer) throw error('InvalidParametersError', 'The multiaddr has no peer id')
    await this.components.connectionManager.closeConnections(peer, opts)
  }
  async getPublicKey (peer, opts) {
    if (peer.publicKey) return peer.publicKey
    opts?.signal?.throwIfAborted()
    const known = await this.peerStore.get(peer, opts).catch(err => { if (err.name !== 'NotFoundError') throw err })
    if (known?.id.publicKey) return known.id.publicKey
    const record = await this.contentRouting.get(Uint8Array.of(...bytes('/pk/'), ...peer.toMultihash().bytes), opts)
    const publicKey = await publicKeyForPeer(peer, record, opts)
    await this.peerStore.patch(peer, { publicKey }, opts)
    return publicKey
  }
  async handle (protocols, fn, opts) { await Promise.all(list(protocols).map(p => this.components.registrar.handle(p, fn, opts))) }
  async unhandle (protocols, opts) { await Promise.all(list(protocols).map(p => this.components.registrar.unhandle(p, opts))) }
  async register (protocol, topology, opts) { return this.components.registrar.register(protocol, topology, opts) }
  unregister (id) { this.components.registrar.unregister(id) }
  use (protocol, fn) { this.components.registrar.use(protocol, fn == null ? undefined : list(fn)) }
  unuse (protocol) { this.components.registrar.unuse(protocol) }
}

export async function createLibp2p (options = {}) {
  validate(options)
  if (options.start !== false) prepare(options.transports)
  const key = options.privateKey ?? await generateKeyPair('Ed25519')
  if (!['RSA', 'Ed25519', 'secp256k1'].includes(key.type)) throw error('UnsupportedKeyTypeError')
  const node = new Libp2p(options, key)
  if (options.start !== false) await node.start()
  return node
}
