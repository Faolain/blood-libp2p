import { createLibp2p as browserNode } from '../index.js'
import { createLibp2p as jsNode } from 'libp2p'

// The browser has no WebSocket server. Use the real js listener for inbound
// upgrades, including tests that install handlers or change its upgrader.
export function createLibp2p (options) {
  return options.addresses?.listen?.length ? jsNode(options) : browserNode(options)
}
