import { createLibp2p, webSockets, noise, yamux, ping, identify, multiaddr } from '../index.js'
import type { Libp2p, Stream } from '@libp2p/interface'
import { multiaddr as upstream } from '@multiformats/multiaddr'
const node = await createLibp2p({
  transports: [webSockets()],
  connectionEncrypters: [noise()],
  streamMuxers: [yamux()],
  services: { ping: ping(), identify: identify() }
})
const compatible: Libp2p = node
const address = upstream(multiaddr('/ip4/127.0.0.1/tcp/1234/ws'))
const result: number = await node.services.ping.ping(address)
const stream: Stream = await compatible.dialProtocol(address, '/echo/1')
stream.send(new Uint8Array([result]))
await stream.close()

import { kadDHT, gossipsub, StrictSign, type QueryEvent } from '../index.js'
const routing = await createLibp2p({ services: { dht: kadDHT(), pubsub: gossipsub({ globalSignaturePolicy: StrictSign }) } })
for await (const event of routing.services.dht.getClosestPeers(node.peerId.toMultihash().bytes)) {
  const progress: QueryEvent = event
  const path: number = progress.path.index
  if (progress.name === 'FINAL_PEER') console.log(path, progress.peer.id)
}

import { echo } from '@libp2p/echo'
import { pubsubPeerDiscovery } from '@libp2p/pubsub-peer-discovery'
const plugins = await createLibp2p({ services: { echo: echo(), pubsub: gossipsub() }, peerDiscovery: [pubsubPeerDiscovery()] })
await plugins.services.echo.echo(address, Uint8Array.of(1))

import { identifyPush, fetch, autoNAT, dcutr, bootstrap } from '../index.js'
import type { GossipSub } from '@libp2p/gossipsub'
import type { KadDHT } from '@libp2p/kad-dht'
const tuned = await createLibp2p({
  connectionEncrypters: [noise({ prologueBytes: Uint8Array.of(1) })],
  streamMuxers: [yamux({ keepAliveInterval: 1000, streamOptions: { initialStreamWindowSize: 262144 } })],
  peerDiscovery: [bootstrap({ list: [String(address)], tagName: 'home', tagTTL: 1000 })],
  services: {
    identify: identify({ protocolPrefix: 'mine', runOnConnectionOpen: false }), push: identifyPush({ debounce: 10 }), ping: ping({ timeout: 1000 }), fetch: fetch({ maxOutboundStreams: 2 }),
    nat: autoNAT({ connectionThreshold: 50 }), dcutr: dcutr({ retries: 1 }),
    dht: kadDHT({ clientMode: false, disjointPaths: 2, reprovide: { interval: 1000 }, validators: { app: async () => {} }, selectors: { app: () => 0 } }),
    pubsub: gossipsub({ scoreParams: { appSpecificWeight: 1, appSpecificScore: () => 1 }, dataTransform: { inboundTransform: (topic, data) => data, outboundTransform: (topic, data) => data } })
  }
})
const dht: KadDHT = tuned.services.dht
const pubsub: GossipSub = tuned.services.pubsub
await dht.setMode('server', { force: true })
console.log(pubsub.protocols, tuned.services.pubsub.getMeshPeers('t').length, tuned.services.ping.isStarted())
import { memory } from '@libp2p/memory'
import { plaintext } from '@libp2p/plaintext'
import { mplex } from '@libp2p/mplex'
import { simpleMetrics } from '@libp2p/simple-metrics'
import { MemoryDatastore } from 'datastore-core'
import { circuitRelayTransport, registry } from '../index.js'
import type { Libp2pOptions } from 'libp2p'
const options: Libp2pOptions = {
  addresses: { listen: ['/p2p-circuit'], announce: [], maxObservedAddresses: 5 }, datastore: new MemoryDatastore(), nodeInfo: { name: 'app' },
  transports: [memory(), webSockets(), circuitRelayTransport()], connectionEncrypters: [noise(), plaintext()], streamMuxers: [yamux(), mplex()],
  metrics: simpleMetrics({ onMetrics: values => console.log(values) }), connectionMonitor: { pingInterval: 5000 }, transportManager: { faultTolerance: 1 },
  peerStore: { maxAddressAge: 1000 }, connectionManager: { reconnectRetries: 2, resolvers: {} }
}
const full: Libp2p = await createLibp2p(options)
console.log(full.status, registry.getProtocol('tcp').code)
