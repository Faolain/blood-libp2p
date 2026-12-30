// The options, events and inspection of pubsub: the same page against js-libp2p peers, once with js-libp2p in the page
// and once with ours. What the two pages see has to be equal.
import { withPages } from './pages.mjs'
import * as js from './reference.js'
import assert from 'node:assert/strict'
import { isDeepStrictEqual } from 'node:util'
import { setTimeout as sleep } from 'node:timers/promises'

const flip = { inboundTransform: (topic, data) => data[0] === 9 ? (() => { throw Error('no') })() : data.map(x => x ^ 255), outboundTransform: (topic, data) => data.map(x => x ^ 255) }

async function server (options = {}) {
  const node = await js.createLibp2p({
    addresses: { listen: ['/ip4/127.0.0.1/tcp/0/ws'] }, transports: [js.webSockets()], connectionEncrypters: [js.noise()], streamMuxers: [js.yamux()],
    services: { identify: js.identify(), pubsub: js.gossipsub({ allowPublishToZeroTopicPeers: true, heartbeatInterval: 300, ...options }) }
  })
  node.seen = []
  node.services.pubsub.addEventListener('message', e => node.seen.push([e.detail.topic, e.detail.data.length, e.detail.data[0]]))
  return node
}
const until = async (check, what) => {
  for (let i = 0; i < 100; i++) {
    if (await check()) return
    await sleep(50)
  }
  throw Error('timeout: ' + what)
}

// In the page. `keys` name what to build, as functions can't be passed in.
async function open ([module, addrs, want, topics]) {
  const api = globalThis.api = await import(module)
  const log = globalThis.log = { events: [], ids: 0, fast: 0, app: [], validated: [], order: [] }
  const make = {
    ids: { msgIdFn: m => { log.ids++; return m.data.slice(0, 1) }, msgIdToStrFn: id => 'id-' + id.join('.'), fastMsgIdFn: m => { log.fast++; return m.data[0] } },
    transform: { dataTransform: { inboundTransform: (topic, data) => { if (data[0] === 9) throw Error('no'); return data.map(x => x ^ 255) }, outboundTransform: (topic, data) => data.map(x => x ^ 255) } },
    app: { scoreParams: { appSpecificWeight: 2, appSpecificScore: peer => { log.app.push(typeof peer); return 21 }, IPColocationFactorWhitelist: new Set(['127.0.0.1']), topics: { t: { topicWeight: 1 } } } },
    allowed: { allowedTopics: ['t'] }, async: { asyncValidation: true, msgIdToStrFn: id => 'x' + id.join('.') }, untagged: { tagMeshPeers: false },
    turns: { awaitRpcHandler: true, awaitRpcMessageHandler: true }, quiet: { floodPublish: false, D: 1, Dlo: 1, Dhi: 2, Dout: 0, Dscore: 1 },
    many: { fallbackToFloodsub: true, floodPublish: true, batchPublish: true, canRelayMessage: true, messageProcessingConcurrency: 10, maxInboundStreams: 5, maxOutboundStreams: 5,
      runOnLimitedConnection: false, maxOutboundBufferSize: 4194304, maxInboundDataLength: 4194304, maxTopicBytesPerPeer: 1048576, idontwantMinDataSize: 512, idontwantMaxMessages: 512,
      gossipFactor: 0.25, prunePeers: 16, pruneBackoff: 60000, unsubcribeBackoff: 10000, graftFloodThreshold: 10000, opportunisticGraftPeers: 2, opportunisticGraftTicks: 60,
      directConnectTicks: 300, fanoutTTL: 60000, seenTTL: 120000, mcacheLength: 5, mcacheGossip: 3, gossipsubIWantFollowupMs: 3000, debugName: 'my:pubsub', metricsRegister: null,
      decodeRpcLimits: { maxSubscriptions: 100, maxMessages: 100, maxIhaveMessageIDs: 100, maxIwantMessageIDs: 100, maxIdontwantMessageIDs: 100, maxControlMessages: 100, maxPeerInfos: 16 } }
  }
  const crypto = want.includes('carried') ? (await import('/plugins.js')).pureJsCrypto : undefined
  const node = globalThis.node = await api.createLibp2p({
    connectionGater: { denyDialMultiaddr: () => false }, transports: [api.webSockets()], connectionEncrypters: [api.noise({ crypto })], streamMuxers: [api.yamux()],
    services: { identify: api.identify(), pubsub: api.gossipsub({ heartbeatInterval: 300, ...Object.assign({}, ...want.map(k => make[k])) }) }
  })
  const p = globalThis.p = node.services.pubsub
  p.addEventListener('gossipsub:heartbeat', e => { log.beats = (log.beats ?? 0) + 1; log.beat = [e.type, e.detail] })
  for (const type of ['graft', 'prune']) p.addEventListener('gossipsub:' + type, ({ detail: d }) => log.events.push([type, Object.keys(d).sort(), typeof d.peerId, d.topic, d.direction]))
  p.addEventListener('subscription-change', ({ detail: d }) => log.events.push(['change', d.subscriptions]))
  p.addEventListener('gossipsub:message', ({ detail: d }) => log.events.push(['message', want.includes('async') ? d.msgId.length > 1 : want.includes('ids') ? d.msgId : typeof d.msgId, d.msg.topic, d.msg.data[0]]))
  for (const t of topics) p.subscribe(t)
  for (const addr of addrs) await node.dial(api.multiaddr(addr), { signal: AbortSignal.timeout(5000) })
}

