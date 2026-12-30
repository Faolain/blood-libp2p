import { withPages, withPeer } from './pages.mjs'
import { isDeepStrictEqual } from 'node:util'

async function scenario ([impl, addr, relay]) {
  const api = await import('/' + impl + '.js')
  const local = { validators: { interop: async (key, value) => { if (value[0] !== 42) throw Error("invalid") } },
    selectors: { interop: () => 0 }, peerInfoMapper: api.passthroughMapper, kBucketSize: 12, alpha: 3, querySelfInterval: 300000,
    reprovide: { interval: 3600000, validity: 172800000, threshold: 86400000 } }
  const node = await api.createLibp2p({
    transports: [api.webSockets(), api.circuitRelayTransport()],
    connectionEncrypters: [api.noise()], streamMuxers: [api.yamux()],
    connectionGater: { denyDialMultiaddr: () => false },
    services: { ping: api.ping(), identify: api.identify(), dht: api.kadDHT({ ...local, clientMode: true, protocol: '/interop/kad/1.0.0' }) }
  })
  try {
    const opts = { signal: AbortSignal.timeout(18000) }
    const identified = new Promise(resolve => node.addEventListener('peer:identify', resolve, { once: true }))
    const c = await node.dial(api.multiaddr(addr), opts)
    if (relay) return [c.direct, typeof c.limits?.bytes, typeof c.limits?.seconds]
    await Promise.race([identified, new Promise((_, reject) => opts.signal.addEventListener('abort', () => reject(opts.signal.reason)))])
    const dht = node.services.dht
    const id = node.peerId
    const key = new Uint8Array([...new TextEncoder().encode('/pk/'), ...id.toMultihash().bytes])
    const cid = id.toCID()
    const results = {}
    for (const [method, ...args] of [['getClosestPeers', id.toMultihash().bytes], ['put', key, api.publicKeyToProtobuf(id.publicKey)], ['get', key], ['provide', cid], ['findProviders', cid]]) {
      const events = results[method] = []
      try {
        for await (const e of dht[method](...args, opts)) {
          events.push([e.name, e.type, e.messageName, e.path, e.from?.equals(c.remotePeer), e.value?.length, e.providers?.length])
        }
      } catch (err) { events.push(err.name) }
    }
    const custom = new TextEncoder().encode('/interop/' + id)
    try {
      await node.contentRouting.put(custom, Uint8Array.of(42), opts)
      results.custom = [(await node.contentRouting.get(custom, opts))[0]]
      await node.contentRouting.put(custom, Uint8Array.of(43), opts).then(() => results.custom.push('accepted'), () => results.custom.push('refused'))
    } catch (e) { results.custom = e.name }
    return results
  } finally { await node.stop() }
}
await withPages(async (browser, open) => {
  async function compare (addr, relay) {
    const pair = []
    for (const impl of ['reference', 'index']) {
      const page = await open()
      try {
        const result = await page.evaluate(scenario, [impl, addr, relay])
        console.log(browser, impl, JSON.stringify(result))
        pair.push(result)
      } finally { await page.close() }
    }
    if (!isDeepStrictEqual(...pair)) {
      console.error('diff', relay ? 'relay' : Object.keys(pair[0]).filter(k => !isDeepStrictEqual(pair[0][k], pair[1][k])))
      process.exitCode = 1
    }
  }
  await withPeer(['--transport', 'ws', '--do', 'kad'], addr => compare(addr, false), 'js')
  await withPeer(['--transport', 'ws', '--do', 'relay'], async relay => {
    const page = await open()
    try {
      const addr = await page.evaluate(async relay => {
        const api = await import('/index.js')
        const node = await api.createLibp2p({ addresses: { listen: [relay + '/p2p-circuit'] },
          connectionGater: { denyDialMultiaddr: () => false }, transports: [api.webSockets(), api.circuitRelayTransport()] })
        return String(node.getMultiaddrs()[0])
      }, relay)
      await compare(addr, true)
    } finally { await page.close() }
  })
})
