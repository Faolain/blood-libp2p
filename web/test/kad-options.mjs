// The options of the DHT that show in its table, its queues and its timing, with js-libp2p in the page and with ours. The page knows peers
// that aren't there: the ping and the peer store it gives to the DHT say what the test wants. Then what one has stored, for the other.
import { withPages } from './pages.mjs'
import assert from 'node:assert/strict'
import { isDeepStrictEqual } from 'node:util'

// In the page
async function setup (module) {
  const api = globalThis.api = await import(module)
  const real = Date.now
  const clock = performance.now.bind(performance)
  let late = 0
  Date.now = () => real() + late
  performance.now = () => clock() + late
  globalThis.later = ms => { late += ms }
  globalThis.settle = (ms = 150) => new Promise(resolve => setTimeout(resolve, ms))
  const key = await api.generateKeyPairFromSeed('Ed25519', new Uint8Array(32).fill(200))
  const ids = globalThis.ids = await Promise.all(Array.from({ length: 24 }, async (_, i) => api.peerIdFromPrivateKey(await api.generateKeyPairFromSeed('Ed25519', new Uint8Array(32).fill(i + 1)))))
  globalThis.nameOf = id => ids.findIndex(x => x.equals(id))
  globalThis.enc = s => new TextEncoder().encode(s)
  globalThis.dec = b => new TextDecoder().decode(b)
  globalThis.cid = n => { const digest = new Uint8Array(32).fill(n); return { multihash: { code: 18, size: 32, digest, bytes: Uint8Array.of(18, 32, ...digest) }, toString: () => 'cid ' + n } }
  // `ping` says how a ping ends, and `stream` how an attempt to speak to a peer does.
  globalThis.make = async (options, { ping = async () => 1, stream = async () => { throw Error('nobody') }, saved = [], tagged = [] } = {}) => {
    const seen = globalThis.seen = { pings: [], most: 0, now: 0, metrics: {}, names: [], logs: [], sent: [], tags: {}, ended: [], topology: undefined }
    const metric = name => {
      seen.names.push(name)
      const put = v => { seen.metrics[name] = typeof v === 'object' ? { ...seen.metrics[name], ...v } : v }
      return { update: put, increment: v => { for (const k of Object.keys(v ?? {})) seen.metrics[name + ' ' + k] = (seen.metrics[name + ' ' + k] ?? 0) + 1 }, decrement: () => {}, reset: () => {}, timer: () => () => {} }
    }
    const queues = globalThis.queues = {}
    const group = (name, opts) => { if (opts?.calculate) queues[name] = opts.calculate; return metric(name) }
    const metrics = { ...Object.fromEntries(['', 'Counter', 'Histogram', 'Summary'].flatMap(k => [['register' + (k || 'Metric'), metric], ['register' + (k || 'Metric') + 'Group', group]])), traceFunction: (name, fn) => fn }
    const stored = globalThis.stored = new Map(saved.map(([k, v]) => [k, Uint8Array.from(v)]))
    const store = {
      get: async key => { if (!stored.has(String(key))) throw Object.assign(Error('Not Found'), { name: 'NotFoundError' }); return stored.get(String(key)) },
      has: async key => stored.has(String(key)), put: async (key, value) => { stored.set(String(key), value); return key }, delete: async key => { stored.delete(String(key)) },
      async * query ({ prefix = '' }) { for (const [key, value] of [...stored]) if (key.startsWith(prefix)) yield { key: named(key), value } },
      async * queryKeys ({ prefix = '' }) { for (const key of [...stored.keys()]) if (key.startsWith(prefix)) yield named(key) }
    }
    const named = key => ({ toString: () => key, namespaces: () => key.split('/').slice(1), list: () => key.split('/').slice(1), parent: () => named(key.split('/').slice(0, -1).join('/')), baseNamespace: () => key.split('/').at(-1), name: () => key.split('/').at(-1) })
    const info = id => ({ id, addresses: [{ multiaddr: api.multiaddr(`/ip4/1.${nameOf(id) + 1}.3.4/tcp/1/ws`) }], protocols: ['/x'], tags: new Map(tagged.includes(nameOf(id)) ? [['kad-peer', { value: 1 }]] : []), metadata: new Map() })
    const parts = c => ({
      ...Object.fromEntries(['peerId', 'privateKey', 'events', 'addressManager', 'connectionManager', 'registrar', 'connectionGater'].map(k => [k, c[k]])),
      metrics, datastore: store,
      logger: { forComponent: name => { seen.logs.push(name); return Object.assign(() => {}, { error: () => {}, trace: () => {}, enabled: false, newScope: () => c.logger.forComponent(name) }) } },
      ping: { ping: (id, { signal } = {}) => {
        const n = nameOf(id)
        seen.pings.push(n)
        seen.most = Math.max(seen.most, ++seen.now)
        const begun = clock()
        return new Promise((resolve, reject) => {
          signal?.addEventListener('abort', () => { seen.ended.push([n, Math.round((clock() - begun) / 200) * 200]); reject(signal.reason) })
          ping(n, signal).then(resolve, reject)
        }).finally(() => { seen.now-- })
      } },
      peerStore: {
        get: async id => info(id), getInfo: async id => ({ id, multiaddrs: info(id).addresses.map(a => a.multiaddr) }), has: async () => true,
        all: async () => tagged.map(n => info(ids[n])),
        merge: async (id, { tags = {} }) => { for (const [k, v] of Object.entries(tags)) { const own = seen.tags[nameOf(id)] ??= {}; if (v) own[k] = v.value; else delete own[k] } return info(id) },
        patch: async id => info(id)
      },
      connectionManager: { getConnections: () => [], openStream: (id, protocol, opts) => { seen.sent.push(nameOf(id)); return stream(nameOf(id), opts) }, openConnection: async () => { throw Error('nobody') } },
      registrar: { register: async (_, topology) => { seen.topology = topology; return 'id' }, unregister: () => {}, handle: async () => {}, unhandle: async () => {}, getProtocols: () => [] }
    })
    globalThis.node = await api.createLibp2p({
      privateKey: key, transports: [api.webSockets()], connectionEncrypters: [api.noise()], streamMuxers: [api.yamux()],
      services: { identify: api.identify(), ping: api.ping(), dht: c => globalThis.dht = api.kadDHT({ protocol: '/x', clientMode: true, initialQuerySelfInterval: 1e8, querySelfInterval: 1e8, peerInfoMapper: p => p, validators: { app: async () => {} }, selectors: { app: () => 0 }, ...options })(parts(c)) }
    })
    globalThis.meet = (from, to) => { for (let n = from; n < to; n++) seen.topology.onConnect(ids[n], {}) }
  }
  globalThis.end = async result => { await node.stop(); return result }
  globalThis.all = async list => { const out = []; try { for await (const e of list) out.push(e.name === 'VALUE' ? [e.name, dec(e.value)] : e.name === 'PROVIDER' ? [e.name, e.providers.map(p => p.id.equals(node.peerId) ? 'me' : nameOf(p.id))] : e.name) } catch (err) { out.push(err.name) } return out }
}

