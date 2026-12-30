import { withPages } from './pages.mjs'
import { createLibp2p, identify, gossipsub, webSockets, noise, yamux } from './reference.js'
import { echo, pubsubPeerDiscovery } from './plugins.js'
import assert from 'node:assert/strict'

async function scenario ([module, addr]) {
  const api = await import(module)
  const plugins = await import('/plugins.js')
  const opts = { signal: AbortSignal.timeout(12000) }
  let components
  const discovered = Promise.withResolvers()
  const node = await api.createLibp2p({
    connectionGater: { denyDialMultiaddr: () => false },
    transports: [api.webSockets()], connectionEncrypters: [api.noise()], streamMuxers: [api.yamux()],
    services: { identify: api.identify(), pubsub: api.gossipsub(), echo: plugins.echo(), inspect: c => { components = c; return {} } },
    peerDiscovery: [c => {
      const d = plugins.pubsubPeerDiscovery({ interval: 300 })(c)
      d.addEventListener('peer', e => discovered.resolve(e.detail))
      return d
    }]
  })
  try {
    const c = await node.dial(api.multiaddr(addr), opts)
    const data = await node.services.echo.echo(c.remotePeer, Uint8Array.of(3, 8, 1), opts)
    const info = await Promise.race([discovered.promise, new Promise((_, reject) => opts.signal.addEventListener('abort', () => reject(opts.signal.reason)))])
    return [String(data.subarray()), info.id.equals(c.remotePeer), info.multiaddrs.length > 0,
      components.registrar.getProtocols().includes(node.services.echo.protocol),
      components.connectionManager.getConnections(c.remotePeer).length,
      components.addressManager.getAddresses().length, components.transportManager.getTransports().length,
      components.privateKey.publicKey.equals(node.peerId.publicKey), components.peerId.equals(node.peerId),
      typeof components.events.safeDispatchEvent, typeof components.peerStore.get, typeof components.logger.forComponent]
  } finally { await node.stop() }
}
await withPages(async (name, open) => {
  const server = await createLibp2p({
    addresses: { listen: ['/ip4/127.0.0.1/tcp/0/ws'] }, transports: [webSockets()],
    connectionEncrypters: [noise()], streamMuxers: [yamux()],
    services: { identify: identify(), pubsub: gossipsub(), echo: echo() },
    peerDiscovery: [pubsubPeerDiscovery({ interval: 300 })]
  })
  try {
    const samples = []
    for (const module of ['/reference.js', '/index.js']) {
      const page = await open()
      try {
        const result = await page.evaluate(scenario, [module, String(server.getMultiaddrs()[0])])
        console.log(name, module, result)
        samples.push(result)
      } finally { await page.close() }
    }
    assert.deepEqual(samples[1], samples[0])
  } finally { await server.stop() }
})
