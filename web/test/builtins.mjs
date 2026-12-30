// Identify, its pushes, ping, fetch, DCUtR and AutoNAT with all their options: the same page against js-libp2p peers, once with
// js-libp2p in the page and once with ours. What the two pages see has to be equal.
import { met, withPages } from './pages.mjs'
import * as js from './reference.js'
import { circuitRelayServer } from '@libp2p/circuit-relay-v2'
import assert from 'node:assert/strict'
import { isDeepStrictEqual } from 'node:util'

async function server (services = {}, extra = {}) {
  return js.createLibp2p({
    addresses: { listen: ['/ip4/127.0.0.1/tcp/0/ws'] }, transports: [js.webSockets()], connectionEncrypters: [js.noise()], streamMuxers: [js.yamux()],
    services: { identify: js.identify(), ping: js.ping(), fetch: js.fetch(), ...services }, ...extra
  })
}

// In the page. `options` is what each service gets, and `null` leaves one out.
async function open ([module, addr, { relayed, over, ...options }]) {
  const api = await import(module)
  const make = { identify: api.identify, push: api.identifyPush, ping: api.ping, fetch: api.fetch, dcutr: api.dcutr, nat: api.autoNAT, ...options.pubsub && { pubsub: api.gossipsub } }
  const services = {}
  for (const [name, factory] of Object.entries(make)) if (options[name] !== null) services[name] = factory(...options[name] ? [options[name]] : [])
  globalThis.api = api
  globalThis.node = await api.createLibp2p({
    connectionGater: { denyDialMultiaddr: () => false }, transports: [api.webSockets(), ...relayed || over ? [api.circuitRelayTransport()] : []], connectionEncrypters: [api.noise()], streamMuxers: [api.yamux()], services,
    addresses: { listen: relayed ? [addr + '/p2p-circuit'] : [] }
  })
  globalThis.fails = f => Promise.resolve().then(f).then(() => 'fine', e => e.name)
  if (addr) globalThis.conn = await node.dial(api.multiaddr(addr), { signal: AbortSignal.timeout(5000) })
}