// With `carried`, the page carries the connections, because of an encryption of its own, and our swarm only has the router.
async function scenarios (page, module, carried) {
  const out = {}
  async function run (name, want, topics, servers, test) {
    const nodes = []
    for (const s of servers) {
      const n = await server(s)
      for (const t of s.topics ?? ['t']) n.services.pubsub.subscribe(t)
      nodes.push(n)
    }
    if (name === 'mesh') await sleep(300)
    try {
      await page.evaluate(open, [module, nodes.map(n => String(n.getMultiaddrs()[0])), carried ? [...want, 'carried'] : want, topics])
      out[name] = await test(nodes)
    } catch (err) { out[name] = ['ERROR', err.message.split('\n')[0]] } finally {
      await page.evaluate(() => globalThis.node?.stop()).catch(() => {})
      await Promise.all(nodes.map(n => n.stop()))
    }
  }
  const meshed = n => page.waitForFunction(n => p.getMeshPeers('t').length >= n, n, { timeout: 8000 })
  const tags = node => page.evaluate(async id => {
    const peer = node.getPeers().find(x => String(x) === id)
    return peer ? [...(await node.peerStore.get(peer)).tags].map(([k, v]) => [k, v.value]) : null
  }, String(node.peerId))

  // js-libp2p grafts when it hears of a subscription, below Dlo. With 0 at the peer, it is always the page that grafts.
  await run('mesh', ['many'], ['t'], [{ topics: ['t', 'u'], heartbeatInterval: 3600000, Dlo: 0 }], async ([a]) => {
    await meshed(1)
    const tagged = await tags(a)
    await page.waitForFunction(() => log.beats > 2)
    const stats = await page.evaluate(() => Object.values(p.dumpPeerScoreStats()).map(s => [Object.keys(s).sort(), s.connected, s.expire, s.behaviourPenalty, [...s.knownIPs], s.topics]))
    a.services.pubsub.unsubscribe('t')
    await page.waitForFunction(() => p.getMeshPeers('t').length === 0)
    await sleep(100)
    // A PRUNE may come before or after the change of topics.
    const events = await page.evaluate(() => log.events)
    return [events.map(JSON.stringify).sort(), await page.evaluate(() => [log.beat, p.protocols, typeof p.isStarted === 'function' && p.isStarted()]), tagged, await tags(a), stats]
  })
  await run('untagged', ['untagged'], ['t'], [{}], async ([a]) => { await meshed(1); await sleep(100); return tags(a) })
  await run('ids', ['ids'], ['t'], [{ msgIdFn: m => m.data.slice(0, 1) }, { msgIdFn: m => m.data.slice(0, 1) }], async ([a, b]) => {
    await meshed(2)
    await a.services.pubsub.publish('t', Uint8Array.of(5))
    await until(() => b.seen.length, 'forwarded')
    // The same fast ID with other content
    await b.services.pubsub.publish('t', Uint8Array.of(5, 6)).catch(() => {})
    await sleep(300)
    const used = await page.evaluate(() => [log.ids, log.fast > 0, log.events.filter(e => e[0] === 'message')])
    const sent = await page.evaluate(async () => (await p.publish('t', Uint8Array.of(7))).recipients.length)
    await until(() => a.seen.length > 0 && b.seen.length > 1, 'published')
    return [used, sent]
  })
  await run('transform', ['transform', 'app'], ['t'], [{ dataTransform: flip }], async ([a]) => {
    await meshed(1)
    await a.services.pubsub.publish('t', Uint8Array.of(1))
    await page.waitForFunction(() => log.events.some(e => e[0] === 'message'))
    await page.evaluate(async () => { await p.publish('t', Uint8Array.of(77)) })
    await until(() => a.seen.length, 'published')
    // One that our transform can't take: 246 becomes 9.
    await a.services.pubsub.publish('t', Uint8Array.of(246))
    await sleep(300)
    return [a.seen, await page.evaluate(() => [log.events.filter(e => e[0] === 'message'), Object.values(p.dumpPeerScoreStats())[0].topics.t.invalidMessageDeliveries > 0])]
  })
  await run('app', ['app'], ['t'], [{}], async ([a]) => {
    await meshed(1)
    await page.waitForFunction(() => log.beats > 1)
    return page.evaluate(id => [Math.floor(p.getScore(id)) >= 42, Math.floor(p.getScore(id)) < 60, [...new Set(log.app)]], String(a.peerId))
  })
  await run('allowed', ['allowed'], ['t', 'u'], [{ topics: ['t', 'u'] }], async ([a]) => {
    await meshed(1)
    await a.services.pubsub.publish('u', Uint8Array.of(2))
    await a.services.pubsub.publish('t', Uint8Array.of(3))
    await page.waitForFunction(() => log.events.some(e => e[0] === 'message'))
    await sleep(200)
    return page.evaluate(() => [p.getSubscribers('t').length, p.getSubscribers('u').length, log.events.filter(e => e[0] === 'change' || e[0] === 'message')])
  })
  await run('async', ['async'], ['t'], [{}, {}], async ([a, b]) => {
    await meshed(2)
    await page.evaluate(() => p.addEventListener('gossipsub:message', ({ detail: d }) => { log.last = [d.msgId, String(d.propagationSource)] }))
    const got = []
    for (const verdict of ['accept', 'ignore', 'reject']) {
      await page.evaluate(() => { log.last = null })
      const before = b.seen.length
      await a.services.pubsub.publish('t', Uint8Array.of(got.length + 1))
      await page.waitForFunction(() => log.last)
      await sleep(300)
      const early = b.seen.length - before
      await page.evaluate(v => p.reportMessageValidationResult(...log.last, v), verdict)
      await sleep(300)
      got.push([verdict, early, b.seen.length - before])
    }
    return got
  })
  await run('turns', ['turns'], ['t'], [{}], async ([a]) => {
    await meshed(1)
    await page.evaluate(() => p.topicValidators.set('t', async (peer, msg) => {
      const n = msg.data[0]
      log.order.push('in' + n)
      await new Promise(resolve => setTimeout(resolve, n === 1 ? 200 : 10))
      log.order.push('out' + n)
      return 'accept'
    }))
    await Promise.all([1, 2, 3].map(n => a.services.pubsub.publish('t', Uint8Array.of(n))))
    await page.waitForFunction(() => log.order.length === 6)
    return page.evaluate(() => log.order)
  })
  await run('flood', ['quiet'], ['t'], [{}, {}, {}], async nodes => {
    await page.waitForFunction(() => p.getSubscribers('t').length === 3)
    await sleep(700)
    return page.evaluate(async () => {
      const size = p.getMeshPeers('t').length
      const sent = async opts => (await p.publish('t', crypto.getRandomValues(new Uint8Array(8)), opts)).recipients.length
      return [(await sent()) === size, await sent({ floodPublish: true }), (await sent({ floodPublish: false })) === size, await sent({ floodPublish: true, batchPublish: true })]
    })
  })
  // More at once than our module holds while the page names them
  await run('at once', ['ids'], ['t'], [{ msgIdFn: m => m.data.slice(0, 1) }], async ([a]) => {
    await meshed(1)
    const sent = await page.evaluate(() => Promise.all(Array.from({ length: 200 }, (_, i) => p.publish('t', Uint8Array.of(i)).then(r => r.recipients.length, e => e.message))))
    await until(() => a.seen.length === 200, 'all arrived')
    return [[...new Set(sent)], a.seen.map(s => s[2]).sort((x, y) => x - y)]
  })
  await run('large', [], ['t'], [{}], async ([a]) => {
    await meshed(1)
    await page.evaluate(async () => { await p.publish('t', new Uint8Array(3000000).fill(4)) })
    await until(() => a.seen.length, 'large message out')
    await a.services.pubsub.publish('t', new Uint8Array(3000000).fill(5))
    await page.waitForFunction(() => log.events.some(e => e[0] === 'message'))
    return [a.seen, await page.evaluate(() => log.events.filter(e => e[0] === 'message').map(e => e[3]))]
  })
  // From one peer to the other through the page. Then one leaves and comes back.
  await run('back', ['ids'], ['t'], [{ msgIdFn: m => m.data.slice(0, 1) }, { msgIdFn: m => m.data.slice(0, 1) }], async ([a, b]) => {
    await meshed(2)
    await a.services.pubsub.publish('t', Uint8Array.of(5))
    await until(() => b.seen.length, 'forwarded')
    const sent = await page.evaluate(async () => [(await p.publish('t', Uint8Array.of(7))).recipients.length, p.getPeers().length, p.getSubscribers('t').length, node.getConnections().map(c => c.status)])
    await until(() => a.seen.length > 0 && b.seen.length > 1, 'published')
    const [conn] = b.getConnections()
    await conn.close()
    await page.waitForFunction(() => p.getPeers().length === 1 && p.getMeshPeers('t').length === 1)
    const alone = await page.evaluate(async addr => {
      const left = (await p.publish('t', Uint8Array.of(8))).recipients.length
      await node.dial(api.multiaddr(addr), { signal: AbortSignal.timeout(5000) })
      return left
    }, String(b.getMultiaddrs()[0]))
    await page.waitForFunction(() => p.getSubscribers('t').length === 2, null, { timeout: 8000 })
    // Until it has heard of the page's subscription as well, it would publish to nobody.
    await until(() => b.services.pubsub.getSubscribers('t').length === 1, 'the page at the peer')
    await b.services.pubsub.publish('t', Uint8Array.of(9)).catch(() => {})
    await until(() => a.seen.some(s => s[2] === 9), 'through the page again')
    a.services.pubsub.unsubscribe('t')
    await page.waitForFunction(() => p.getSubscribers('t').length === 1)
    return [sent, alone, a.seen, b.seen, await page.evaluate(() => log.events.filter(e => e[0] === 'message').map(e => e[3]))]
  })
  return out
}

