// The names under which js-libp2p's own tests import what only our modules have.
export { persistentPeerStore } from '../store.js'
export { AddressManager } from '../addresses.js'
export { defaultAddressSorter, ipNet as multiaddrToIpNet } from '../net.js'
export { defaultComponents } from '../components.js'
export { ConnectionManager as DefaultConnectionManager, ConnectionPruner, ReconnectQueue, resolveMultiaddr, findExistingConnection, safelyCloseConnectionIfUnused } from '../manager.js'
export { dnsaddrResolver } from '../dns.js'
export { ConnectionMonitor } from '../monitor.js'
export { RandomWalk } from '../routing.js'
export { Registrar } from '../registrar.js'
export { TransportManager as DefaultTransportManager } from '../transports.js'
export { Upgrader } from '../upgrader.js'
import { sortedAddresses } from '../store.js'
import { DialQueue as Dials } from '../manager.js'
import { Connection } from '../connection.js'
export const dedupeFilterAndSortAddresses = (id, filter, addresses, _existing, options) => sortedAddresses(id, filter, addresses, options)
export const createConnection = (components, init) => new Connection(components, init)
export class DialQueue extends Dials {
  constructor (components, { connections, ...init } = {}) { super(components, { ...init, connections: connections && (peer => connections.get(peer)) }) }
}
