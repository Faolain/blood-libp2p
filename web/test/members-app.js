// The scenarios of members.js for what an application does with a node that reaches others through a server
import { all, at, bytes, each, next, open, outcome, pause, refused, rows, show, stack, tell, text, until, withNode, seeded } from './members.js'

const byText = (a, b) => JSON.stringify(a) < JSON.stringify(b) ? -1 : 1
const kinds = events => events.map(e => [e.type, show(e.detail)])
const answer = async (stream, data = 'hi') => { stream.send(bytes(data)); return text((await next(stream, 'message')).data) }

export const scenarios = {
  // Dials, queues, handlers, topologies and events
  async node (api, { addr }) {
    const names = ['start', 'stop', 'peer:connect', 'peer:disconnect', 'peer:identify', 'peer:update', 'peer:discovery', 'self:peer:update', 'connection:open', 'connection:close']
    let node, seen, components
    const extra = { start: false, services: { identify: api.identify(), mine: () => ({ value: 7 }), inspect: c => { components = c; return {} } } }
    node = await api.createLibp2p({ privateKey: await api.generateKeyPairFromSeed('Ed25519', new Uint8Array(32).fill(1)), ...stack(api), ...extra })
    seen = tell(node, ...names)
    const ma = api.multiaddr(addr)
    const stopped = [node.status, await node.isDialable(ma)]
    const starting = node.start()
    stopped.push(node.status)
    await starting
    stopped.push(node.status)
    try {
      at('topologies')
      const calls = []
      const filter = { has: peer => { calls.push(['has', show(peer)]); return false }, add: peer => calls.push(['add', show(peer)]), remove: peer => calls.push(['remove', show(peer)]) }
      const topology = { filter, notifyOnLimitedConnection: false, onConnect: (peer, conn) => { calls.push(['connect', show(peer), show(conn)]) }, onDisconnect: peer => { calls.push(['disconnect', show(peer)]) } }
      const id = await node.register('/t/echo', topology)
      let plain = 0
      const id2 = await node.register('/t/echo', { onConnect: () => { plain++ }, onDisconnect: () => { plain += 10 } })
      const skipped = await node.register('/t/echo', { filter: { has: () => true, add () {}, remove () {} }, onConnect: () => { plain += 100 } })
      const none = await node.register('/none', { onConnect: () => { plain += 1000 } })
      at('dials')
      const pending = [node.dial(ma), node.dial(ma)]
      await until(() => node.getDialQueue().length)
      const queue = node.getDialQueue().map(({ id, status, peerId, multiaddrs }) => [typeof id, status, show(peerId), show(multiaddrs)])
      const [c, twin] = await Promise.all(pending)
      const same = [c === twin, await node.dial(ma) === c, await node.dial(c.remotePeer) === c, await node.dial([ma]) === c, node.getDialQueue().length]
      await until(() => calls.length > 2 && plain)
      const progress = []
      const s = await node.dialProtocol(ma, ['/t/none', '/t/echo'], { onProgress: e => progress.push(e.type) })
      const dialled = [s.protocol, await answer(s), node.getConnections().length, progress, await outcome(() => node.dialProtocol(ma, [])), await refused(() => node.dialProtocol(ma, '/t/none'))]
      const lazy = await node.dialProtocol(ma, '/t/echo', { negotiateFully: false })
      const quick = [lazy.protocol, await answer(lazy)]
      const quick2 = await c.newStream('/t/echo', { negotiateFully: false })
      quick.push(quick2.protocol, await answer(quick2))
      const held = await node.dialProtocol(ma, '/t/hold', { maxOutboundStreams: 1 })
      const second = await refused(() => node.dialProtocol(ma, '/t/hold', { maxOutboundStreams: 1 }))
      const third = await refused(() => c.newStream('/t/hold', { maxOutboundStreams: 1 }))
      held.abort(Error('done'))
      at('forced')
      const forced = await node.dial(ma, { force: true })
      const force = [forced === c, node.getConnections().length, node.getConnections(c.remotePeer).length, node.getPeers().map(String)]
      await forced.close()
      const forced2 = await node.dialProtocol(ma, '/t/echo', { force: true })
      force.push(node.getConnections().length, await answer(forced2))
      const early = AbortSignal.abort(Error('early'))
      const signals = [await outcome(() => node.dial(ma, { signal: early, force: true })), await outcome(() => node.dialProtocol(ma, '/t/echo', { signal: early })), await outcome(() => c.newStream('/t/echo', { signal: early })), await outcome(() => node.isDialable(ma, { signal: early }))]
      at('handlers')
      const got = []
      const handler = (stream, connection) => { got.push([stream.protocol, stream.direction, connection.remotePeer.equals(c.remotePeer)]); stream.close() }
      const order = []
      const middleware = [(stream, connection, go) => { order.push(['one', stream.protocol, show(connection)]); go(stream, connection) }]
      await node.handle(['/m/1', '/m/2'], handler, { middleware, maxInboundStreams: 5 })
      const twice = [await outcome(() => node.handle('/m/1', handler)), await outcome(() => node.handle('/m/1', handler, { force: true })), await outcome(() => node.handle('/m/3', handler, { signal: early }))]
      const layer = (stream, connection, go) => { order.push(['use', stream.protocol]); go(stream, connection) }
      node.use('/m/2', layer)
      node.use('/t/echo', layer)
      const call = async protocol => { const s = await c.newStream('/t/call'); return answer(s, protocol) }
      const back = [await call('/m/1'), await call('/m/2'), await call('/m/none')]
      await until(() => got.length > 1)
      const through = await c.newStream('/t/echo')
      through.abort(Error('x'))
      node.unuse('/t/echo')
      node.unuse('/m/2')
      const n = order.length
      ;(await c.newStream('/t/echo')).abort(Error('x'))
      const record = components.registrar.getHandler('/m/2')
      const handlers = [node.getProtocols().includes('/m/1'), typeof record.handler, record.options.maxInboundStreams, record.options.middleware?.length]
      await node.unhandle(['/m/1', '/m/2'])
      handlers.push(node.getProtocols().includes('/m/1'), await call('/m/1'))
      const limits = [await outcome(() => node.handle('/m/4', () => {}, { maxInboundStreams: 1, maxOutboundStreams: 1 }))]
      const l1 = await node.dialProtocol(ma, '/t/hold')
      await node.handle('/t/hold', () => {}, { maxOutboundStreams: 1 })
      limits.push(await refused(() => node.dialProtocol(ma, '/t/hold')))
      l1.abort(Error('x'))
      await node.handle('/m/5', () => {}, { maxInboundStreams: 1 })
      limits.push(await call('/m/5'), await call('/m/5'))
      at('checks')
      const dialable = [await node.isDialable(ma), await node.isDialable(api.multiaddr('/ip4/127.0.0.1/tcp/1')), await node.isDialable([api.multiaddr('/ip4/127.0.0.1/tcp/1'), ma]), await node.isDialable(c.remotePeer), await outcome(() => node.isDialable(api.multiaddr('/dns4/example.com/tcp/443/wss')))]
      const keys = [show(await node.getPublicKey(node.peerId)), show(await node.getPublicKey(c.remotePeer)), await outcome(() => node.getPublicKey(node.peerId, { signal: early }))]
      const bad = [await refused(() => node.dial(node.peerId)), await refused(() => node.dial(api.multiaddr('/ip4/1.1.1.1/tcp/1'))), await refused(() => node.dial([])), await refused(() => node.dial(api.multiaddr('/ip4/127.0.0.1/tcp/1/ws'))), await refused(async () => node.dial(await seeded(api, 9)))]
      const errors = await outcome(() => node.dial([api.multiaddr('/ip4/127.0.0.1/tcp/1/ws'), api.multiaddr('/ip4/127.0.0.1/tcp/2/ws')]))
      const lists = [node.getMultiaddrs().map(String), node.getConnections().every(x => api.isConnection(x)), node.services.mine.value, Object.keys(node.services).sort(), api.isLibp2p(node), node[Symbol.toStringTag], show(node.metrics), typeof node.logger.forComponent]
      at('hang up')
      const closed = next(c, 'close')
      const hung = [await outcome(() => node.hangUp(ma)), c.status, await outcome(async () => node.hangUp(await seeded(api, 9))), node.getConnections().length, (await closed).local]
      await until(() => plain > 9)
      await pause(50)
      node.unregister(id); node.unregister(id2); node.unregister(skipped); node.unregister(none)
      await until(() => calls.length > 4)
      const before = calls.length
      const again = await node.dial(ma)
      await pause(100)
      const unregistered = calls.length - before
      const leaving = await again.newStream('/t/leave')
      const left = next(again, 'close')
      const last = next(leaving, 'close')
      leaving.send(bytes('x'))
      const remote = [(await left).local, again.status, typeof (await left).error, (await last).local, show((await last).error), leaving.status]
      // In js the end of the socket sometimes overtakes the message that the session broke, so it gets a few attempts.
      let ending
      for (let i = 0; i < 8 && ending?.at(-1) !== 'reset'; i++) {
        const third2 = await node.dial(ma)
        const cutting = await third2.newStream('/t/cut')
        const cut = next(third2, 'close')
        const other = next(cutting, 'close')
        cutting.send(bytes('x'))
        ending = [(await cut).local, third2.status, show((await cut).error), (await other).local, show((await other).error), cutting.status]
      }
      remote.push(...ending)
      await until(() => !node.getConnections().length)
      const heard = seen.length
      const extra = () => { throw Error('not again') }
      node.addEventListener('peer:connect', extra)
      const listeners = [node.listenerCount('peer:connect'), node.removeEventListener('peer:connect', extra), node.listenerCount('peer:connect'), node.dispatchEvent(new CustomEvent('mine')), node.safeDispatchEvent('other', { detail: 1 }), heard > 0]
      const quits = node.stop()
      stopped.push(node.status)
      await quits
      stopped.push(node.status)
      const identified = seen.find(e => e.type === 'peer:identify').detail
      const ident = Object.fromEntries(Object.keys(identified).sort().map(k => [k, k === 'signedPeerRecord' ? Object.keys(identified[k]).sort().map(k => [k, typeof identified.signedPeerRecord[k]]) : k === 'agentVersion' ? typeof identified[k] : show(identified[k]).replace?.(/\/tcp\/.*/, '') ?? show(identified[k])]))
      const updated = seen.filter(e => e.type.endsWith('peer:update')).map(e => [e.type, show(e.detail.peer.id), Object.keys(e.detail).sort()])
      const kindsOf = [...new Set(updated.map(u => JSON.stringify(u)))].sort()
      const count = Object.fromEntries(names.filter(n => !n.endsWith('update')).map(n => [n, seen.filter(e => e.type === n).length]))
      const opened = seen.filter(e => e.type.startsWith('connection') || e.type.startsWith('peer:c') || e.type.startsWith('peer:d'))
      return {
        ...rows('Libp2p', {
          status: stopped, start: stopped, stop: stopped, peerId: show(node.peerId), dial: [same, bad, errors], dialProtocol: dialled, hangUp: hung, getConnections: force, getPeers: force, getProtocols: handlers,
          getDialQueue: [queue, same], isDialable: dialable, getPublicKey: keys, getMultiaddrs: lists, services: lists, handle: [got, twice, back], unhandle: handlers, register: [calls, plain], unregister: [unregistered, calls],
          use: order.slice(0, n), unuse: order.length - n, ...Object.fromEntries(['addEventListener', 'removeEventListener', 'dispatchEvent', 'safeDispatchEvent', 'listenerCount'].map(k => [k, listeners]))
        }),
        ...rows('libp2p', { createLibp2p: lists, isLibp2p: lists }), ...rows('PendingDial', { id: queue[0]?.[0], status: queue[0]?.[1], peerId: queue[0]?.[2], multiaddrs: queue[0]?.[3] }),
        ...rows('DialOptions', { force, signal: signals }), ...rows('DialProtocolOptions', { force, signal: signals, negotiateFully: quick, maxOutboundStreams: second, onProgress: progress }), 'AbortOptions.signal': signals, 'IsDialableOptions.signal': signals,
        ...rows('NewStreamOptions', { signal: signals, negotiateFully: quick, maxOutboundStreams: third }), ...rows('StreamHandlerOptions', { force: twice, signal: twice, middleware: order.slice(0, n), maxInboundStreams: limits, maxOutboundStreams: limits }),
        ...rows('StreamHandlerRecord', { handler: handlers, options: handlers }), ...rows('Topology', { filter: [calls, plain], onConnect: calls, onDisconnect: [calls, plain] }), ...rows('TopologyFilter', { has: calls, add: calls, remove: calls }),
        ...rows('Connection', { id: [typeof c.id, c.id === twin.id], log: ['error', 'trace', 'newScope'].map(k => typeof c.log[k]), remoteAddr: String(c.remoteAddr), rtt: typeof c.rtt, newStream: dialled }), 'ConnectionEvents.close': [hung, remote],
        ...rows('Libp2pEvents', { ...count, 'connection:open': kinds(opened), 'connection:close': kinds(opened), 'peer:connect': kinds(opened), 'peer:disconnect': kinds(opened), 'peer:identify': ident, 'peer:update': kindsOf, 'self:peer:update': updated.find(u => u[0].startsWith('self')) }),
        ...rows('IdentifyResult', ident), ...rows('PeerUpdate', { peer: kindsOf, previous: kindsOf }), ...each('Libp2pInit Libp2pOptions', { services: lists, privateKey: show(node.peerId) }), 'Libp2pOptions.start': stopped
      }
    } finally { await node.stop() }
  },

  // Connections with limits
  async relay (api, { addr }) {
    const parts = () => stack(api, { transports: [api.webSockets(), api.circuitRelayTransport()], services: { identify: api.identify() } })
    const asked = []
    let deny = false
    const gater = { ...open, denyInboundRelayedConnection: (relay, remote) => { asked.push([show(relay), show(remote)]); return deny } }
    return withNode(api, { ...parts(), addresses: { listen: [addr + '/p2p-circuit'] }, connectionGater: gater }, async (a, ac) => {
      await until(() => a.getMultiaddrs().length)
      const [circuit] = a.getMultiaddrs()
      const handled = []
      await a.handle('/r/yes', stream => { handled.push('yes'); stream.close() }, { runOnLimitedConnection: true })
      await a.handle('/r/no', stream => { handled.push('no'); stream.close() })
      return withNode(api, { ...parts(), seed: 2 }, async b => {
        const told = []
        const seen = { onConnect: () => told.push('plain') }
        await b.register('/r/yes', seen)
        await b.register('/r/yes', { notifyOnLimitedConnection: true, onConnect: () => { told.push('limited') } })
        const c = await b.dial(circuit)
        const row = [c.direct, typeof c.limits.bytes, typeof c.limits.seconds, c.limits.bytes > 0n && c.limits.bytes <= 131072n, c.limits.seconds > 100 && c.limits.seconds <= 120, String(c.remoteAddr), c.encryption, c.multiplexer]
        await until(() => a.getConnections(b.peerId).length)
        const [back] = a.getConnections(b.peerId)
        const inbound = [back.direct, back.limits != null, typeof back.limits?.bytes, typeof back.limits?.seconds, back.direction]
        const streams = [await refused(() => c.newStream('/r/yes')), await refused(() => c.newStream('/r/yes', { runOnLimitedConnection: true })), await refused(() => b.dialProtocol(circuit, '/r/yes')), await refused(() => b.dialProtocol(circuit, '/r/yes', { runOnLimitedConnection: true }))]
        await outcome(async () => { const s = await c.newStream('/r/no', { runOnLimitedConnection: true }); await next(s, 'close') })
        await until(() => handled.length > 1 && told.length)
        const dialable = [await b.isDialable(circuit), await b.isDialable(circuit, { runOnLimitedConnection: false }), await b.isDialable(circuit, { runOnLimitedConnection: true })]
        await c.close()
        await until(() => !a.getConnections(b.peerId).length)
        deny = true
        const denied = [await refused(async () => { const c = await b.dial(circuit); await c.newStream('/r/yes', { runOnLimitedConnection: true }) }) !== 'no error', asked.at(-1), a.getConnections(b.peerId).length]
        const listening = [a.getMultiaddrs().map(String), ac.transportManager.getListeners().map(l => l.getAddrs().map(String))]
        await a.unlisten(api.multiaddr(addr + '/p2p-circuit'))
        listening.push(a.getMultiaddrs().map(String))
        return {
          'Connection.limits': [row, inbound], 'Connection.direct': [row, inbound], ...rows('ConnectionLimits', { bytes: row, seconds: row }), 'NewStreamOptions.runOnLimitedConnection': streams, 'DialProtocolOptions.runOnLimitedConnection': streams,
          'StreamHandlerOptions.runOnLimitedConnection': handled.sort(), 'IsDialableOptions.runOnLimitedConnection': dialable, 'Topology.notifyOnLimitedConnection': [...new Set(told)].sort(), 'ConnectionGater.denyInboundRelayedConnection': denied,
          'AddressManagerInit.listen': listening, 'Libp2p.unlisten': listening, 'Libp2p.getMultiaddrs': listening
        }
      })
    })
  },

  // Any relay that comes along will do, and a second muxer changes nothing for what the first one can carry.
  async anyRelay (api, { addr, plugins }) {
    const options = extra => stack(api, { transports: [api.webSockets(), api.circuitRelayTransport()], streamMuxers: [api.yamux(), plugins.mplex()], services: { identify: api.identify() }, ...extra })
    return withNode(api, options({ addresses: { listen: ['/p2p-circuit'] } }), async a => {
      const own = tell(a, 'self:peer:update')
      const before = a.getMultiaddrs().length
      const c = await a.dial(api.multiaddr(addr))
      await until(() => own.at(-1)?.detail.peer.addresses.length)
      const listening = [before, a.getMultiaddrs().map(String), own.at(-1)?.detail.peer.addresses.map(x => String(x.multiaddr)), c.multiplexer, (await a.peerStore.get(c.remotePeer)).tags.size > 0]
      const reached = await withNode(api, options({ seed: 2 }), async b => (await b.dial(a.getMultiaddrs()[0])).multiplexer)
      return { 'AddressManagerInit.listen': listening, 'Libp2p.getMultiaddrs': listening, ...each('Libp2pInit Libp2pOptions', { streamMuxers: [c.multiplexer, reached] }) }
    })
  },

  // What a gater may refuse, and with which error
  async gater (api, { addr }) {
    const out = {}
    const ma = api.multiaddr(addr)
    const args = {}
    const names = ['denyDialPeer', 'denyDialMultiaddr', 'denyOutboundConnection', 'denyOutboundEncryptedConnection', 'denyOutboundUpgradedConnection']
    await Promise.all(names.map(name => withNode(api, stack(api, { connectionGater: { ...open, [name]: async (...x) => { args[name] = x.map(v => v.remoteAddr ? 'maConn ' + v.remoteAddr : show(v)); return true } } }), async node => {
      out['ConnectionGater.' + name] = [await refused(() => node.dial(ma)), await refused(() => node.dial(ma)), args[name], node.getConnections().length, await outcome(() => node.isDialable(ma))]
    })))
    const peer = await seeded(api, 9)
    await withNode(api, stack(api, { connectionGater: { ...open, filterMultiaddrForPeer: async (peer, ma) => String(ma).includes('1.1.1.1') } }), async node => {
      const found = await node.peerStore.save(peer, { multiaddrs: [api.multiaddr('/ip4/1.1.1.1/tcp/1'), api.multiaddr('/ip4/2.2.2.2/tcp/1')] })
      out['ConnectionGater.filterMultiaddrForPeer'] = found.addresses.map(a => String(a.multiaddr))
    })
    // Without a gater, a page doesn't reach private addresses.
    await withNode(api, stack(api, { connectionGater: undefined }), async node => { Object.assign(out, each('Libp2pInit Libp2pOptions', { connectionGater: [await refused(() => node.dial(ma)), await node.isDialable(ma), await node.isDialable(api.multiaddr('/ip4/1.1.1.1/tcp/443/tls/ws'))] })) })
    return out
  },

  // Each option of the connection manager by what it changes
  async manager (api, { addr, plugins }) {
    const ma = api.multiaddr(addr)
    const local = n => api.multiaddr(`/ip4/127.0.0.1/tcp/${n}/ws`)
    const tcp = (host, port) => api.multiaddr(`/ip4/${host}/tcp/${port}/ws`)
    const use = (connectionManager, fn, extra = {}) => withNode(api, stack(api, { ...extra, connectionManager }), fn)
    const memory = (extra = {}) => ({ transports: [plugins.memory()], connectionEncrypters: [plugins.plaintext()], streamMuxers: [plugins.mplex()], connectionGater: open, connectionMonitor: { enabled: false }, ...extra })
    // A transport of the page that never answers, or only later
    const slow = seen => c => ({
      [api.transportSymbol]: true, [Symbol.toStringTag]: 'slow', dialFilter: list => list, listenFilter: () => [], createListener () {},
      dial: (ma, { signal }) => { seen.push(String(ma)); return new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })) }
    })
    const hanging = (connectionManager, fn) => { const seen = []; return withNode(api, memory({ transports: [slow(seen)], connectionManager }), node => fn(node, seen)) }
    const some = await Promise.all([1, 2, 3, 4].map(n => seeded(api, 20 + n)))
    const target = (i, n = 1) => api.multiaddr(`/ip4/4.4.4.${n}/tcp/4/p2p/${some[i]}`)
    const found = {}
    const wrong = {}
    await Promise.all([
      hanging({ addressSorter: (a, b) => String(a.multiaddr) < String(b.multiaddr) ? 1 : -1, addressDialTimeout: 30, dialTimeout: 2000 }, async (node, seen) => {
        const err = await refused(() => node.dial([target(0, 1), target(0, 3), target(0, 2)]))
        found.addressSorter = [err, seen]
        found.addressDialTimeout = [err, seen.length]
      }),
      hanging({ dialTimeout: 100 }, async node => {
        const from = Date.now()
        const err = await refused(() => node.dial(target(0)))
        found.dialTimeout = [err, Date.now() - from < 1500]
      }),
      hanging({ maxParallelDials: 2, maxDialQueueLength: 3, dialTimeout: 500 }, async (node, seen) => {
        const dials = some.slice(0, 3).map((p, i) => refused(() => node.dial(target(i))))
        await until(() => seen.length > 1)
        await pause(30)
        found.maxParallelDials = [seen.length, node.getDialQueue().map(d => d.status).sort()]
        found.maxDialQueueLength = await outcome(() => node.dial(target(3)))
        await Promise.all(dials)
      }),
      hanging({ maxPeerAddrsToDial: 2 }, async (node, seen) => { found.maxPeerAddrsToDial = [await outcome(() => node.dial([1, 2, 3].map(n => target(0, n)))), seen.length] }),
      use({ resolvers: { mine: { canResolve: ma => String(ma).startsWith('/dnsaddr/'), resolve: async (from, options) => { found.asked = [show(from), Object.keys(options).filter(k => ['dns', 'log', 'signal'].includes(k)).sort()]; return [ma] } } } }, async node => {
        const c = await node.dial(api.multiaddr('/dnsaddr/a.test'))
        found.resolvers = [found.asked, String(c.remoteAddr)]
      }),
      use({ connectionCloseTimeout: 1 }, async node => {
        const c = await node.dial(ma)
        const s = await c.newStream('/t/hold')
        s.send(bytes('x'))
        found.connectionCloseTimeout = [await outcome(async () => { await c.close(); return 'closed' }), ['closed', 'aborted'].includes(c.status)]
      }),
      use({ outboundStreamProtocolNegotiationTimeout: 1 }, async node => {
        const c = await node.dial(ma)
        await pause(20)
        found.outboundStreamProtocolNegotiationTimeout = typeof await refused(() => c.newStream(['/t/none', '/t/none2', '/t/echo']))
      }),
      ...Object.entries({ maxConnections: 0, allow: ['/ip4/1.1.1.1/xx'], deny: ['nonsense'] }).map(async ([key, value]) => { wrong[key] = await refused(() => use({ [key]: [].concat(value).length && Array.isArray(value) ? value : value }, () => {})) })
    ])
    delete found.asked
    at('inbound')
    // Connections that come in, over the page's memory transport
    const listener = (connectionManager, fn, extra = {}) => withNode(api, memory({ seed: 2, addresses: { listen: ['/memory/in'] }, connectionManager, ...extra }), fn)
    const from = (n, fn, extra = {}) => withNode(api, memory({ seed: 30 + n, ...extra }), fn)
    const enter = node => node.dial(api.multiaddr('/memory/in'))
    await listener({ maxConnections: 2 }, async node => {
      const pruned = tell(node, 'connection:prune')
      for (const i of [1, 2, 3]) await node.peerStore.merge(await seeded(api, 30 + i), { tags: { mine: { value: i === 1 ? 5 : i * 10 } } })
      await from(1, a => from(2, b => from(3, async c => {
        await enter(a); await enter(b); await outcome(() => enter(c))
        await until(() => pruned.length)
        await pause(50)
        found.maxConnections = [wrong.maxConnections, node.getConnections().length]
        found.prune = [pruned.length, pruned[0]?.detail.map(c => String(c.remotePeer))]
      })))
    })
    const lists = async (options, extra) => listener(options, node => from(1, async a => {
      const err = await refused(() => enter(a))
      await pause(20)
      return [err, node.getConnections().length]
    }), extra)
    found.maxIncomingPendingConnections = await lists({ maxIncomingPendingConnections: 0 })
    found.inboundUpgradeTimeout = await listener({ inboundUpgradeTimeout: 100 }, async (node, components) => {
      const [, inn] = plugins.multiaddrConnectionPair({ inbound: { remoteAddr: api.multiaddr('/memory/y') } })
      const from = Date.now()
      return [await refused(() => components.upgrader.upgradeInbound(inn, { signal: new AbortController().signal })), Date.now() - from < 2000]
    })
    const address = ip => ({ remoteAddr: api.multiaddr(`/ip4/${ip}/tcp/1`) })
    await listener({ allow: ['/ip4/1.1.1.1', '/ip4/2.2.0.0/ipcidr/16'], deny: ['/ip4/3.3.3.3', '/ip4/4.4.0.0/ipcidr/16'], maxIncomingPendingConnections: 4, inboundConnectionThreshold: 2 }, async (node, { connectionManager: m }) => {
      const ask = ip => m.acceptIncomingConnection(address(ip))
      found.deny = [ask('3.3.3.3'), ask('4.4.9.9'), wrong.deny]
      found.allow = [ask('1.1.1.1'), ask('1.1.1.1'), ask('1.1.1.1'), ask('2.2.7.7'), ask('5.5.5.5'), wrong.allow]
      m.afterUpgradeInbound(); m.afterUpgradeInbound(); m.afterUpgradeInbound(); m.afterUpgradeInbound()
      await pause(1100)
      found.inboundConnectionThreshold = [1, 2, 3].map(() => { const ok = m.acceptIncomingConnection(address('6.6.6.6')); if (ok) m.afterUpgradeInbound(); return ok })
    })
    found.inboundStreamProtocolNegotiationTimeout = await listener({ inboundStreamProtocolNegotiationTimeout: 50 }, node => from(1, async (a, components) => {
      const c = await enter(a)
      await node.handle('/x', () => {})
      const s = await c.newStream('/x')
      return s.protocol
    }))
    at('reconnects')
    // The server's peer is one to keep: its connection comes back, and gives up once it cannot.
    const keep = { [api.KEEP_ALIVE]: {} }
    await listener({}, async node => from(1, async a => {
      await a.peerStore.merge(node.peerId, { tags: { [api.KEEP_ALIVE]: { value: 1 } }, multiaddrs: [api.multiaddr('/memory/in')] })
      const c = await enter(a)
      const failure = tell(a, 'peer:reconnect-failure')
      c.abort(Error('gone'))
      const back = await until(() => a.getConnections().some(x => x !== c && x.status === 'open'))
      await node.stop()
      await until(() => failure.length)
      const row = [back, failure.map(e => show(e.detail))]
      Object.assign(found, { reconnectRetries: row, reconnectRetryInterval: row, reconnectBackoffFactor: row, maxParallelReconnects: row, failed: row })
    }, { connectionManager: { reconnectRetries: 2, reconnectRetryInterval: 20, reconnectBackoffFactor: 1.5, maxParallelReconnects: 1 } }))
    const { prune, failed, ...options } = found
    void keep
    return { ...rows('ConnectionManagerInit', options), ...rows('Libp2pEvents', { 'connection:prune': prune, 'peer:reconnect-failure': failed }), 'LoggerOptions.log': options.resolvers, ...rows('MultiaddrResolver', { canResolve: options.resolvers, resolve: options.resolvers }), ...each('Libp2pInit Libp2pOptions', { connectionManager: options.dialTimeout }) }
  },

  async monitor (api, { plugins }) {
    const local = extra => ({ transports: [plugins.memory()], connectionEncrypters: [plugins.plaintext()], streamMuxers: [plugins.mplex()], connectionGater: open, ...extra })
    const run = (connectionMonitor, answers, fn, name = 'mon') => withNode(api, local({ seed: 2, addresses: { listen: ['/memory/' + name] }, connectionMonitor: { enabled: false } }), async b => {
      const asked = []
      const protocol = `/${connectionMonitor?.protocolPrefix ?? 'ipfs'}/ping/1.0.0`
      await b.handle(protocol, stream => { asked.push(protocol); if (answers) stream.addEventListener('message', evt => stream.send(evt.data)) })
      return withNode(api, local({ connectionMonitor }), async a => {
        const c = await a.dial(api.multiaddr('/memory/' + name))
        await pause(400)
        return fn(c, asked)
      })
    })
    const [on, off, silent, kept, prefix] = await Promise.all([
      run({ pingInterval: 50 }, true, (c, asked) => [asked.length > 2, typeof c.rtt, c.status], 'on'),
      run({ enabled: false, pingInterval: 50 }, true, (c, asked) => [asked.length, typeof c.rtt], 'off'),
      run({ pingInterval: 50, pingTimeout: { minTimeout: 20, maxTimeout: 40, initialValue: 20 } }, false, (c, asked) => [asked.length > 0, c.status], 'silent'),
      run({ pingInterval: 50, pingTimeout: { minTimeout: 20, maxTimeout: 40 }, abortConnectionOnPingFailure: false }, false, (c, asked) => [asked.length > 0, c.status], 'kept'),
      run({ pingInterval: 50, protocolPrefix: 'mine' }, true, (c, asked) => [asked[0], c.status], 'prefix')
    ])
    return { ...rows('ConnectionMonitorInit', { pingInterval: on, enabled: off, pingTimeout: silent, abortConnectionOnPingFailure: kept, protocolPrefix: prefix }), 'Connection.rtt': [on, off], ...each('Libp2pInit Libp2pOptions', { connectionMonitor: [on, off] }) }
  },

  async addresses (api, { plugins }) {
    const local = extra => ({ transports: [plugins.memory()], connectionEncrypters: [plugins.plaintext()], streamMuxers: [plugins.mplex()], connectionMonitor: { enabled: false }, ...extra })
    const list = async (addresses, more = () => {}) => withNode(api, local({ addresses }), async (node, components) => { const extra = await more(node, components); return [node.getMultiaddrs().map(String).sort(), extra] })
    const seen = []
    const found = {
      listen: await list({ listen: ['/memory/one', '/memory/two'] }), announce: await list({ listen: ['/memory/one'], announce: ['/ip4/1.1.1.1/tcp/1', '/dns4/a.test/tcp/2'] }), appendAnnounce: await list({ listen: ['/memory/one'], appendAnnounce: ['/ip4/1.1.1.1/tcp/1'] }),
      announceFilter: await list({ listen: ['/memory/one'], appendAnnounce: ['/ip4/1.1.1.1/tcp/1'], announceFilter: addrs => { seen.push(addrs.map(String).sort()); return addrs.filter(a => String(a).includes('memory')) } })
    }
    found.noAnnounce = await list({ listen: ['/memory/one', '/memory/two'], noAnnounce: ['/memory/two'] })
    found.announceFilter.push(seen.at(-1))
    const observe = (node, { addressManager: m }) => {
      const observed = n => api.multiaddr(`/ip4/8.8.8.${n}/tcp/1`)
      for (const n of [1, 2, 3]) m.addObservedAddr(observed(n))
      m.confirmObservedAddr(observed(1))
      m.confirmObservedAddr(observed(3))
      return m.getAddressesWithMetadata().map(a => [String(a.multiaddr), a.verified, a.type]).sort()
    }
    found.maxObservedAddresses = await list({ listen: ['/memory/one'], maxObservedAddresses: 2 }, observe)
    const expiry = async (options) => list({ listen: ['/memory/one'], ...options }, (node, { addressManager: m }) => {
      const ma = api.multiaddr('/ip4/8.8.8.1/tcp/1')
      m.addObservedAddr(ma)
      const read = () => m.getAddressesWithMetadata().filter(a => a.type === 'observed').map(a => [a.verified, a.expires - Date.now() < 5000, typeof a.lastVerified])
      const before = read()
      m.confirmObservedAddr(ma)
      return [before, read()]
    })
    found.addressVerificationTTL = await expiry({ addressVerificationTTL: 1000 })
    found.addressVerificationRetry = await expiry({ addressVerificationRetry: 1000 })
    const mapped = await list({ listen: ['/memory/one'] }, (node, { addressManager: m }) => {
      m.addDNSMapping('a.test', ['1.1.1.1'])
      m.addPublicAddressMapping('192.168.1.1', 5, '9.9.9.9', 6, 'tcp')
      return m.getAddresses().map(String)
    })
    return { ...rows('AddressManagerInit', found), ...each('Libp2pInit Libp2pOptions', { addresses: [found.listen, found.announce, mapped] }) }
  },

  // What createLibp2p takes besides
  async options (api, { addr, plugins, record }) {
    const local = extra => ({ transports: [plugins.memory()], connectionEncrypters: [plugins.plaintext()], streamMuxers: [plugins.mplex()], connectionGater: open, connectionMonitor: { enabled: false }, ...extra })
    const found = {}
    const FT = api.FaultTolerance
    const start = (faultTolerance, listen) => refused(() => withNode(api, local({ addresses: { listen }, transportManager: { faultTolerance } }), () => {}))
    const tolerance = [await start(undefined, ['/ip4/1.1.1.1/tcp/1']), await start(FT.FATAL_ALL, ['/ip4/1.1.1.1/tcp/1', '/memory/f']), await start(FT.NO_FATAL, ['/ip4/1.1.1.1/tcp/1']), await start(FT.FATAL_ALL, [])]
    found.transportManager = tolerance
    const info = async nodeInfo => withNode(api, local({ nodeInfo }), (node, c) => [c.nodeInfo.name, c.nodeInfo.version, c.nodeInfo.userAgent])
    const infos = [await info({ name: 'app', version: '1.2.3' }), await info({ userAgent: 'mine/1' }), (await info()).map(x => typeof x)]
    found.nodeInfo = infos
    const datastore = new plugins.MemoryDatastore()
    const peer = await seeded(api, 9)
    await withNode(api, local({ datastore }), async node => { await node.peerStore.save(peer, { multiaddrs: [api.multiaddr('/ip4/1.1.1.1/tcp/1')], tags: { a: { value: 3 } } }); await node.peerStore.consumePeerRecord(record) })
    const keys = (await all(datastore.queryKeys({}))).map(String).filter(k => k.includes('peers')).sort()
    const other = await withNode(api, local({ datastore }), async node => { const p = await node.peerStore.get(peer); return [p.addresses.map(a => String(a.multiaddr)), [...p.tags].map(([k, v]) => [k, v.value]), (await node.peerStore.all()).length] })
    found.datastore = [keys, other]
    const expires = await withNode(api, local({ peerStore: { maxAddressAge: 50, maxPeerAge: 100, addressFilter: (id, ma) => String(ma).includes('ip4') } }), async node => {
      await node.peerStore.save(peer, { multiaddrs: [api.multiaddr('/ip4/1.1.1.1/tcp/1'), api.multiaddr('/ip6/::1/tcp/1')] })
      const first = (await node.peerStore.get(peer)).addresses.map(a => String(a.multiaddr))
      await pause(70)
      const second = await outcome(async () => (await node.peerStore.get(peer)).addresses.length)
      await pause(70)
      return [first, second, await outcome(async () => (await node.peerStore.get(peer)).addresses.length), await node.peerStore.has(peer)]
    })
    found.peerStore = expires
    const lines = []
    const scope = name => Object.assign((...args) => lines.push([name, String(args[0]).split(' ')[0]]), { error: (...args) => lines.push([name, 'error']), trace () {}, enabled: true, newScope: n => scope(name + ':' + n) })
    found.logger = await withNode(api, local({ logger: { forComponent: scope } }), async (node, c) => {
      const mine = node.logger.forComponent('page')
      mine('hello there')
      mine.newScope('part')('again')
      mine.error('bad')
      return [lines.filter(([n]) => n.startsWith('page')), c.logger === node.logger, lines.some(([n]) => n.startsWith('libp2p'))]
    })
    const asked = []
    const dns = { query: async (name, options) => { asked.push([name, show(options?.types)]); return { Status: 0, TC: false, RD: false, RA: false, AD: false, CD: false, Question: [], Answer: [{ name, type: 16, TTL: 1, data: `dnsaddr=${addr}` }] } } }
    found.dns = await withNode(api, stack(api, { dns }), async node => [String((await node.dial(api.multiaddr('/dnsaddr/a.test'))).remoteAddr), asked])
    // Routing and discovery in the hands of the page
    const id = await seeded(api, 11)
    const info2 = { id, multiaddrs: [api.multiaddr('/ip4/7.7.7.7/tcp/7')], routing: 'mine' }
    const given = []
    const router = {
      async findPeer (peer, options) { given.push(['findPeer', show(peer), show(options?.signal), options?.useNetwork, options?.useCache]); options?.onProgress?.(new CustomEvent('mine')); return info2 },
      async * getClosestPeers (key, options) { given.push(['getClosestPeers', show(key)]); yield info2 }
    }
    const content = {
      async provide (cid, options) { given.push(['provide', String(cid), show(options?.signal)]) }, async cancelReprovide (cid) { given.push(['cancelReprovide', String(cid)]) }, async * findProviders (cid, options) { given.push(['findProviders', String(cid), show(options?.trace)]); yield info2 },
      async put (key, value) { given.push(['put', show(key), show(value)]) }, async get (key) { given.push(['get', show(key)]); return Uint8Array.of(9) }
    }
    const cid = id.toCID()
    const discover = Object.assign(new api.TypedEventEmitter(), { [api.peerDiscoverySymbol]: true })
    const inService = Object.assign(new api.TypedEventEmitter(), { get [api.peerDiscoverySymbol] () { return this } })
    const serviceRouter = { [api.peerRoutingSymbol]: router, [api.contentRoutingSymbol]: content }
    const routing = async extra => withNode(api, local(extra), async (node, c) => {
      given.length = 0
      const events = []
      const discovered = tell(node, 'peer:discovery')
      const signal = new AbortController().signal
      const options = { signal, onProgress: e => events.push(e.type), useNetwork: false, useCache: false, trace: 'T' }
      const res = [
        await outcome(() => node.peerRouting.findPeer(id, options)), show(await all(node.peerRouting.getClosestPeers(Uint8Array.of(1), options))), await outcome(() => node.contentRouting.provide(cid, options)), await outcome(() => node.contentRouting.cancelReprovide(cid)),
        show(await all(node.contentRouting.findProviders(cid, options))), await outcome(() => node.contentRouting.put(bytes('/x/y'), Uint8Array.of(1), options)), await outcome(() => node.contentRouting.get(bytes('/x/y'), options))
      ]
      for (const d of [discover, inService]) d.safeDispatchEvent('peer', { detail: { id: await seeded(api, d === discover ? 12 : 13), multiaddrs: [api.multiaddr('/ip4/7.7.7.8/tcp/7')] } })
      await until(() => discovered.length > (extra.services ? 0 : 0), 500)
      await pause(50)
      const stored = await Promise.all([12, 13, 11].map(async n => outcome(async () => (await node.peerStore.get(await seeded(api, n))).addresses.map(a => String(a.multiaddr)))))
      return { res, given: [...given], events, discovered: discovered.map(e => show(e.detail)), stored, dialled: await refused(() => node.dial(id)) }
    })
    const init = await routing({ peerRouters: [() => router], contentRouters: [() => content], peerDiscovery: [() => discover] })
    const service = await routing({ services: { a: () => serviceRouter, b: () => inService } })
    const none = await withNode(api, local(), async node => [await outcome(() => node.peerRouting.findPeer(id)), await outcome(() => all(node.peerRouting.getClosestPeers(Uint8Array.of(1)))), await outcome(() => node.contentRouting.provide(cid)), await outcome(() => all(node.contentRouting.findProviders(cid))), await outcome(() => node.contentRouting.put(bytes('a'), bytes('b'))), await outcome(() => node.contentRouting.get(bytes('a')))])
    const row = n => [init.res[n], service.res[n], init.given, none]
    const wrong = [await refused(() => api.createLibp2p({ services: 3 })), await refused(() => withNode(api, local({ services: { bad: () => { throw Error('no') } } }), () => {}))]
    return {
      ...each('Libp2pInit Libp2pOptions', { ...found, peerRouters: init, contentRouters: init, peerDiscovery: init }), 'TransportManagerInit.faultTolerance': tolerance, ...rows('NodeInfo', { name: infos, version: infos, userAgent: infos }),
      ...rows('PeerRouting', { findPeer: row(0), getClosestPeers: row(1) }), ...rows('ContentRouting', { provide: row(2), cancelReprovide: row(3), findProviders: row(4), put: row(5), get: row(6) }), ...rows('Libp2p', { peerRouting: init, contentRouting: init, logger: found.logger, peerStore: found.datastore }),
      ...rows('RoutingOptions', Object.fromEntries(['useNetwork', 'useCache', 'signal', 'onProgress', 'trace'].map(k => [k, [init.given, init.events]]))), 'TraceOptions.trace': init.given, ...rows('Provider', { id: init.res[4], multiaddrs: init.res[4], routing: init.res[4] }), ...rows('PeerInfo', { id: init.res[0], multiaddrs: init.res[0] }),
      ...rows('PeerDiscovery', Object.fromEntries(['addEventListener', 'removeEventListener', 'dispatchEvent', 'safeDispatchEvent', 'listenerCount'].map(k => [k, [init.discovered, k === 'listenerCount' && discover.listenerCount('peer') > 0, typeof discover[k]]]))), 'PeerDiscoveryEvents.peer': init.discovered,
      'PeerDiscoveryProvider.[peerDiscoverySymbol]': service.discovered, 'PeerRoutingProvider.[peerRoutingSymbol]': service.given, 'ContentRoutingProvider.[contentRoutingSymbol]': service.given, 'Libp2pEvents.peer:discovery': [init.discovered, service.discovered, init.stored],
      ...rows('ComponentLogger', { forComponent: found.logger }), ...rows('Logger', Object.fromEntries(['error', 'trace', 'enabled', 'newScope'].map(k => [k, found.logger]))), 'libp2p.createLibp2p': wrong
    }
  },

  // The muxer by itself, over a pair of connections
  async muxer (api, { plugins }) {
    const parts = { logger: api.defaultLogger?.() ?? plugins.defaultLogger() }
    const pair = (outer = {}, inner = {}) => {
      const [a, b] = plugins.multiaddrConnectionPair({ outbound: { remoteAddr: api.multiaddr('/memory/x') }, inbound: { remoteAddr: api.multiaddr('/memory/y') } })
      const sent = []
      const send = a.send
      a.send = data => { sent.push(data.byteLength); return send.call(a, data) }
      return { a, b, sent, one: api.yamux(outer)(parts).createStreamMuxer(a), two: api.yamux(inner)(parts).createStreamMuxer(b) }
    }
    const first = pair()
    const arrived = []
    const hear = evt => arrived.push(evt.detail)
    first.two.addEventListener('stream', hear)
    const s = await first.one.createStream({ protocol: '/x', maxReadBufferLength: 5000, inactivityTimeout: 9999 })
    s.send(bytes('hi'))
    await until(() => arrived.length)
    arrived[0].addEventListener('message', () => {})
    arrived[0].send(bytes('back'))
    const back = text((await next(s, 'message')).data)
    const row = [first.one.protocol, first.one.status, s.protocol, s.direction, arrived[0].direction, show(arrived[0].protocol), back, first.one.streams.length, first.two.streams.length, ]
    const tuned1 = [s.maxReadBufferLength, s.inactivityTimeout]
    s.addEventListener('message', () => {})
    const early = await outcome(() => pair().one.createStream({ signal: AbortSignal.abort(Error('early')) }))
    const listeners = [first.two.listenerCount('stream'), first.two.removeEventListener('stream', hear), first.two.listenerCount('stream'), first.two.dispatchEvent(new CustomEvent('mine')), first.two.safeDispatchEvent('mine', { detail: 1 }), typeof first.two.addEventListener]
    first.two.addEventListener('stream', hear)
    await Promise.all([s.close(), arrived[0].close()])
    await until(() => !first.one.streams.length && arrived[0].status === 'closed')
    const closing = first.one.close()
    const closed = [s.status, arrived[0].status, first.one.status]
    await closing
    closed.push(first.one.status, first.one.streams.length, await refused(() => first.one.createStream()))
    await until(() => first.two.status === 'closed')
    closed.push(first.two.status)
    const second = pair()
    second.two.addEventListener('stream', () => {})
    const t = await second.one.createStream()
    second.one.abort(Error('enough'))
    const aborted = [second.one.status, t.status, second.one.streams.length, await refused(() => second.one.createStream())]
    const few = pair({ maxOutboundStreams: 2 })
    few.two.addEventListener('stream', () => {})
    const outbound = [await refused(() => few.one.createStream()), await refused(() => few.one.createStream()), await refused(() => few.one.createStream())]
    const strict = pair({}, { maxInboundStreams: 1 })
    strict.two.addEventListener('stream', () => {})
    const [ok, over] = [await strict.one.createStream(), await strict.one.createStream()]
    const reset = next(over, 'close')
    ok.send(bytes('a')); over.send(bytes('b'))
    const inbound = [(await reset).type, over.status, ok.status, strict.two.streams.length]
    const sizes = pair({ maxMessageSize: 2048 })
    let received = 0
    sizes.two.addEventListener('stream', evt => evt.detail.addEventListener('message', ({ data }) => { received += data.byteLength }))
    const big = await sizes.one.createStream()
    big.send(new Uint8Array(20000))
    await until(() => received === 20000)
    const message = [received, sizes.sent.every(n => n <= 2048)]
    const eager = pair({}, { maxEarlyStreams: 2 })
    for (let i = 0; i < 4; i++) (await outcome(() => eager.one.createStream().then(s => s.send(bytes('x')))))
    await pause(50)
    const earlyStreams = [eager.two.status, eager.two.streams.length]
    const tuned2 = (await pair().one.createStream({ maxWriteBufferLength: 77 })).maxWriteBufferLength
    const streams = pair({ streamOptions: { maxReadBufferLength: 7, maxWriteBufferLength: 100 } })
    const tuned = await streams.one.createStream()
    const options = [tuned.maxReadBufferLength, tuned.maxWriteBufferLength]
    return {
      ...rows('StreamMuxer', { protocol: row, status: [row, closed], streams: row, createStream: row, close: closed, abort: aborted, addEventListener: listeners, removeEventListener: listeners, dispatchEvent: listeners, safeDispatchEvent: listeners, listenerCount: listeners }),
      ...rows('CreateStreamOptions', { protocol: row, signal: early, maxReadBufferLength: tuned1[0], inactivityTimeout: tuned1[1], maxWriteBufferLength: tuned2 }), ...rows('StreamMuxerOptions', { maxOutboundStreams: outbound, maxInboundStreams: inbound, maxMessageSize: message, maxEarlyStreams: earlyStreams, streamOptions: options }), 'StreamMuxerEvents.stream': row, 'YamuxMuxerInit.maxEarlyStreams': earlyStreams
    }
  },

  // Metrics of @libp2p/simple-metrics, as a service gets at them
  async meters (api, { plugins }) {
    let latest
    const metrics = plugins.simpleMetrics({ intervalMs: 20, onMetrics: values => { latest = values } })
    const about = { label: 'which', help: 'What it is' }
    const buckets = { ...about, buckets: [1, 10] }
    const summary = { ...about, percentiles: [0.5], maxAgeSeconds: 600, ageBuckets: 5, pruneAgedBuckets: false, compressCount: 100 }
    return withNode(api, { metrics, services: { meters: ({ metrics: m }) => {
      const made = { m: m.registerMetric('m', about), mg: m.registerMetricGroup('mg', about), c: m.registerCounter('c', about), cg: m.registerCounterGroup('cg', about), h: m.registerHistogram('h', buckets), hg: m.registerHistogramGroup('hg', buckets), s: m.registerSummary('s', summary), sg: m.registerSummaryGroup('sg', summary) }
      m.registerMetric('cm', { ...about, calculate: () => 7 }); m.registerCounterGroup('ccg', { ...about, calculate: async () => ({ a: 8 }) })
      m.registerHistogram('ch', { ...buckets, calculate: () => 9 }); m.registerSummary('cs', { ...summary, calculate: () => 10 })
      return made
    } } }, async node => {
      const { m, mg, c, cg, h, hg, s, sg } = node.services.meters
      const read = async () => { latest = undefined; await until(() => latest); return show(Object.fromEntries(['m', 'mg', 'c', 'cg', 'h', 'hg', 's', 'sg', 'cm', 'ccg', 'ch', 'cs'].map(k => [k, latest[k]]))) }
      m.update(5); m.increment(2); m.decrement(1)
      mg.update({ a: 5, b: 1 }); mg.increment({ a: 2, b: true }); mg.decrement({ a: 1 })
      c.increment(); c.increment(4); cg.increment({ a: 3, b: true })
      for (const x of [h, s]) for (const n of [1, 5, 50]) x.observe(n)
      for (const x of [hg, sg]) for (const n of [1, 5, 50]) x.observe({ a: n })
      const first = await read()
      const timers = [m.timer(), mg.timer('a'), h.timer(), hg.timer('a'), s.timer(), sg.timer('a')].map(stop => [typeof stop, show(stop())])
      for (const x of [m, mg, c, cg, h, hg, s, sg]) x.reset()
      const all = [first, timers, await read()]
      const members = (types, names) => each(types, Object.fromEntries(names.split(' ').map(k => [k, all])))
      return {
        ...members('Metric MetricGroup', 'update increment decrement reset timer'), ...members('Counter CounterGroup', 'increment reset'), ...members('Histogram HistogramGroup Summary SummaryGroup', 'observe reset timer'),
        ...members('MetricOptions', 'label help'), ...members('CalculatedMetricOptions', 'calculate label help'), ...members('HistogramOptions', 'buckets label help'), ...members('CalculatedHistogramOptions', 'calculate buckets label help'),
        ...members('SummaryOptions', 'percentiles maxAgeSeconds ageBuckets pruneAgedBuckets compressCount label help'), ...members('CalculatedSummaryOptions', 'calculate percentiles maxAgeSeconds ageBuckets pruneAgedBuckets compressCount label help')
      }
    })
  },

  // Signed records made with a node's key, and those it keeps
  async records (api, { plugins, addr }) {
    const { RecordEnvelope, PeerRecord } = plugins
    let c
    return withNode(api, { ...stack(api, { services: { identify: api.identify(), get: x => { c = x; return {} } } }) }, async node => {
      const record = new PeerRecord({ peerId: node.peerId, multiaddrs: [api.multiaddr('/ip4/1.1.1.1/tcp/1')], seqNumber: 7n })
      const sealed = await RecordEnvelope.seal(record, c.privateKey)
      const other = await RecordEnvelope.openAndCertify(sealed.marshal(), PeerRecord.DOMAIN)
      const read = PeerRecord.createFromProtobuf(other.payload)
      const info = await new Promise(resolve => { node.addEventListener('peer:identify', evt => resolve(evt.detail), { once: true }); node.dial(api.multiaddr(addr)) })
      const stored = await until(async () => (await node.peerStore.get(info.peerId)).peerRecordEnvelope)
      const kept = await RecordEnvelope.openAndCertify((await node.peerStore.get(info.peerId)).peerRecordEnvelope, PeerRecord.DOMAIN)
      const theirs = PeerRecord.createFromProtobuf(kept.payload)
      const signed = [show(info.signedPeerRecord.addresses), typeof info.signedPeerRecord.seq, info.signedPeerRecord.seq === theirs.seqNumber, String(theirs.peerId), stored]
      const envelope = [show(other.publicKey), show(other.payloadType), show(other.payload), show(other.signature), show(other.marshal()), await other.validate(PeerRecord.DOMAIN), await other.validate('wrong'), other.equals(sealed), other.equals()]
      const inside = [read.domain, show(read.codec), show(read.marshal()), read.equals(record), String(read.peerId), read.peerId.equals(node.peerId)]
      return {
        ...rows('Envelope', Object.fromEntries(['publicKey', 'payloadType', 'payload', 'signature', 'marshal', 'validate', 'equals'].map(k => [k, envelope]))), ...rows('Record', Object.fromEntries(['domain', 'codec', 'marshal', 'equals'].map(k => [k, inside]))),
        ...rows('SignedPeerRecord', { addresses: signed, seq: signed }), 'Peer.peerRecordEnvelope': signed
      }
    })
  },

  // What is left: listeners that fail, an encrypter that brings its muxer, the phases of a node
  async rest (api, { plugins, addr }) {
    const local = extra => ({ transports: [plugins.memory()], connectionEncrypters: [plugins.plaintext()], streamMuxers: [plugins.mplex()], connectionGater: open, connectionMonitor: { enabled: false }, ...extra })
    let listener
    const failing = c => Object.assign(Object.create(plugins.memory()(c)), { createListener: options => { listener = plugins.memory()(c).createListener(options); return listener } })
    const failed = await withNode(api, local({ transports: [failing], addresses: { listen: ['/memory/z'] } }), async node => {
      const closes = tell(node, 'transport:close')
      listener.safeDispatchEvent('error', { detail: Error('broken') })
      await pause(20)
      return [closes.length, node.getMultiaddrs().map(String), node.status]
    })
    // The extensions of Noise belong to an encrypter. A muxer that it hands over is used without asking again.
    const bringing = c => {
      const inner = plugins.plaintext()(c)
      const muxer = plugins.mplex()(c)
      const secure = name => async (...args) => ({ ...await inner[name](...args), streamMuxer: { protocol: '/brought', createStreamMuxer: conn => Object.assign(muxer.createStreamMuxer(conn), { protocol: '/brought' }) }, remoteExtensions: { webtransportCerthashes: [] } })
      return { protocol: '/bringing', secureInbound: secure('secureInbound'), secureOutbound: secure('secureOutbound') }
    }
    const brought = await withNode(api, local({ seed: 2, connectionEncrypters: [bringing], addresses: { listen: ['/memory/y'] } }), async b => withNode(api, local({ connectionEncrypters: [bringing] }), async a => {
      await b.handle('/e', stream => stream.close())
      const steps = []
      const c = await a.dial(api.multiaddr('/memory/y'), { onProgress: e => steps.push(e.type) })
      return [c.multiplexer, steps, (await c.newStream('/e')).protocol]
    }))
    const node = await api.createLibp2p({ start: false })
    const phases = ['beforeStart', 'start', 'afterStart', 'beforeStop', 'stop', 'afterStop'].map(k => typeof node[k])
    const listening = await withNode(api, stack(api), async node => {
      const c = await node.dial(api.multiaddr(addr))
      const seen = []
      const fn = evt => seen.push(evt.type)
      const once = evt => seen.push('once ' + evt.type)
      c.addEventListener('close', fn)
      c.addEventListener('mine', once, { once: true })
      const counts = [c.listenerCount('close'), c.listenerCount('mine'), c.dispatchEvent(new CustomEvent('mine')), c.safeDispatchEvent('mine'), c.listenerCount('mine')]
      c.addEventListener('mine', fn)
      c.removeEventListener('mine', fn)
      c.dispatchEvent(new CustomEvent('mine'))
      await c.close()
      return [counts, seen]
    })
    const target = [String(api.multiaddr('/ip4/1.1.1.1')), String(await seeded(api, 1))]
    return {
      'ListenerEvents.error': failed, ...rows('SecuredConnection', { streamMuxer: brought, remoteExtensions: brought }), ...rows('Libp2p', { beforeStart: phases, afterStart: phases, beforeStop: phases, afterStop: phases }), 'DialTarget.toString': target,
      ...rows('Connection', Object.fromEntries(['addEventListener', 'removeEventListener', 'dispatchEvent', 'safeDispatchEvent', 'listenerCount'].map(k => [k, listening])))
    }
  }
}