async function scenarios (page, module) {
  const out = {}
  async function run (name, options, make, test) {
    if (process.env.ONLY && !name.includes(process.env.ONLY)) return
    const peer = make && await make()
    try {
      await page.evaluate(open, [module, peer && String(peer.getMultiaddrs()[0]), options])
      if (peer) await met(peer)
      out[name] = await test(peer)
    } catch (err) { out[name] = ['ERROR', err.message.split('\n')[0]] } finally {
      await page.evaluate(() => globalThis.node?.stop()).catch(() => {})
      await peer?.stop()
    }
  }
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const settle = () => new Promise(resolve => setTimeout(resolve, 700))

  await run('members', {}, server, () => page.evaluate(async () => {
    const seen = {}
    for (const [name, s] of Object.entries(node.services)) {
      seen[name] = [s[Symbol.toStringTag], [...s[Symbol.for('@libp2p/service-capabilities')] ?? []].sort(), [...s[Symbol.for('@libp2p/service-dependencies')] ?? []].sort(), s.isStarted(), name === 'dcutr' || s.protocol]
    }
    seen.protocols = node.getProtocols().sort()
    const self = await node.peerStore.get(node.peerId)
    seen.self = [self.protocols.sort(), [...self.metadata].map(([k, v]) => [k, v.constructor.name, k === 'AgentVersion' || new TextDecoder().decode(v)]).sort()]
    await node.stop()
    seen.stopped = Object.values(node.services).map(s => s.isStarted())
    return seen
  }))

  const mine = { protocolPrefix: 'mine' }
  await run('prefixes', { identify: mine, push: mine, ping: mine, fetch: mine, nat: mine }, () => server({ identify: js.identify(mine), ping: js.ping(mine), fetch: js.fetch(mine) }), async peer => {
    peer.services.fetch.registerLookupFunction('k', async () => Uint8Array.of(7))
    await settle()
    return page.evaluate(async () => {
      const info = await node.services.identify.identify(conn)
      return [node.getProtocols().sort(), info.protocolVersion, [...await node.services.fetch.fetch(conn.remotePeer, 'key')], await node.services.ping.ping(conn.remotePeer) >= 0]
    })
  })
  await run('other prefix', {}, () => server({ ping: js.ping(mine), fetch: js.fetch(mine) }), () => page.evaluate(async () => [
    await fails(() => node.services.ping.ping(conn.remotePeer)), await fails(() => node.services.fetch.fetch(conn.remotePeer, 'key'))]))

  await run('identify on request', { identify: { runOnConnectionOpen: false, maxListenAddresses: 1 } }, () => server({}, { addresses: { listen: ['/ip4/127.0.0.1/tcp/0/ws', '/ip4/127.0.0.1/tcp/0/ws'] } }), async peer => {
    await settle()
    return page.evaluate(async () => {
      let events = 0
      node.addEventListener('peer:identify', () => events++)
      const before = await node.peerStore.get(conn.remotePeer).then(p => p.protocols.includes('/ipfs/ping/1.0.0'), () => false)
      const info = await node.services.identify.identify(conn)
      const stored = await node.peerStore.get(conn.remotePeer)
      return [before, events, stored.addresses.length, stored.protocols.length === info.protocols.length, new TextDecoder().decode(stored.metadata.get('ProtocolVersion')), stored.metadata.has('AgentVersion')]
    })
  })
  await run('identify limits', { identify: { runOnConnectionOpen: false, maxMessageSize: 64 } }, server, () => page.evaluate(async () => [
    await node.services.identify.identify(conn).then(() => 'fine', () => 'failed'), conn.status]))
  await run('silent peer', { identify: { runOnConnectionOpen: false, timeout: 300 }, fetch: { timeout: 300 } }, () => server({ identify: node => ({ start: () => node.registrar.handle('/ipfs/id/1.0.0', () => {}), stop () {} }), fetch: node => ({ start: () => node.registrar.handle('/libp2p/fetch/0.0.1', () => {}), stop () {} }) }), () => page.evaluate(async () => {
    const at = performance.now()
    const names = [await fails(() => node.services.identify.identify(conn)), await fails(() => node.services.fetch.fetch(conn.remotePeer, 'key'))]
    return [names, performance.now() - at < 2500]
  }))

  await run('push', { push: { debounce: 300, concurrency: 1 } }, () => server({ push: js.identifyPush() }), async peer => {
    const has = async p => (await peer.peerStore.get(peer.getPeers()[0])).protocols.includes(p)
    await settle()
    await page.evaluate(() => node.handle('/late', () => {}))
    const early = await has('/late')
    await settle()
    return [early, await has('/late')]
  })
  await run('push on request', { push: { runOnSelfUpdate: false, debounce: 0 } }, () => server({ push: js.identifyPush() }), async peer => {
    const has = async p => (await peer.peerStore.get(peer.getPeers()[0])).protocols.includes(p)
    await settle()
    await page.evaluate(() => node.handle('/late', () => {}))
    await new Promise(resolve => setTimeout(resolve, 1500))
    const alone = await has('/late')
    await page.evaluate(() => node.services.push.push())
    await settle()
    return [alone, await has('/late')]
  })

  await run('streams at once', { ping: { maxOutboundStreams: 1 }, fetch: { maxOutboundStreams: 1 } }, server, async peer => {
    peer.services.fetch.registerLookupFunction('', async () => { await settle(); return Uint8Array.of(1) })
    return page.evaluate(async () => {
      const names = async f => (await Promise.all([fails(f), fails(f)])).sort()
      return [await names(() => node.services.ping.ping(conn.remotePeer)), await names(() => node.services.fetch.fetch(conn.remotePeer, 'key'))]
    })
  })
  await run('inbound streams', { ping: { maxInboundStreams: 0 }, fetch: { maxInboundStreams: 0 } }, server, async peer => {
    const id = peer.getPeers()[0]
    const fails = f => f().then(() => 'fine', () => 'failed')
    const signal = AbortSignal.timeout(1500)
    return [await fails(() => peer.services.ping.ping(id, { signal })), await fails(() => peer.services.fetch.fetch(id, 'key', { signal }))]
  })
  await run('served', {}, server, async peer => {
    const id = peer.getPeers()[0]
    await page.evaluate(() => {
      const { fetch } = node.services
      const large = new Uint8Array(3_000_000).fill(5)
      globalThis.asked = []
      fetch.registerLookupFunction('/a', async key => { asked.push([key.constructor.name, new TextDecoder().decode(key)]); return Uint8Array.of(1, 2) })
      fetch.registerLookupFunction('/large', async () => large)
      fetch.registerLookupFunction('/none', async () => undefined)
      fetch.registerLookupFunction('/bad', async () => { throw Error('broken here') })
      fetch.registerLookupFunction('/gone', async () => large)
      fetch.unregisterLookupFunction('/gone', () => {})
    })
    const ask = key => peer.services.fetch.fetch(id, key).then(v => v && [v.length, v[0]], e => [e.name, e.message])
    const answers = [await ask('/a/1'), await ask('/large'), await ask('/none') ?? 'none', await ask('/bad'), await ask('/other'), await ask('/gone')]
    await page.evaluate(() => node.services.fetch.unregisterLookupFunction('/gone'))
    return [answers, await ask('/gone'), await page.evaluate(async () => [asked, await fails(() => node.services.fetch.registerLookupFunction('/a', () => {}))]), await peer.services.ping.ping(id) >= 0]
  })
  await run('asked', {}, server, async peer => {
    const { fetch } = peer.services
    fetch.registerLookupFunction('/large', async () => new Uint8Array(3_000_000).fill(6))
    fetch.registerLookupFunction('/none', async () => undefined)
    fetch.registerLookupFunction('/bad', async () => { throw Error('broken there') })
    return page.evaluate(async () => {
      const ask = key => node.services.fetch.fetch(conn.remotePeer, key).then(v => v === undefined ? 'none' : [v.constructor.name, v.length, v[0]], e => [e.name, e.message])
      return [await ask('/large'), await ask('/none'), await ask('/bad'), await ask('/other'), await ask(new TextEncoder().encode('/none'))]
    })
  })
  // The peer's own identify already asks the page once.
  const refused = f => f().then(() => 'fine', () => 'failed')
  await run('identify streams', { identify: { maxInboundStreams: 0, maxOutboundStreams: 0, runOnConnectionOpen: false } }, server, async peer => {
    await settle()
    const [one] = peer.getConnections()
    return [await refused(() => peer.services.identify.identify(one)), await page.evaluate(() => fails(() => node.services.identify.identify(conn)))]
  })
  const known = async peer => page.evaluate(async id => (await node.peerStore.get(node.getPeers().find(p => String(p) === id))).protocols.includes('/late'), String(peer.peerId))
  for (const [name, push] of [['pushed', {}], ['pushed too much', { maxMessageSize: 100 }], ['no pushes in', { maxInboundStreams: 0 }], ['pushed under another name', { protocolPrefix: 'mine' }]]) {
    await run(name, { push }, () => server({ push: js.identifyPush({ debounce: 10 }) }), async peer => {
      await settle()
      await peer.handle('/late', () => {})
      await settle()
      return known(peer)
    })
  }
  for (const [name, push] of [['no pushes out', { maxOutboundStreams: 0, debounce: 10 }], ['push elsewhere', { protocolPrefix: 'mine', debounce: 10 }]]) {
    await run(name, { push }, () => server({ push: js.identifyPush() }), async peer => {
      await settle()
      await page.evaluate(() => node.handle('/late', () => {}))
      await settle()
      return (await peer.peerStore.get(peer.getPeers()[0])).protocols.includes('/late')
    })
  }
  await run('pushed addresses', { push: { maxListenAddresses: 1 } }, () => server({ push: js.identifyPush({ debounce: 10 }) }, { addresses: { listen: ['/ip4/127.0.0.1/tcp/0/ws', '/ip4/127.0.0.1/tcp/0/ws'] } }), async peer => {
    await settle()
    await peer.handle('/late', () => {})
    await settle()
    return page.evaluate(async () => (await node.peerStore.get(conn.remotePeer)).addresses.length)
  })
  // What the page's servers of autonat and dcutr do with a stream that says nothing or too much
  const raw = async (peer, protocol, bytes) => {
    const started = Date.now()
    try {
      const stream = await peer.getConnections()[0].newStream(protocol, { signal: AbortSignal.timeout(3000) })
      if (bytes) stream.send(bytes)
      let end = 'open'
      await Promise.race([new Promise(resolve => stream.addEventListener('close', evt => { end = evt.error ? 'reset' : 'closed'; resolve() })), new Promise(resolve => setTimeout(resolve, 2500))])
      return [end === 'open' && stream.status !== 'open' ? 'reset' : end, Date.now() - started > 350]
    } catch { return ['refused'] }
  }
  await run('autonat limits', { nat: { timeout: 500, maxMessageSize: 50 } }, server, async peer => [await raw(peer, '/libp2p/autonat/1.0.0'), await raw(peer, '/libp2p/autonat/1.0.0', new Uint8Array(200).fill(99))])
  await run('silent push', { push: { timeout: 500 } }, server, peer => raw(peer, '/ipfs/id/push/1.0.0'))
  await run('autonat streams', { nat: { maxInboundStreams: 1, protocolPrefix: 'mine' } }, server, async peer => {
    const all = []
    for (const name of ['mine', 'mine', 'libp2p']) {
      all.push(raw(peer, `/${name}/autonat/1.0.0`))
      await new Promise(resolve => setTimeout(resolve, 200))
    }
    return (await Promise.all(all)).map(([end]) => end === 'open')
  })
  // A peer that is reached through a relay, which limits what passes
  const relay = () => server({ relay: circuitRelayServer() })
  const behind = async (r, services) => {
    const node = await js.createLibp2p({
      addresses: { listen: [r.getMultiaddrs()[0] + '/p2p-circuit'] }, transports: [js.webSockets(), js.circuitRelayTransport()], connectionEncrypters: [js.noise()], streamMuxers: [js.yamux()],
      connectionGater: { denyDialMultiaddr: () => false }, services: { identify: js.identify(), ping: js.ping(), ...services }
    })
    for (let i = 0; i < 100 && !node.getMultiaddrs().length; i++) await new Promise(resolve => setTimeout(resolve, 50))
    return node
  }
  const answered = async (conn, protocol, bytes) => {
    const stream = await conn.newStream(protocol, { runOnLimitedConnection: true, signal: AbortSignal.timeout(3000) }).catch(() => null)
    if (!stream) return false
    const answer = new Promise(resolve => { stream.addEventListener('message', () => resolve(true)); stream.addEventListener('close', () => resolve(false)) })
    try { stream.send(bytes) } catch { return false }
    return Promise.race([answer, wait(2000)])
  }
  for (const runOnLimitedConnection of [undefined, true, false]) {
    const o = runOnLimitedConnection === undefined ? {} : { runOnLimitedConnection }
    await run('limited connection ' + (runOnLimitedConnection ?? 'by default'), { over: true, identify: o, push: { ...o, debounce: 10 }, ping: o, pubsub: o, dcutr: null }, relay, async r => {
      const far = await behind(r, { push: js.identifyPush(), pubsub: js.gossipsub({ runOnLimitedConnection: true }) })
      far.services.pubsub.subscribe('t')
      try {
        const seen = await page.evaluate(async addr => {
          node.services.pubsub.subscribe('t')
          globalThis.conn = await node.dial(api.multiaddr(addr), { signal: AbortSignal.timeout(5000) })
          await new Promise(resolve => setTimeout(resolve, 1500))
          const knows = await node.peerStore.get(conn.remotePeer).then(p => p.metadata.has('AgentVersion'), () => false)
          return [conn.limits != null, knows, await fails(() => node.services.ping.ping(conn.remotePeer)), await fails(() => node.services.identify.identify(conn)), node.services.pubsub.getSubscribers('t').length]
        }, String(far.getMultiaddrs()[0]))
        await page.evaluate(() => node.handle('/late', () => {}))
        await settle()
        const id = far.getPeers().find(p => !p.equals(r.peerId))
        return [seen, await far.peerStore.get(id).then(p => p.protocols.includes('/late'), () => false), await answered(far.getConnections(id)[0], '/ipfs/ping/1.0.0', new Uint8Array(32).fill(3))]
      } finally { await far.stop() }
    })
  }
  // A caller whose DCUtR we speak by hand: it names an address where nobody listens.
  for (const retries of [1, 2]) {
    await run('dcutr retries ' + retries, { relayed: true, dcutr: { retries, timeout: 1500 } }, relay, async r => {
      let asked = 0
      const caller = await behind(r, { dcutr: node => ({
        start: () => node.registrar.handle('/libp2p/dcutr', async stream => { asked++; await wait(200); stream.abort(Error('no')) }, { runOnLimitedConnection: true, maxInboundStreams: 10 }), stop () {}
      }) })
      try {
        await caller.dial(js.multiaddr(await page.evaluate(async () => { while (!node.getMultiaddrs().length) await new Promise(resolve => setTimeout(resolve, 50)); return String(node.getMultiaddrs()[0]) })))
        await wait(4500)
        return asked
      } finally { await caller.stop() }
    })
  }
  const all = { protocolPrefix: 'x', timeout: 700, maxInboundStreams: 3, maxOutboundStreams: 4 }
  await run('every option', {
    identify: { ...all, maxMessageSize: 4096, maxObservedAddresses: 3, maxListenAddresses: 5, runOnLimitedConnection: false, runOnConnectionOpen: true },
    push: { ...all, maxMessageSize: 4096, maxObservedAddresses: 3, maxListenAddresses: 5, runOnLimitedConnection: false, runOnSelfUpdate: true, concurrency: 2, debounce: 10 },
    ping: { ...all, runOnLimitedConnection: false }, fetch: all, dcutr: { timeout: 1, retries: 0, maxInboundStreams: 2, maxOutboundStreams: 2 },
    nat: { ...all, startupDelay: 1, refreshInterval: 1000, connectionThreshold: 50, maxMessageSize: 100 }
  }, null, () => page.evaluate(() => node.getProtocols().sort()))
  for (const name of ['dcutr', 'nat', 'ping']) {
    await run(name + ' without identify', { identify: null, dcutr: null, nat: null, ...{ [name]: {} } }, null, () => 'started')
    if (out[name + ' without identify']) out[name + ' without identify'] = out[name + ' without identify'][0] === 'ERROR' ? 'refused' : 'started'
  }
  return out
}

let bad = 0
await withPages(async (browser, open) => {
  const [a, b] = [await scenarios(await open(), '/reference.js'), await scenarios(await open(), '/index.js')]
  for (const name of Object.keys(a)) {
    const same = isDeepStrictEqual(a[name], b[name]) && a[name][0] !== 'ERROR'
    if (!same) bad++
    console.log(browser, name, same ? 'same' : 'DIFFERENT', same && !process.env.SHOW ? '' : '\n  js   ' + JSON.stringify(a[name]) + '\n  ours ' + JSON.stringify(b[name]))
  }
})
assert.equal(bad, 0)