const forever = '() => new Promise(() => {})'
const buckets = `['total', 'average_occupancy', 'min_occupancy', 'max_occupancy', 'max_depth'].map(k => seen.metrics['libp2p_kad_dht_routing_table_kad_bucket_' + k])`
const timing = max => `{ minTimeout: ${max}, maxTimeout: ${max} }`
// Each is code for the page.
const scenarios = {
  'logPrefix and metricsPrefix': `await make({ logPrefix: 'mine', metricsPrefix: 'their' }); return end([[...new Set(seen.logs)].filter(n => n.startsWith('mine')).length > 5, seen.logs.filter(n => n.includes('kad-dht')), [...new Set(seen.names)].sort()])`,
  datastorePrefix: `await make({ datastorePrefix: '/own' }); await all(dht.put(enc('/app/a'), enc('value'), { signal: AbortSignal.timeout(200) })); await all(dht.provide(cid(1), { signal: AbortSignal.timeout(200) })); return end([...stored.keys()].sort())`,
  ...Object.fromEntries([[20, 32], [2, 32], [4, 32], [4, 2], [8, 1]].map(([split, length]) => [`kBucketSplitThreshold ${split} and prefixLength ${length}`, `await make({ kBucketSize: 20, kBucketSplitThreshold: ${split}, prefixLength: ${length} }); meet(0, 24); await settle(400); return end([dht.routingTable.size, ${buckets}])`])),
  'prefixLength 1 and full buckets': `await make({ kBucketSize: 4, prefixLength: 1 }); meet(0, 24); await settle(400); return end([dht.routingTable.size, ${buckets}, Object.values(seen.tags).filter(t => t['kad-peer'] === 1).length])`,
  routingTableUpdateQueueConcurrency: `await make({ routingTableUpdateQueueConcurrency: 3 }, { ping: ${forever} }); meet(0, 24); await settle(); return end([seen.pings, queues.libp2p_kad_dht_routing_table_update_queue()])`,
  'routingTableUpdateQueueConcurrency from alpha': `await make({ alpha: 2 }, { ping: ${forever} }); meet(0, 24); await settle(); return end([seen.pings])`,
  routingTableUpdateMaxQueueSize: `await make({ routingTableUpdateQueueConcurrency: 2, routingTableUpdateMaxQueueSize: 5 }, { ping: () => new Promise(resolve => setTimeout(resolve, 20)) }); meet(0, 24); await settle(400); return end([seen.pings])`,
  pingNewContactConcurrency: `await make({ pingNewContactConcurrency: 2 }, { ping: ${forever} }); meet(0, 24); await settle(); return end([seen.pings, queues.libp2p_kad_dht_ping_new_contact_queue()])`,
  pingNewContactMaxQueueSize: `await make({ pingNewContactConcurrency: 1, pingNewContactMaxQueueSize: 3 }, { ping: () => new Promise(resolve => setTimeout(resolve, 100)) }); meet(0, 8); await settle(600); return end([seen.pings, dht.routingTable.size])`,
  pingNewContactTimeout: `await make({ pingNewContactTimeout: ${timing(400)}, onPeerConnectTimeout: 5000 }, { ping: ${forever} }); meet(0, 2); await settle(800); return end([seen.ended.sort(), dht.routingTable.size])`,
  onPeerConnectTimeout: `await make({ pingNewContactTimeout: ${timing(5000)}, onPeerConnectTimeout: 400 }, { ping: ${forever} }); meet(0, 2); await settle(800); return end([seen.ended.sort(), dht.routingTable.size])`,
  // Full buckets of four, whose members were last heard of long ago, and somebody new
  ...Object.fromEntries([['alive', 'async () => 1'], ['dead', "async n => { if (globalThis.dead && n < 24 && !globalThis.fresh?.(n)) throw Error('dead') }"]].map(([how, ping]) => [`old contacts that are ${how}`, `
    await make({ kBucketSize: 4, prefixLength: 1 }, { ping: ${ping} }); meet(0, 16); await settle(400)
    const before = Object.keys(seen.tags).map(Number); later(3600000); seen.pings = []; globalThis.dead = true; globalThis.fresh = n => n >= 16
    meet(16, 24); await settle(600)
    return end([before.length, seen.pings.length > 0, seen.pings.some(n => before.includes(n)), dht.routingTable.size >= 7, Object.entries(seen.tags).filter(([n, t]) => t['kad-peer'] && n >= 16).length > 0])`])),
  pingOldContactTimeout: `await make({ kBucketSize: 4, prefixLength: 1, pingOldContactTimeout: ${timing(400)} }, { ping: n => globalThis.dead && n < 16 ? new Promise(() => {}) : Promise.resolve() }); meet(0, 16); await settle(400); later(3600000); globalThis.dead = true; meet(16, 20); await settle(900); return end([[...new Set(seen.ended.map(e => e[1]))].slice(0, 1), seen.ended.length > 0])`,
  pingOldContactConcurrency: `await make({ kBucketSize: 4, prefixLength: 1, pingOldContactConcurrency: 1 }, { ping: n => globalThis.dead && n < 16 ? new Promise(() => {}) : Promise.resolve() }); meet(0, 16); await settle(400); later(3600000); globalThis.dead = true; seen.most = 0; meet(16, 24); await settle(400); return end([seen.now, queues.libp2p_kad_dht_ping_old_contact_queue().running])`,
  pingOldContactMaxQueueSize: `await make({ kBucketSize: 4, prefixLength: 1, pingOldContactConcurrency: 1, pingOldContactMaxQueueSize: 1 }, { ping: n => globalThis.dead && n < 16 ? new Promise(() => {}) : Promise.resolve() }); meet(0, 16); await settle(400); later(3600000); globalThis.dead = true; meet(16, 24); await settle(400); return end([queues.libp2p_kad_dht_ping_old_contact_queue()])`,
  networkDialTimeout: `const waits = []; await make({ allowQueryWithZeroPeers: true, networkDialTimeout: ${timing(400)} }, { stream: (n, { signal }) => { const begun = performance.now(); return new Promise((resolve, reject) => signal.addEventListener('abort', () => { waits.push(Math.round((performance.now() - begun) / 200) * 200); reject(signal.reason) })) } }); meet(0, 1); await settle(); const got = await all(dht.getClosestPeers(enc('a'), { signal: AbortSignal.timeout(3000) })); return end([waits, got])`,
  'the error of a request': `await make({ allowQueryWithZeroPeers: true }, { stream: async () => { throw Object.assign(Error('no way there'), { name: 'OwnError' }) } }); meet(0, 1); await settle(); const out = []; for await (const e of dht.getClosestPeers(enc('a'), { signal: AbortSignal.timeout(3000) })) if (e.name === 'QUERY_ERROR') out.push([e.error.name, e.error.message, nameOf(e.from)]); return end(out)`,
  'those of the last time': `await make({}, { tagged: [3, 5, 6], ping: async n => { if (n === 5) throw Error('dead') } }); await settle(500); return end([dht.routingTable.size, seen.pings.sort(), Object.entries(seen.tags).filter(([, t]) => t['kad-peer']).map(([n]) => n)])`,
  'keeping connections to the nearest': `await make({ kBucketSize: 20 }); meet(0, 24); await settle(5600); return end(Object.entries(seen.tags).filter(([, t]) => t['kad-close'] === 50 && t['keep-alive-kad-dht'] === 1).map(([n]) => n))`,
  'reprovide in time': `await make({ allowQueryWithZeroPeers: true, reprovide: { interval: 100, threshold: 1000, validity: 5000 } }); await all(dht.provide(cid(1), {})); await all(dht.provide(cid(2), {})); await dht.cancelReprovide(cid(2)); const at = () => [...stored.values()].map(v => [...v].join()); const first = at(); await settle(400); const early = at(); later(4500); await settle(500); const then = at(); return end([first.length, String(early) === String(first), String(then) === String(first), then.length])`,
  'reprovide.concurrency': `let most = 0; let now = 0; await make({ allowQueryWithZeroPeers: true, reprovide: { interval: 100, threshold: 1000, validity: 5000, concurrency: 2 } }, { stream: () => { most = Math.max(most, ++now); return new Promise((resolve, reject) => setTimeout(() => { now--; reject(Error('nobody')) }, 80)) } }); for (let i = 1; i < 7; i++) await all(dht.provide(cid(i), {})); meet(0, 1); await settle(); later(4500); await settle(600); return end([most])`,
  'reprovide.maxQueueSize': `await make({ allowQueryWithZeroPeers: true, reprovide: { interval: 100, threshold: 1000, validity: 5000, concurrency: 1, maxQueueSize: 2 } }, { stream: ${forever} }); for (let i = 1; i < 7; i++) await all(dht.provide(cid(i), {})); meet(0, 1); await settle(); later(4500); await settle(600); return end([queues.libp2p_kad_dht_reprovide_queue()])`,
  "others' entries that are too old": `await make({ allowQueryWithZeroPeers: true, reprovide: { interval: 100, threshold: 1000, validity: 5000 } }, { saved: [['/dht/provider/ciqacaibaeaqcaibaeaqcaibaeaqcaibaeaqcaibaeaqcaibaeaqcai/' + ids[2], [1]]] }); await settle(400); return end([...stored.keys()])`
}

