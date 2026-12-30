import { withPages } from './pages.mjs'
import { createLibp2p, identify, gossipsub, webSockets, noise, yamux } from './reference.js'
import assert from 'node:assert/strict'
import { setTimeout as sleep } from 'node:timers/promises'

async function server () {
  const node = await createLibp2p({
    addresses: { listen: ['/ip4/127.0.0.1/tcp/0/ws'] }, transports: [webSockets()],
    connectionEncrypters: [noise()], streamMuxers: [yamux()],
    services: { identify: identify(), pubsub: gossipsub({ msgIdFn: m => m.data }) }
  })
  node.services.pubsub.subscribe('check')
  return node
}
await withPages(async (name, open) => {
  const page = await open()
  const a = await server()
  const b = await server()
  try {
    const seen = []
    b.services.pubsub.addEventListener('message', e => seen.push(e.detail.data[0]))
    await page.evaluate(async addrs => {
      const api = await import('/index.js')
      const node = globalThis.node = await api.createLibp2p({
        connectionGater: { denyDialMultiaddr: () => false }, transports: [api.webSockets()],
        services: { identify: api.identify(), pubsub: api.gossipsub({
          msgIdFn: async m => m.data, heartbeatInterval: 250,
          scoreParams: { topics: { check: { timeInMeshWeight: 0, firstMessageDeliveriesWeight: 0,
            meshMessageDeliveriesWeight: 0, invalidMessageDeliveriesWeight: -5, invalidMessageDeliveriesDecay: 0.99 } } }
        }) }
      })
      const p = node.services.pubsub
      globalThis.local = []
      globalThis.judged = []
      globalThis.changes = []
      p.addEventListener('subscription-change', e => changes.push(e.detail.subscriptions[0].subscribe))
      p.addEventListener('gossipsub:message', e => local.push(e.detail.msg.data[0]))
      p.topicValidators.set('check', (peer, msg) => {
        const value = msg.data[0]
        judged.push(value)
        return value === 1 ? 'ignore' : Promise.resolve(value === 2 ? 'reject' : 'accept')
      })
      p.subscribe('check')
      for (const addr of addrs) await node.dial(api.multiaddr(addr), { signal: AbortSignal.timeout(5000) })
    }, [a, b].map(n => String(n.getMultiaddrs()[0])))
    await page.waitForFunction(() => node.services.pubsub.getMeshPeers('check').length === 2)
    for (let n = 1; n <= 3; n++) {
      await a.services.pubsub.publish('check', Uint8Array.of(n))
      await page.waitForFunction(n => judged.includes(n), n)
      await sleep(100)
      const score = await page.evaluate(peer => node.services.pubsub.getScore(peer), String(a.peerId))
      if (n === 1) assert.equal(score, 0)
      if (n === 2) assert.ok(score < 0, String(score))
    }
    for (let i = 0; !seen.length && i < 50; i++) await sleep(50)
    assert.deepEqual(seen, [3])
    assert.deepEqual(await page.evaluate(() => [local, changes, node.services.pubsub.getSubscribers('check').length]), [[3], [true, true], 2])
    console.log(name, 'ignore/reject/accept, score and forwarding PASS')
  } finally { await page.close(); await Promise.all([a.stop(), b.stop()]) }
})
