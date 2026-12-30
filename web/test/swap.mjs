import { fileURLToPath } from 'node:url'

export const entry = fileURLToPath(new URL('../index.js', import.meta.url))
// Packages that build a node. Every import of these has to change together,
// also those made by other packages. The original keychain, floodsub, http and mplex stay: they
// are plain services.
export const parts = ['libp2p', '@libp2p/websockets', '@libp2p/webrtc', '@libp2p/webtransport', '@libp2p/circuit-relay-v2',
  '@libp2p/noise', '@chainsafe/libp2p-noise', '@libp2p/yamux', '@chainsafe/libp2p-yamux', '@libp2p/identify', '@libp2p/ping',
  '@libp2p/fetch', '@libp2p/dcutr', '@libp2p/autonat', '@libp2p/bootstrap', '@libp2p/gossipsub', '@chainsafe/libp2p-gossipsub',
  '@libp2p/kad-dht']
// Values are recognized by symbol, so these work from either side.
export const values = ['@libp2p/peer-id', '@libp2p/crypto/keys', '@libp2p/interface', '@libp2p/logger', '@multiformats/multiaddr']

const pattern = names => new RegExp('^(?:' + names.join('|') + ')$')
export const alias = names => ({ find: pattern(names), replacement: entry })

// For esbuild. Records each swapped package together with its importer.
export function swap (names, seen = new Map()) {
  return { name: 'swap', setup (build) {
    build.onResolve({ filter: pattern(names) }, ({ path, importer }) => {
      seen.set(path, [...seen.get(path) ?? [], importer])
      return { path: entry }
    })
  } }
}
