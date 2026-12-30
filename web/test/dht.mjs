// The DHT with all its options: the same page against js-libp2p servers, once with js-libp2p in the page and once with ours. What the
// two pages see, and what the servers see of them, has to be equal.
import { met, withPages } from './pages.mjs'
import * as js from './reference.js'
import { Message, MessageType } from '../node_modules/@libp2p/kad-dht/dist/src/message/dht.js'
import { Libp2pRecord } from '@libp2p/record'
import { lpStream } from '@libp2p/utils'
import assert from 'node:assert/strict'
import { isDeepStrictEqual } from 'node:util'

const protocol = '/x/kad/1.0.0'
const enc = s => new TextEncoder().encode(s)
const dec = b => new TextDecoder().decode(b)
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

// Records in `app` begin with g, and the longest one is the best.
async function server (init = {}, extra = {}) {
  const seen = []
  const node = await js.createLibp2p({
    addresses: { listen: ['/ip4/127.0.0.1/tcp/0/ws'] }, transports: [js.webSockets()], connectionEncrypters: [js.noise()], streamMuxers: [js.yamux()],
    services: {
      identify: js.identify(), ping: js.ping(), dht: js.kadDHT({
        protocol, clientMode: false, peerInfoMapper: js.passthroughMapper, allowQueryWithZeroPeers: true,
        validators: { app: async (key, value) => { seen.push(dec(value)); if (value[0] !== 103) throw Error('bad') } },
        selectors: { app: (key, values) => values.reduce((best, v, i) => v.length > values[best].length ? i : best, 0) }, ...init
      })
    }, ...extra
  })
  return Object.assign(node, { seen })
}

async function open ([module, addrs, options, services = {}]) {
  const api = globalThis.api = await import(module)
  globalThis.enc = s => new TextEncoder().encode(s)
  globalThis.dec = b => new TextDecoder().decode(b)
  globalThis.fails = f => Promise.resolve().then(f).then(v => v ?? 'fine', e => [e.name, e.message])
  globalThis.judged = []
  const rules = {
    validators: { app: async (key, value, opts) => { judged.push(dec(key) + '=' + dec(value)); if (value[0] !== 103) throw Error('bad') } },
    selectors: { app: (key, values) => values.reduce((best, v, i) => v.length > values[best].length ? i : best, 0) }
  }
  const mappers = { passthrough: api.passthroughMapper, reject: p => ({ ...p, multiaddrs: [] }), note: p => { mapped.push([Object.keys(p).filter(k => k !== 'protocols').sort(), p.multiaddrs.length > 0]); return p } }
  globalThis.mapped = []
  globalThis.found = []
  const { mapper = 'passthrough', rules: useRules = true, ...init } = options
  globalThis.node = await api.createLibp2p({
    connectionGater: { denyDialMultiaddr: () => false }, transports: [api.webSockets()], connectionEncrypters: [api.noise()], streamMuxers: [api.yamux()],
    services: { identify: api.identify(), ping: api.ping(), dht: api.kadDHT({ protocol: '/x/kad/1.0.0', initialQuerySelfInterval: 1, ...useRules ? rules : {}, ...mapper ? { peerInfoMapper: mappers[mapper] } : {}, ...init }) }
  })
  globalThis.dht = node.services.dht
  dht.addEventListener('peer', ({ detail }) => found.push(String(detail.id)))
  globalThis.settled = async n => { for (let i = 0; i < 60 && dht.routingTable.size < n; i++) await new Promise(resolve => setTimeout(resolve, 50)); return dht.routingTable.size }
  globalThis.events = async (it, show) => {
    const all = []
    try { for await (const e of it) all.push(show ? show(e) : e.name) } catch (err) { all.push([err.name, err.message]) }
    return all
  }
  globalThis.soon = () => ({ signal: AbortSignal.timeout(6000) })
  globalThis.remotes = []
  for (const addr of addrs) remotes.push((await node.dial(api.multiaddr(addr), soon())).remotePeer)
}

