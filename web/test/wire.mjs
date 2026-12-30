// What gossipsub's numbers do, seen from outside: peers that speak its protocol by hand and note every frame, once with js-libp2p in
// the page and once with ours. ONLY picks scenarios by name, SHOW prints what was seen.
import { withPages } from './pages.mjs'
import * as js from './reference.js'
import { RPC } from '../node_modules/@libp2p/gossipsub/dist/src/message/rpc.js'
import { lpStream } from '@libp2p/utils'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'

const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
const protocol = '/meshsub/1.2.0'
const idOf = data => createHash('sha256').update(data).digest()
const none = { ihave: [], iwant: [], graft: [], prune: [], idontwant: [] }

async function raw () {
  const node = await js.createLibp2p({
    addresses: { listen: ['/ip4/127.0.0.1/tcp/0/ws'] }, transports: [js.webSockets()], connectionEncrypters: [js.noise()], streamMuxers: [js.yamux()], services: { identify: js.identify() }
  })
  const got = []
  const open = []
  let out
  await node.handle(protocol, async stream => {
    open.push(stream)
    const lp = lpStream(stream)
    try { while (true) got.push({ at: Date.now(), ...RPC.decode(await lp.read()) }) } catch {}
  }, { maxInboundStreams: 5 })
  const peer = {
    node, got,
    addr: String(node.getMultiaddrs()[0]),
    open: () => node.getConnections()[0].newStream(protocol),
    // Not to read isn't enough: js-libp2p's yamux lets the other side send more as soon as data arrives, unless the stream is paused.
    deafen () { for (const stream of open) stream.pause() },
    async send (rpc) {
      out ??= lpStream(await peer.open())
      await out.write(RPC.encode({ subscriptions: [], messages: [], ...rpc, control: { ...none, ...rpc.control } }))
    },
    join: (...topics) => peer.send({ subscriptions: topics.map(topic => ({ subscribe: true, topic })) }),
    say: (topic, ...data) => peer.send({ messages: data.map(data => ({ topic, data })) }),
    all: kind => got.flatMap(rpc => rpc.control?.[kind] ?? []),
    messages: () => got.flatMap(rpc => rpc.messages)
  }
  return peer
}

async function open ([module, addrs, { scores, direct, ...options }, topics]) {
  const api = await import(module)
  const seen = globalThis.seen = { messages: [], beats: 0 }
  if (scores) options.scoreParams = { appSpecificWeight: 1, ...options.scoreParams, appSpecificScore: id => scores[addrs.findIndex(a => a.endsWith(String(id)))] ?? 0 }
  if (direct) options.directPeers = addrs.map(a => ({ id: api.peerIdFromString(a.split('/').at(-1)), addrs: [api.multiaddr(a)] }))
  globalThis.node = await api.createLibp2p({
    connectionGater: { denyDialMultiaddr: () => false }, connectionManager: { reconnectRetries: 0 }, transports: [api.webSockets()], connectionEncrypters: [api.noise()], streamMuxers: [api.yamux()],
    services: { identify: api.identify(), pubsub: api.gossipsub({ globalSignaturePolicy: 'StrictNoSign', heartbeatInterval: 300, floodPublish: false, allowPublishToZeroTopicPeers: true, ...options }) }
  })
  const p = globalThis.p = node.services.pubsub
  globalThis.fails = f => Promise.resolve().then(f).then(() => 'fine', e => e.name)
  globalThis.stats = () => Object.values(p.dumpPeerScoreStats()).map(s => Math.ceil(s.behaviourPenalty - 0.3))
  p.addEventListener('message', ({ detail }) => seen.messages.push(detail.data[0]))
  p.addEventListener('gossipsub:heartbeat', () => seen.beats++)
  for (const t of topics) p.subscribe(t)
  if (!direct) for (const addr of addrs) await node.dial(api.multiaddr(addr), { signal: AbortSignal.timeout(5000) })
}

const small = { D: 1, Dlo: 1, Dhi: 1, Dscore: 1, Dout: 0 }
const bytes = (n, size = 1) => new Uint8Array(size).fill(n)