let bad = 0
const wanted = Object.entries(scenarios).filter(([name]) => !process.env.ONLY || name.includes(process.env.ONLY))
await withPages(async (browser, open) => {
  const run = async (module, code) => {
    const page = await open()
    try {
      await page.evaluate(setup, module)
      return await page.evaluate(code => new (async () => {}).constructor(code)(), code)
    } catch (err) { return ['ERROR', err.message.slice(0, 600)] } finally { await page.close() }
  }
  const say = (name, a, b) => {
    const same = isDeepStrictEqual(a, b) && a[0] !== 'ERROR'
    if (!same) bad++
    console.log(browser, name, same ? 'same' : 'DIFFERENT', same && !process.env.SHOW ? '' : `\n  js   ${JSON.stringify(a)}\n  ours ${JSON.stringify(b)}`)
  }
  for (let i = 0; i < wanted.length; i += 4) {
    await Promise.all(wanted.slice(i, i + 4).map(async ([name, code]) => say(name, ...await Promise.all(['/reference.js', '/index.js'].map(m => run(m, code))))))
  }
  if (process.env.ONLY && !'stored by'.includes(process.env.ONLY)) return
  // What one has stored is there for either after a restart.
  const [theirs, ours] = ['/reference.js', '/index.js']
  const write = "await make({ allowQueryWithZeroPeers: true }); await all(dht.put(enc('/app/a'), enc('value'), {})); await all(dht.put(enc('/app/b'), enc('other'), {})); await all(dht.provide(cid(1), {})); return end([...stored].map(([k, v]) => [k, [...v]]))"
  const read = saved => `await make({ allowQueryWithZeroPeers: true }, { saved: ${JSON.stringify(saved)} }); return end([await all(dht.get(enc('/app/a'), {})), await all(dht.get(enc('/app/b'), {})), await all(dht.get(enc('/app/c'), {})), await all(dht.findProviders(cid(1), {})), await all(dht.findProviders(cid(2), {}))])`
  const [a, b] = await Promise.all([run(theirs, write), run(ours, write)])
  const shape = list => list.map(([k, v]) => [k, v.length])
  say('names and sizes of what is stored', shape(a), shape(b))
  const [aa, ab, ba, bb] = await Promise.all([run(theirs, read(a)), run(ours, read(a)), run(theirs, read(b)), run(ours, read(b))])
  say('stored by js-libp2p', aa, ab)
  say('stored by ours', ba, bb)
  say('stored by either', aa, bb)
})
assert.equal(bad, 0)
process.exit(0)
