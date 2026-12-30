import { error } from './values.js'

export function unsupported (name) {
  throw error('InvalidParametersError', 'Unsupported browser option ' + name)
}

const told = new Set()
/** The names on `input`, whose class may have some too, that are set and not `supported`. */
export function unknown (prefix, input, supported) {
  if (input == null || typeof input !== 'object' || Array.isArray(input)) unsupported(prefix)
  const keys = new Set(Object.getOwnPropertyNames(input))
  for (let p = Object.getPrototypeOf(input); p && p !== Object.prototype; p = Object.getPrototypeOf(p)) {
    for (const k of Object.getOwnPropertyNames(p)) if (k !== 'constructor') keys.add(k)
  }
  return [...keys].filter(key => !supported.includes(key) && input[key] !== undefined)
}
/** Options that nobody knows, such as those of an older js-libp2p, change nothing, as in js-libp2p. But we say so, once for each. */
export function check (prefix, input = {}, supported = []) {
  for (const key of unknown(prefix, input, supported)) {
    const name = prefix + '.' + key
    if (!told.has(name)) console.warn('libp2p: ignoring the unknown option ' + name)
    told.add(name)
  }
  return input
}

export function positive (path, n, max = 0xffffffff) {
  if (n !== undefined && (!Number.isSafeInteger(n) || n <= 0 || n > max)) unsupported(path + ' (expected 1 to ' + max + ')')
}

// Our own services see the node itself besides its components.
export const whole = Symbol('Blood node')
const homes = new WeakMap()
/** Notes whose part this is, so that a service finds the swarm from any part of its node. */
export const belongs = (part, node) => { if (part && ['object', 'function'].includes(typeof part)) homes.set(part, node) }
/** What of the swarm a service can call */
export const ofSwarm = ['send', 'command', 'wait', 'carries', 'learn', 'enlist', 'take']
const parts = ['registrar', 'connectionManager', 'connectionGater', 'transportManager', 'upgrader', 'peerStore', 'events', 'addressManager', 'nodeInfo', 'peerId', 'privateKey', 'logger', 'metrics']
/**
 * The components that a service got, with the swarm of the node that they are from. `own` says whether all of them are that node's: the
 * swarm works with those, and so can't run a service that is to work with others. `registered` says it of the registrar alone.
 */
export function inside (given) {
  const direct = homes.get(given[whole])
  if (direct?.container === given) return direct
  // Some may not be there yet, and say so.
  const home = name => { try { return homes.get(given[name]) } catch {} }
  const node = direct ?? Object.keys(given).map(home).find(Boolean)
  return new Proxy(given, {
    get (_, name) {
      if (name === 'own') return !!node && parts.every(part => !(part in given) || given[part] === node.container[part])
      if (name === 'registered') return !!node && given.registrar === node.container.registrar
      return ['parts', 'status', 'engine'].includes(name) || ofSwarm.includes(name) ? node?.[name] : given[name]
    }
  })
}
const provided = {
  identify: ['@libp2p/identify'],
  identifyPush: ['@libp2p/identify-push'],
  ping: ['@libp2p/ping'],
  autoNAT: ['@libp2p/autonat'],
  gossipsub: ['@libp2p/pubsub'],
  kadDHT: ['@libp2p/content-routing', '@libp2p/peer-routing', '@libp2p/peer-discovery', '@libp2p/kad-dht']
}
const capabilities = Symbol.for('@libp2p/service-capabilities')

export function service (name, keys, build) {
  return (options = {}) => {
    check(name, options, keys)
    // Accepted fields may be getters on a configuration object's prototype.
    const init = build(Object.fromEntries(keys.map(k => [k, options[k]])))
    return components => {
      const node = inside(components)
      const made = Object.assign(init(node), provided[name] && { [capabilities]: provided[name] })
      node.enlist?.(made)
      return made
    }
  }
}

const functions = (prefix, input, names) => {
  for (const name of names) if (input?.[name] !== undefined && typeof input[name] !== 'function') unsupported(prefix + '.' + name)
}
export function validate (options) {
  check('createLibp2p', options, [
    'start', 'dns', 'privateKey', 'transports', 'addresses', 'services', 'connectionGater',
    'connectionManager', 'metrics', 'logger', 'peerDiscovery', 'peerRouters', 'contentRouters',
    'connectionEncrypters', 'streamMuxers', 'datastore', 'peerStore', 'nodeInfo', 'connectionMonitor', 'connectionProtector', 'transportManager'
  ])
  if (options.dns !== undefined && typeof options.dns?.query !== 'function') unsupported('dns')
  if (options.datastore !== undefined && typeof options.datastore?.put !== 'function') unsupported('datastore')
  functions('createLibp2p', options, ['metrics', 'connectionProtector'])
  const addresses = check('addresses', options.addresses, ['listen', 'announce', 'appendAnnounce', 'noAnnounce', 'announceFilter', 'maxObservedAddresses', 'addressVerificationTTL', 'addressVerificationRetry'])
  functions('addresses', addresses, ['announceFilter'])
  for (const k of ['maxObservedAddresses', 'addressVerificationTTL', 'addressVerificationRetry']) positive('addresses.' + k, addresses[k])
  check('peerStore', options.peerStore, ['addressFilter', 'maxAddressAge', 'maxPeerAge', 'maxAddresses'])
  functions('peerStore', options.peerStore, ['addressFilter'])
  check('nodeInfo', options.nodeInfo, ['name', 'version', 'userAgent'])
  const monitor = check('connectionMonitor', options.connectionMonitor, ['enabled', 'pingInterval', 'pingTimeout', 'abortConnectionOnPingFailure', 'protocolPrefix'])
  positive('connectionMonitor.pingInterval', monitor.pingInterval)
  check('transportManager', options.transportManager, ['faultTolerance'])
  const times = ['dialTimeout', 'addressDialTimeout', 'inboundUpgradeTimeout', 'inboundStreamProtocolNegotiationTimeout', 'outboundStreamProtocolNegotiationTimeout', 'connectionCloseTimeout', 'reconnectRetryInterval', 'maxParallelDials', 'maxParallelReconnects']
  const counts = ['maxDialQueueLength', 'maxPeerAddrsToDial', 'maxIncomingPendingConnections', 'inboundConnectionThreshold', 'reconnectRetries']
  const manager = check('connectionManager', options.connectionManager, ['maxConnections', 'reconnectBackoffFactor', 'addressSorter', 'resolvers', 'allow', 'deny', ...times, ...counts])
  for (const k of times) positive('connectionManager.' + k, manager[k])
  for (const k of counts) if (manager[k] !== 0) positive('connectionManager.' + k, manager[k])
  functions('connectionManager', manager, ['addressSorter'])
  for (const k of ['allow', 'deny']) if (manager[k] !== undefined && !Array.isArray(manager[k])) unsupported('connectionManager.' + k)
}