async function scenarios (page, module) {
  const out = {}
  async function run (name, options, topics, count, test) {
    if (process.env.ONLY && !process.env.ONLY.split(',').includes(name)) return
    const peers = await Promise.all(Array.from({ length: count }, raw))
    try {
      await page.evaluate(open, [module, peers.map(p => p.addr), options, topics])
      await wait(200)
      out[name] = await test(...peers)
    } catch (err) { out[name] = ['ERROR', err.message.split('\n')[0]] } finally {
      await page.evaluate(() => globalThis.node?.stop()).catch(() => {})
      await Promise.all(peers.map(p => p.node.stop()))
    }
  }
  const publish = (topic, ...data) => page.evaluate(async ([topic, data]) => { for (const d of data) await p.publish(topic, Uint8Array.from(d)) }, [topic, data.map(d => [...d])])
  const messages = () => page.evaluate(() => seen.messages)
  const meshed = n => page.waitForFunction(n => p.getMeshPeers('t').length >= n, n, { timeout: 5000 })
  const join = peers => Promise.all(peers.map(p => p.join('t')))

  await run('backoff', { unsubcribeBackoff: 3000, prunePeers: 2 }, ['t'], 1, async a => {
    await a.join('t')
    await meshed(1)
    await page.evaluate(() => p.unsubscribe('t'))
    await wait(200)
    return [a.got[0].subscriptions, a.all('graft'), a.all('prune').map(p => [p.topicID, p.backoff, p.peers.length]), a.got.slice(1).flatMap(r => r.subscriptions)]
  })
  for (const doPX of [true, false]) {
    await run(doPX ? 'exchange' : 'no exchange', { ...small, doPX, prunePeers: 1, pruneBackoff: 7000 }, ['t'], 4, async (...peers) => {
      await join(peers)
      await wait(500)
      for (const p of peers) await p.send({ control: { graft: [{ topicID: 't' }] } })
      await wait(800)
      const prunes = peers.flatMap(p => p.all('prune'))
      return [prunes.length > 0, [...new Set(prunes.map(p => JSON.stringify([p.backoff, p.peers.length])))], await page.evaluate(() => p.getMeshPeers('t').length)]
    })
  }
  for (const [name, options] of [['gossip to one', { Dlazy: 1, gossipFactor: 0, mcacheGossip: 1, mcacheLength: 6 }], ['gossip to a part', { Dlazy: 0, gossipFactor: 0.7, mcacheGossip: 2, mcacheLength: 6 }], ['gossip to all', { Dlazy: 6, gossipFactor: 0, mcacheGossip: 3, mcacheLength: 3 }]]) {
    await run(name, { ...small, ...options, idontwantMinDataSize: 10 }, ['t'], 5, async (...peers) => {
      await join(peers)
      await meshed(1)
      // Right after a heartbeat, so that none falls between the message and the count.
      const since = await page.evaluate(() => seen.beats) + 1
      const beats = n => page.waitForFunction(n => seen.beats >= n, since + n, { timeout: 5000 }).then(() => wait(50))
      await page.waitForFunction(n => seen.beats >= n, since, { timeout: 5000 })
      await publish('t', bytes(1))
      await beats(1)
      const ask = async () => {
        const before = peers.reduce((n, p) => n + p.messages().length, 0)
        const p = peers.find(p => !p.messages().length)
        await p.send({ control: { iwant: [{ messageIDs: [idOf(bytes(1))] }] } })
        await wait(150)
        return peers.reduce((n, p) => n + p.messages().length, 0) - before
      }
      const early = await ask()
      await beats(options.mcacheLength - 1)
      const last = await ask()
      await beats(options.mcacheLength)
      return [peers.reduce((n, p) => n + p.all('ihave').filter(h => h.messageIDs.length).length, 0), early, last, await ask()]
    })
  }
  await run('seen', { seenTTL: 500 }, ['t'], 1, async a => {
    await a.join('t')
    await a.say('t', bytes(1))
    await a.say('t', bytes(1))
    await wait(1500)
    await a.say('t', bytes(1))
    await wait(200)
    return messages()
  })
  await run('not wanted', { idontwantMinDataSize: 100, idontwantMaxMessages: 1 }, ['t'], 2, async (a, b) => {
    await join([a, b])
    await meshed(2)
    await a.say('t', bytes(1, 150))
    await a.say('t', bytes(2, 50))
    await wait(200)
    const told = b.all('idontwant').map(x => x.messageIDs.length)
    await b.send({ control: { idontwant: [{ messageIDs: [idOf(bytes(3)), idOf(bytes(4))] }] } })
    await wait(100)
    await a.say('t', bytes(3), bytes(4), bytes(5))
    await wait(200)
    return [told, b.messages().map(m => m.data[0])]
  })
  const topics = Array.from({ length: 5 }, (_, i) => 'topic' + i)
  const ids = names => names.map(idOf)
  // The first frame is within the limit and the second isn't. A third shows whether the stream is still there.
  const frames = {
    maxSubscriptions: n => ({ subscriptions: topics.slice(0, n).map(topic => ({ subscribe: true, topic })) }),
    maxMessages: n => ({ messages: Array.from({ length: n }, (_, i) => ({ topic: 't', data: bytes(10 * n + i) })) }),
    maxIhaveMessageIDs: n => ({ control: { ihave: [{ topicID: 't', messageIDs: ids(['a', 'b', 'c'].slice(0, n)) }] } }),
    maxIwantMessageIDs: n => ({ control: { iwant: [{ messageIDs: ids(['a', 'b', 'c'].slice(0, n)) }] } }),
    maxIdontwantMessageIDs: n => ({ control: { idontwant: [{ messageIDs: ids(['a', 'b', 'c'].slice(0, n)) }] } }),
    maxControlMessages: n => ({ control: { graft: Array.from({ length: n }, (_, i) => ({ topicID: 'none' + i })) } }),
    maxPeerInfos: n => ({ control: { prune: [{ topicID: 't', backoff: 1, peers: Array.from({ length: n }, () => ({ peerID: new Uint8Array(4) })) }] } })
  }
  for (const [limit, make] of Object.entries(frames)) {
    await run(limit, { decodeRpcLimits: { [limit]: 2 } }, ['t', ...topics], 1, async a => {
      await a.join('t')
      const seen = []
      for (const n of [2, 3]) {
        await a.send(make(n)).catch(() => {})
        await wait(200)
        await a.say('t', bytes(n)).catch(() => {})
        await wait(300)
        // js-libp2p gives the messages of one frame in any order, ours has to keep it.
        const got = await messages()
        const sorted = [...got].sort((a, b) => b - a)
        if (module === '/index.js' && limit === 'maxMessages') assert.deepEqual(got, [20, 21, 2, 3].slice(0, n + 1))
        seen.push([sorted, a.all('iwant').flatMap(x => x.messageIDs).length, await page.evaluate(topics => topics.map(t => p.getSubscribers(t).length), topics)])
      }
      return seen
    })
  }
  await run('frame size', { maxInboundDataLength: 1000 }, ['t'], 1, async a => {
    await a.join('t')
    await a.say('t', bytes(1, 500))
    await a.say('t', bytes(2, 2000))
    await wait(300)
    return messages()
  })
  await run('topic bytes', { maxTopicBytesPerPeer: 2500 }, topics, 1, async a => {
    await a.join(...topics)
    await wait(200)
    return page.evaluate(topics => topics.map(t => p.getSubscribers(t).length), topics)
  })
  for (const [name, fanoutTTL] of [['fanout kept', 60000], ['fanout forgotten', 1]]) {
    await run(name, { ...small, fanoutTTL, heartbeatInterval: 100 }, [], 4, async (...peers) => {
      await join(peers)
      await wait(100)
      for (let i = 0; i < 20; i++) { await publish('t', bytes(i)); await wait(120) }
      return [peers.reduce((n, p) => n + p.messages().length, 0), peers.filter(p => p.messages().length).length > 1]
    })
  }
  for (const [name, graftFloodThreshold] of [['regraft early', 10000], ['regraft', 0]]) {
    await run(name, { graftFloodThreshold, pruneBackoff: 10000, scoreParams: { decayInterval: 60000 } }, ['t'], 1, async a => {
      await a.join('t')
      await meshed(1)
      await a.send({ control: { prune: [{ topicID: 't', backoff: 10, peers: [] }] } })
      await a.send({ control: { graft: [{ topicID: 't' }] } })
      await wait(200)
      return [await page.evaluate(() => [stats(), p.getMeshPeers('t').length]), a.all('prune').map(p => p.backoff)]
    })
  }
  await run('broken promise', { gossipsubIWantFollowupMs: 200, scoreParams: { decayInterval: 60000 } }, ['t'], 1, async a => {
    await a.join('t')
    await meshed(1)
    await a.send({ control: { ihave: [{ topicID: 't', messageIDs: [idOf('never')] }] } })
    await wait(1000)
    return [a.all('iwant').length, await page.evaluate(() => stats())]
  })
  await run('direct', { direct: true, directConnectTicks: 3 }, ['t'], 1, async a => {
    await wait(1500)
    const first = a.node.getConnections().length
    await a.join('t')
    await wait(500)
    await a.send({ control: { graft: [{ topicID: 't' }] } })
    await publish('t', bytes(1))
    await wait(200)
    const seen = [first, a.all('graft').length, a.all('prune').length, a.messages().length, await page.evaluate(() => p.getMeshPeers('t').length)]
    await a.node.getConnections()[0].close()
    await wait(200)
    await wait(1800)
    return [...seen, a.node.getConnections().length]
  })
  await run('streams in', { maxInboundStreams: 1 }, ['t'], 1, async a => {
    await a.join('t')
    await wait(200)
    const more = await a.open().catch(() => null)
    await wait(200)
    return [more === null || more.status !== 'open', a.got.length > 0]
  })
  // The peer stops reading, so what it can't take yet waits in the page.
  for (const [name, options] of [['deaf peer', {}], ['deaf peer and short buffer', { maxOutboundBufferSize: 100000 }]]) {
    await run(name, options, ['t'], 1, async a => {
      await a.join('t')
      await wait(700)
      a.deafen()
      return page.evaluate(async () => {
        const reached = []
        for (let i = 0; i < 12; i++) reached.push(await p.publish('t', new Uint8Array(100000).fill(i)).then(r => r.recipients.length, e => e.name))
        // How much is on its way when it's full is up to the muxer, and differs between runs of js-libp2p.
        return [reached.slice(0, 3), reached.slice(8), node.getConnections().length]
      })
    })
  }
  await run('streams out', { maxOutboundStreams: 1 }, ['t'], 1, async a => { await wait(500); return a.got.length })
  await run('graylist', { scores: [-100, 0], scoreThresholds: { graylistThreshold: -90, publishThreshold: -60, gossipThreshold: -20 } }, ['t'], 2, async (a, b) => {
    await wait(600)
    await Promise.all([a, b].map(p => p.join('t').then(() => p.say('t', bytes(p === a ? 1 : 2)))))
    await wait(300)
    return [await messages(), a.messages().length]
  })
  await run('gossip threshold', { scores: [-30], scoreThresholds: { graylistThreshold: -90, publishThreshold: -60, gossipThreshold: -20 } }, ['t'], 1, async a => {
    await wait(600)
    await a.join('t')
    await a.say('t', bytes(1))
    await a.send({ control: { ihave: [{ topicID: 't', messageIDs: [idOf('a')] }] } })
    await wait(600)
    return [await messages(), a.all('iwant').length, await page.evaluate(() => p.getMeshPeers('t').length)]
  })
  for (const opportunisticGraftTicks of [2, 1000]) {
    await run(opportunisticGraftTicks === 2 ? 'opportunistic' : 'not opportunistic', { ...small, D: 2, Dlo: 2, Dhi: 6, scores: [1, 1, 50, 60], opportunisticGraftTicks, opportunisticGraftPeers: 1, scoreThresholds: { opportunisticGraftThreshold: 20 } }, ['t'], 4, async (a, b, c, d) => {
      await join([a, b])
      await meshed(2)
      await join([c, d])
      await wait(1500)
      return page.evaluate(() => p.getMeshPeers('t').length > 2)
    })
  }
  await run('heartbeat', { heartbeatInterval: 200 }, [], 0, async () => {
    const before = await page.evaluate(() => seen.beats)
    await wait(1500)
    const n = await page.evaluate(() => seen.beats) - before
    return n >= 6 && n <= 9
  })
  await run('own messages', { emitSelf: true, ignoreDuplicatePublishError: true }, ['t'], 0, () => page.evaluate(async () => {
    const sent = [await p.publish('t', Uint8Array.of(1)), await p.publish('t', Uint8Array.of(1))]
    return [sent.map(x => x.recipients.length), seen.messages]
  }))
  await run('others only', { emitSelf: false, allowPublishToZeroTopicPeers: false }, ['t'], 1, async a => {
    const alone = await page.evaluate(() => fails(() => p.publish('t', Uint8Array.of(1))))
    await a.join('t')
    await meshed(1)
    return [alone, await page.evaluate(async () => [(await p.publish('t', Uint8Array.of(2))).recipients.length, await fails(() => p.publish('t', Uint8Array.of(2))), seen.messages])]
  })
  await run('signed', { globalSignaturePolicy: 'StrictSign' }, ['t'], 1, async a => {
    await a.join('t')
    await meshed(1)
    await a.say('t', bytes(1))
    await publish('t', bytes(2))
    await wait(300)
    return [await messages(), a.messages().map(m => [m.from?.length, m.seqno?.length, m.signature?.length]), await page.evaluate(() => p.globalSignaturePolicy)]
  })
  await run('quiet client', { canRelayMessage: false, messageProcessingConcurrency: 1 }, ['t'], 2, async (a, b) => {
    await join([a, b])
    await meshed(2)
    await a.say('t', bytes(1), bytes(2))
    await wait(300)
    return [await messages(), b.messages().length]
  })
  return out
}

let bad = 0
await withPages(async (browser, open) => {
  const [a, b] = await Promise.all([scenarios(await open(), '/reference.js'), scenarios(await open(), '/index.js')])
  for (const name of Object.keys(a)) {
    const same = isDeepStrictEqual(a[name], b[name]) && a[name][0] !== 'ERROR'
    if (!same) bad++
    console.log(browser, name, same ? 'same' : 'DIFFERENT', same && !process.env.SHOW ? '' : '\n  js   ' + JSON.stringify(a[name]) + '\n  ours ' + JSON.stringify(b[name]))
  }
})
assert.equal(bad, 0)