// Refusals and defaults, without a network
async function refusals (module) {
  const api = await import(module)
  const out = {}
  const cases = {
    cap: { scoreParams: { topicScoreCap: -1 } }, decay: { scoreParams: { decayInterval: 10 } }, zero: { scoreParams: { decayToZero: 2 } }, app: { scoreParams: { appSpecificScore: null } },
    topic: { scoreParams: { topics: { t: { topicWeight: -1 } } } }, behaviour: { scoreParams: { behaviourPenaltyWeight: 1 } }, small: { D: 2 }, one: { D: 1, Dlo: 1, Dhi: 1 },
    none: { fallbackToFloodsub: false }, plain: {}
  }
  for (const [name, options] of Object.entries(cases)) {
    try {
      const node = await api.createLibp2p({ services: { identify: api.identify(), pubsub: api.gossipsub(options) } })
      out[name] = node.services.pubsub.protocols
      await node.stop()
    } catch (err) { out[name] = err.name }
  }
  out.alone = await api.createLibp2p({ services: { pubsub: api.gossipsub() } }).then(() => 'started', err => err.name)
  return out
}

const only = process.env.ONLY
await withPages(async (name, openPage) => {
  const seen = []
  for (const module of ['/reference.js', '/index.js']) {
    const page = await openPage()
    const carried = async () => Object.fromEntries(Object.entries(await scenarios(page, module, true)).map(([name, x]) => [name + ' carried', x]))
    try { seen.push({ ...await scenarios(page, module), ...await carried(), refusals: await page.evaluate(refusals, module) }) } finally { await page.close() }
  }
  for (const key of Object.keys(seen[0])) {
    if (only && !only.split(',').includes(key)) continue
    const same = isDeepStrictEqual(seen[0][key], seen[1][key])
    console.log(name, key, same ? 'same' : 'DIFFERS', same ? '' : '\n  js   ' + JSON.stringify(seen[0][key]) + '\n  ours ' + JSON.stringify(seen[1][key]))
    if (!same || seen[0][key]?.[0] === 'ERROR') process.exitCode = 1
  }
  assert.ok(Object.keys(seen[0]).length > 10)
})