async function scenarios (page, module) {
  const out = {}
  async function run (name, options, make, test) {
    if (process.env.ONLY && !name.includes(process.env.ONLY)) return
    let peers = []
    try {
      peers = make ? [await make()].flat() : []
      await page.evaluate(open, [module, peers.map(p => String(p.getMultiaddrs()[0])), options])
      for (const peer of peers) await met(peer)
      out[name] = await test(...peers)
    } catch (err) { out[name] = ['ERROR', err.message.split('\n')[0]] } finally {
      await page.evaluate(() => globalThis.node?.stop()).catch(() => {})
      for (const p of peers) await p.stop()
    }
  }

  await run('members', { kBucketSize: 7, alpha: 4, disjointPaths: 2 }, null, () => page.evaluate(async () => {
    const seen = [dht.k, dht.a, dht.d, dht.protocol, dht.routingTable.size, Object.keys(dht.validators).sort(), Object.keys(dht.selectors).sort(), dht.isStarted(), dht.getMode(),
      dht[Symbol.toStringTag], dht[Symbol.for('@libp2p/service-capabilities')], dht[Symbol.for('@libp2p/service-dependencies')],
      ...['peer-discovery', 'content-routing', 'peer-routing'].map(s => typeof dht[Symbol.for('@libp2p/' + s)]), node.getProtocols().sort()]
    const pk = enc('/pk/')
    const id = node.peerId
    const key = Uint8Array.of(...pk, ...id.toMultihash().bytes)
    const other = Uint8Array.of(...pk, ...(await api.generateKeyPair('Ed25519')).publicKey.toMultihash().bytes)
    const value = api.publicKeyToProtobuf(id.publicKey)
    seen.push(await fails(() => dht.validators.pk(key, value)), await fails(() => dht.validators.pk(other, value)).then(([name]) => name), (await fails(() => dht.validators.pk(enc('/pk'), value)))[0],
      (await fails(() => dht.validators.pk(enc('/xx/123'), value)))[0], await dht.selectors.pk(key, [value, value]))
    await node.stop()
    seen.push(dht.isStarted())
    return seen
  }))
  await run('defaults', { mapper: null, rules: false, initialQuerySelfInterval: undefined }, null, () => page.evaluate(() => [dht.k, dht.a, dht.d, dht.getMode()]))
  const count = 3
  const slow = { minTimeout: 1000, maxTimeout: 4000, interval: 1000, timeoutMultiplier: 1.5, failureMultiplier: 3 }
  await run('every option', {
    kBucketSplitThreshold: 20, kBucketSize: 20, alpha: count, disjointPaths: 1, routingTableUpdateQueueConcurrency: count, routingTableUpdateMaxQueueSize: 100, prefixLength: 6, clientMode: false,
    querySelfInterval: 5000, initialQuerySelfInterval: 10, allowQueryWithZeroPeers: false, logPrefix: 'mine', datastorePrefix: '/mine', metricsPrefix: 'mine', pingOldContactTimeout: slow,
    pingOldContactConcurrency: count, pingOldContactMaxQueueSize: 10, pingNewContactTimeout: slow, pingNewContactConcurrency: count, pingNewContactMaxQueueSize: 10, maxInboundStreams: count, maxOutboundStreams: count,
    providers: { cacheSize: 10, cleanupInterval: 100, provideValidity: 86400 }, reprovide: { concurrency: count, maxQueueSize: 10, threshold: 3600000, interval: 60000, validity: 86400000 },
    networkDialTimeout: slow, onPeerConnectTimeout: 1000, incomingMessageTimeout: 1000
  }, server, () => page.evaluate(async () => [await settled(1), dht.getMode(), node.getProtocols().includes(dht.protocol), await events(dht.put(enc('/app/a'), enc('good'), soon()))]))

  // How often the page asks the server about itself
  for (const [name, options] of [['self queries', { initialQuerySelfInterval: 300, querySelfInterval: 300 }], ['no self queries', { initialQuerySelfInterval: 60000 }]]) {
    await run(name, options, server, async peer => {
      let asked = 0
      const { rpc } = peer.services.dht
      const handle = rpc.handleMessage.bind(rpc)
      rpc.handleMessage = (from, msg, opts) => { if (msg.type === MessageType.FIND_NODE && Buffer.from(peer.getPeers()[0].toMultihash().bytes).equals(msg.key)) asked++; return handle(from, msg, opts) }
      await wait(2500)
      return [asked > 2, asked > 12]
    })
  }

  await run('put and get', {}, server, async peer => {
    const seen = await page.evaluate(async () => {
      await settled(1)
      const seen = []
      const progress = []
      const opts = { ...soon(), onProgress: e => { if (e.type.startsWith('kad-dht')) progress.push([e.type, e.detail.name]) } }
      const show = e => [e.name, e.type, e.messageName, e.from && String(e.from) === String(remotes[0]), e.value && dec(e.value),
        e.record && [dec(e.record.key), dec(e.record.value), e.record.timeReceived instanceof Date], e.closer?.length, e.providers?.length]
      seen.push(await events(dht.put(enc('/app/a'), enc('good'), opts), show), progress.splice(0))
      seen.push(await events(dht.get(enc('/app/a'), opts), show), progress.splice(0))
      seen.push(await events(dht.get(enc('/app/none'), opts), show))
      seen.push(judged.splice(0).length > 0)
      return seen
    })
    return [seen, peer.seen.length > 0]
  })
  await run('refusals', {}, server, () => page.evaluate(async () => {
    await settled(1)
    const { contentRouting } = node
    await contentRouting.put(enc('/app/a'), enc('gooood'), soon())
    const seen = []
    for (const [key, value] of [['/app/a', 'bad'], ['/app/a', 'good'], ['/other/a', 'good'], ['plain', 'good'], ['/app/a', 'gooood'], ['/app/a', 'goooood']]) seen.push(await fails(() => contentRouting.put(enc(key), enc(value), soon())))
    for (const key of ['/app/a', '/app/none', '/other/a']) seen.push(await contentRouting.get(enc(key), soon()).then(dec, e => [e.name, e.message]))
    return seen
  }))
  await run('no selector', { selectors: {} }, server, () => page.evaluate(async () => {
    await settled(1)
    const seen = [await events(dht.put(enc('/app/a'), enc('good'), soon())), await fails(() => node.contentRouting.put(enc('/app/a'), enc('go'), soon()))]
    return [seen, (await events(dht.get(enc('/app/a'), soon()))).at(-1)]
  }))
  // One server has a worse record, and one a record that the page finds bad.
  await run('corrections', {}, () => Promise.all([server(), server(), server({ validators: { app: async () => {} } })]), async (a, b, c) => {
    for (const [node, value] of [[a, 'good'], [b, 'gooood'], [c, 'xx']]) for await (const _ of node.services.dht.put(enc('/app/a'), enc(value)));
    const got = await page.evaluate(async () => {
      await settled(3)
      const all = []
      let best
      for await (const e of dht.get(enc('/app/a'), soon())) {
        if (e.name === 'QUERY_ERROR') all.push([remotes.findIndex(r => r.equals(e.from)), e.error.name, e.error.message])
        if (e.path.index === -1) all.push([e.name, remotes.findIndex(r => r.equals(e.from ?? e.to ?? e.peer))])
        if (e.name === 'VALUE') best = [dec(e.value), remotes.findIndex(r => r.equals(e.from))]
      }
      return [all, best]
    })
    const after = []
    for (const node of [a, b, c]) for await (const e of node.services.dht.get(enc('/app/a'))) if (e.name === 'VALUE') after.push(dec(e.value))
    return [got, after]
  })

  await run('nobody', {}, null, () => page.evaluate(async () => {
    const seen = []
    const brief = () => ({ signal: AbortSignal.timeout(400) })
    const cid = node.peerId.toCID()
    for (const f of [() => dht.get(enc('/app/a'), brief()), () => dht.getClosestPeers(enc('a'), brief()), () => dht.findProviders(cid, brief()), () => dht.findPeer(node.peerId, brief())]) seen.push((await events(f())).map(x => x[0] === 'T' || Array.isArray(x) ? x[0] : x))
    return seen
  }))
  await run('zero peers allowed', { allowQueryWithZeroPeers: true }, null, () => page.evaluate(async () => {
    const seen = []
    const cid = node.peerId.toCID()
    for (const f of [() => dht.get(enc('/app/a'), soon()), () => dht.put(enc('/app/a'), enc('good'), soon()), () => dht.get(enc('/app/a'), soon()), () => dht.getClosestPeers(enc('a'), soon()), () => dht.provide(cid, soon()), () => dht.findProviders(cid, soon())]) seen.push(await events(f()))
    return seen
  }))
  await run('waits for a peer', {}, null, () => page.evaluate(async () => {
    const started = performance.now()
    const search = events(dht.getClosestPeers(enc('a'), { signal: AbortSignal.timeout(700) }))
    return [await search, performance.now() - started > 600]
  }))

  await run('findPeer', { initialQuerySelfInterval: 60000, allowQueryWithZeroPeers: true }, () => Promise.all([server(), server()]), async (a, b) => {
    const known = await server()
    try {
      await a.dial(known.getMultiaddrs()[0])
      await wait(500)
      return await page.evaluate(async id => {
        await settled(2)
        const peer = api.peerIdFromString(id)
        const last = e => [e.name, e.name === 'FINAL_PEER' && [String(e.peer.id) === id, e.peer.multiaddrs.length > 0, e.path.index, remotes.some(r => r.equals(e.from))]]
        const seen = [(await events(dht.findPeer(peer, { ...soon(), useNetwork: false })))[0][0]]
        const all = await events(dht.findPeer(peer, { ...soon(), useCache: false }), last)
        seen.push(all.some(e => e[0] === 'FINAL_PEER' && e[1][0] && e[1][1]))
        seen.push(await events(dht.findPeer(remotes[0], soon()), e => [e.name, e.path, e.peer.multiaddrs.length > 0]))
        const stranger = api.peerIdFromString('12D3KooWGC6TvWhfapngX6wvJHMYvKpDMXPb3ZnCZ6dMoaMtimQ5')
        seen.push((await events(dht.findPeer(stranger, soon()))).at(-1)[0], await node.peerRouting.findPeer(stranger, soon()).then(() => 'found', e => e.name))
        seen.push(found.includes(id), (await node.peerStore.all()).some(p => String(p.id) === id))
        return seen
      }, String(known.peerId))
    } finally { await known.stop() }
  })
  await run('providers', { reprovide: { interval: 400, threshold: 1500, validity: 2000, concurrency: 1 } }, server, async peer => {
    let told = 0
    const { rpc } = peer.services.dht
    const handle = rpc.handleMessage.bind(rpc)
    rpc.handleMessage = (from, msg, opts) => { if (msg.type === MessageType.ADD_PROVIDER) told++; return handle(from, msg, opts) }
    const seen = await page.evaluate(async () => {
      await settled(1)
      const cid = node.peerId.toCID()
      const seen = [await events(dht.provide(cid, soon())), await events(dht.findProviders(cid, soon()), e => [e.name, e.providers?.map(p => p.id.equals(node.peerId))])]
      for await (const p of node.contentRouting.findProviders(cid, soon())) seen.push([Object.keys(p).sort(), p.routing])
      return seen
    })
    await wait(2500)
    const repeated = told > 2
    await page.evaluate(() => dht.cancelReprovide(node.peerId.toCID()))
    await wait(300)
    const before = told
    await wait(1500)
    return [seen, repeated, told === before]
  })

  await run('mapper that refuses', { mapper: 'reject', allowQueryWithZeroPeers: true }, server, () => page.evaluate(async () => {
    await new Promise(resolve => setTimeout(resolve, 700))
    return [dht.routingTable.size, await events(dht.getClosestPeers(enc('a'), soon()))]
  }))
  await run('mapper that sees', { mapper: 'note' }, server, () => page.evaluate(async () => [await settled(1), mapped[0]]))
  await run('private addresses', { mapper: null, allowQueryWithZeroPeers: true }, server, () => page.evaluate(async () => {
    await new Promise(resolve => setTimeout(resolve, 700))
    return dht.routingTable.size
  }))

  await run('modes', { clientMode: undefined }, server, peer => page.evaluate(async () => {
    await settled(1)
    const seen = []
    const note = async () => seen.push([dht.getMode(), node.getProtocols().includes(dht.protocol), (await node.peerStore.get(node.peerId)).protocols.includes(dht.protocol)])
    const later = () => new Promise(resolve => setTimeout(resolve, 200))
    const at = list => node.peerStore.patch(node.peerId, { multiaddrs: list.map(a => api.multiaddr(a)) })
    await note()
    for (const list of [['/ip4/8.8.4.4/tcp/443/tls/ws'], ['/ip4/10.0.0.1/tcp/443/ws'], ['/dns4/example.org/tcp/443/tls/ws'], ['/ip4/8.8.4.4/tcp/443/tls/ws/p2p/' + node.peerId + '/p2p-circuit']]) {
      await at(list)
      await later()
      await note()
    }
    seen.push(await fails(() => dht.refreshRoutingTable(soon())))
    return seen
  }))

  await run('modes by hand', { clientMode: true }, server, peer => page.evaluate(async () => {
    const seen = []
    const note = async () => seen.push([dht.getMode(), node.getProtocols().includes(dht.protocol), (await node.peerStore.get(node.peerId)).protocols.includes(dht.protocol)])
    await note()
    await dht.setMode('server')
    await note()
    await dht.setMode('server', { force: true, signal: AbortSignal.timeout(1000) })
    await note()
    await dht.setMode('client')
    await note()
    await dht.setMode('client', { force: true })
    await note()
    return seen
  }))

  async function asker (peer) {
    const stream = await peer.getConnections()[0].newStream(protocol)
    const lp = lpStream(stream)
    let failed = false
    stream.addEventListener('close', () => { failed = true })
    return {
      stream,
      gone: () => failed || stream.status !== 'open',
      async ask (msg) {
        try {
          await lp.write(Message.encode({ closer: [], providers: [], ...msg }))
          const m = Message.decode(await lp.read({ signal: AbortSignal.timeout(3000) }))
          const r = m.record && Libp2pRecord.deserialize(m.record)
          return [m.type, r && [dec(r.key), dec(r.value)], m.closer.length, m.providers.length]
        } catch { return 'refused' }
      }
    }
  }
  const record = (key, value) => new Libp2pRecord(enc(key), enc(value), new Date()).serialize()
  await run('a page that serves', { clientMode: false }, server, async peer => {
    const seen = []
    const ask = async msg => { const s = await asker(peer); seen.push(await s.ask(msg)); if (!s.gone()) s.stream.abort(Error('done')) }
    await wait(500)
    const put = (key, value, inner = key) => ask({ type: MessageType.PUT_VALUE, key: enc(key), record: record(inner, value) })
    const get = key => ask({ type: MessageType.GET_VALUE, key: enc(key) })
    await put('/app/a', 'good')
    await get('/app/a')
    await put('/app/a', 'bad')
    await put('/app/a', 'go')
    await put('/app/a', 'gooood')
    await put('/other/a', 'good')
    await put('/app/a', 'goooooood', '/app/b')
    await get('/app/a')
    await get('/app/none')
    await ask({ type: MessageType.PING })
    await ask({ type: MessageType.FIND_NODE, key: peer.peerId.toMultihash().bytes })
    // Several on one stream, at once
    const one = await asker(peer)
    seen.push(await one.ask({ type: MessageType.PUT_VALUE, key: enc('/app/c'), record: record('/app/c', 'good') }), await one.ask({ type: MessageType.GET_VALUE, key: enc('/app/c') }))
    seen.push(await page.evaluate(async () => [judged.includes('/app/a=bad'), dec(await node.contentRouting.get(enc('/app/a'), soon()))]))
    return seen
  })
  await run('limits of a page that serves', { clientMode: false, maxInboundStreams: 2 }, server, async peer => {
    await wait(300)
    const all = []
    // Ours refuses the third before it is agreed on, and js-libp2p after that. For such a reset the peer has either name.
    for (let i = 0; i < 3; i++) all.push(await asker(peer).catch(err => ({ gone: () => ['StreamResetError', 'UnexpectedEOFError'].includes(err.name) })))
    await wait(400)
    return all.map(s => s.gone())
  })
  await run('limits of a page that asks', { clientMode: false, maxOutboundStreams: 1 }, server, async peer => {
    await page.evaluate(() => settled(1))
    await wait(500)
    await peer.unhandle(protocol)
    await peer.handle(protocol, () => {}, { maxInboundStreams: 9 })
    return page.evaluate(async () => {
      const ask = async n => { const out = []; try { for await (const e of dht.getClosestPeers(enc('k' + n), { signal: AbortSignal.timeout(1500) })) if (e.name === 'QUERY_ERROR') out.push(e.error.name) } catch (err) { out.push(err.name) } return out }
      return Promise.all([ask(1), new Promise(resolve => setTimeout(resolve, 300)).then(() => ask(2))])
    })
  })
  // js-libp2p takes this option and doesn't use it.
  if (module === '/index.js') await run('quiet streams', { clientMode: false, incomingMessageTimeout: 900 }, server, async peer => {
    await wait(300)
    const s = await asker(peer)
    await wait(400)
    const early = s.gone()
    await wait(1300)
    return [early, s.gone()]
  })
  await run('a client refuses', { clientMode: true }, server, async peer => {
    await wait(300)
    return peer.getConnections()[0].newStream(protocol).then(() => 'open', e => e.name)
  })
  return out
}

let bad = 0
await withPages(async (browser, open) => {
  const [a, b] = await Promise.all([scenarios(await open(), '/reference.js'), scenarios(await open(), '/index.js')])
  if (b['quiet streams']) a['quiet streams'] = [false, true]
  for (const name of Object.keys(a)) {
    const same = isDeepStrictEqual(a[name], b[name]) && a[name][0] !== 'ERROR'
    if (!same) bad++
    console.log(browser, name, same ? 'same' : 'DIFFERENT', same && !process.env.SHOW ? '' : '\n  js   ' + JSON.stringify(a[name]) + '\n  ours ' + JSON.stringify(b[name]))
  }
})
assert.equal(bad, 0)
process.exit(0)
