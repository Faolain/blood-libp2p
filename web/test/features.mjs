import { withPages, withPeer } from './pages.mjs'
import { isDeepStrictEqual } from 'node:util'

async function scenario ([module, addr]) {
  const api = await import(module)
  const results = {}
  async function sample (name, run) {
    try { results[name] = await run() } catch (err) { results[name] = [err.name, err.message] }
  }
  for (const globalSignaturePolicy of ['StrictSign', 'StrictNoSign']) {
    await sample(globalSignaturePolicy, async () => {
      let calls = 0
      const node = await api.createLibp2p({ services: { identify: api.identify(), pubsub: api.gossipsub({
        globalSignaturePolicy, emitSelf: true, floodPublish: false, doPX: true, directPeers: [],
        heartbeatInterval: 800, D: 6, Dlo: 4, Dhi: 10, Dscore: 4, Dout: 2, Dlazy: 6,
        msgIdFn: async msg => { calls++; return msg.data.slice() }
      }) } })
      try {
        const p = node.services.pubsub
        const events = []
        p.topicValidators.set('local', () => 'accept')
        p.subscribe('local')
        p.addEventListener('message', e => events.push([e.type, e.detail.type, e.detail.topic, e.detail.data[0], typeof e.detail.sequenceNumber]))
        p.addEventListener('gossipsub:message', ({ detail: d }) => events.push([d.msgId, d.propagationSource.equals(node.peerId), d.msg.type]))
        const publish = () => p.publish('local', Uint8Array.of(23))
        const first = await publish()
        const duplicate = await publish().then(() => false, e => e.message)
        return [calls, events, first.recipients.map(x => x.equals(node.peerId)), duplicate, p.getTopics(), p.getMeshPeers('local'), p.getSubscribers('local'), p.getPeers()]
      } finally { await node.stop() }
    })
  }
  await sample('empty', async () => {
    const node = await api.createLibp2p({ services: { identify: api.identify(), pubsub: api.gossipsub() } })
    try {
      const p = node.services.pubsub
      const err = await p.publish('empty', Uint8Array.of(1)).then(() => null, e => e.message)
      return [err, (await p.publish('empty', Uint8Array.of(2), { allowPublishToZeroTopicPeers: true })).recipients.length]
    } finally { await node.stop() }
  })
  await sample('gater', async () => {
    const calls = []
    const hooks = ['denyDialPeer', 'denyDialMultiaddr', 'denyOutboundConnection', 'denyOutboundEncryptedConnection', 'denyOutboundUpgradedConnection']
    const node = await api.createLibp2p({
      transports: [api.webSockets()], connectionEncrypters: [api.noise()], streamMuxers: [api.yamux()],
      connectionManager: { maxConnections: 100, maxParallelDials: 50, maxPeerAddrsToDial: 25, inboundUpgradeTimeout: 10000, reconnectRetries: 2, reconnectRetryInterval: 500 },
      connectionGater: Object.fromEntries(hooks.map(h => [h, async () => { calls.push(h); return false }]))
    })
    try {
      await node.dial(api.multiaddr(addr), { signal: AbortSignal.timeout(5000) })
      return calls
    } finally { await node.stop() }
  })
  await sample('gate-refusal', async () => {
    const refusals = []
    for (const key of ['denyOutboundConnection', 'denyOutboundEncryptedConnection', 'denyOutboundUpgradedConnection']) {
      let called = false
      const node = await api.createLibp2p({
        transports: [api.webSockets()], connectionEncrypters: [api.noise()], streamMuxers: [api.yamux()],
        connectionGater: { denyDialMultiaddr: () => false, [key]: async (id, conn) => {
          await Promise.resolve()
          called = addr.endsWith(String(id)) && !!conn.remoteAddr
          return true
        } }
      })
      try {
        const refused = await node.dial(api.multiaddr(addr), { signal: AbortSignal.timeout(5000) }).then(() => false, () => true)
        refusals.push([called, refused, node.getConnections().length])
      } finally { await node.stop() }
    }
    return refusals
  })
  await sample('keep-alive', async () => {
    const node = await api.createLibp2p({
      transports: [api.webSockets()], connectionEncrypters: [api.noise()], streamMuxers: [api.yamux()],
      connectionGater: { denyDialMultiaddr: () => false },
      connectionManager: { reconnectRetryInterval: 100, reconnectRetries: 2 }
    })
    try {
      const target = api.multiaddr(addr)
      const c = await node.dial(target, { signal: AbortSignal.timeout(5000) })
      await node.peerStore.merge(c.remotePeer, { multiaddrs: [target], tags: { 'keep-alive-probe': { value: 1 } } })
      const next = new Promise(resolve => node.addEventListener('connection:open', event => resolve(event.detail.remotePeer.equals(c.remotePeer)), { once: true }))
      await c.close()
      return await Promise.race([next, new Promise(resolve => setTimeout(() => resolve(false), 4000))])
    } finally { await node.stop() }
  })
  await sample('dnsaddr', async () => {
    const calls = []
    const node = await api.createLibp2p({
      transports: [api.webSockets()], connectionEncrypters: [api.noise()], streamMuxers: [api.yamux()],
      connectionGater: { denyDialMultiaddr: () => false },
      dns: { query: async name => {
        calls.push(name)
        return { Answer: [{ type: 16, data: 'dnsaddr=' + addr }] }
      } }
    })
    try {
      const c = await node.dial(api.multiaddr('/dnsaddr/example.test/p2p/' + addr.split('/').at(-1)), { signal: AbortSignal.timeout(5000) })
      return [calls, addr.endsWith(String(c.remotePeer))]
    } finally { await node.stop() }
  })
  return results
}
await withPages(async (name, open) => {
  const samples = []
  for (const module of ['/reference.js', '/index.js']) {
    const page = await open()
    try {
      let result
      await withPeer(['--transport', 'ws', '--do', 'echo'], async addr => { result = await page.evaluate(scenario, [module, addr]) })
      console.log(name, module, JSON.stringify(result))
      samples.push(result)
    } finally { await page.close() }
  }
  const diff = Object.keys(samples[0]).filter(key => !isDeepStrictEqual(samples[0][key], samples[1][key]))
  if (diff.length) { console.error('diff', diff); process.exitCode = 1 }
})
