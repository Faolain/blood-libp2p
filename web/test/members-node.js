// The scenarios of members.js that need a whole node
import { all, at, bytes, each, next, open, outcome, pause, refused, rows, show, stack, tell, text, until, withNode, seeded } from './members.js'

// Two nodes in the page, by a transport, an encrypter and a muxer that are no part of either library
const local = (api, plugins, extra = {}) => ({
  transports: [plugins.memory()], connectionEncrypters: [plugins.plaintext()], streamMuxers: [plugins.mplex()], connectionGater: open, connectionMonitor: { enabled: false }, ...extra
})
const pair = (api, plugins, first, second, fn) => withNode(api, local(api, plugins, { seed: 2, addresses: { listen: ['/memory/b'] }, ...second }), (b, bc) =>
  withNode(api, local(api, plugins, first), (a, ac) => fn(a, b, ac, bc)))
const b = '/memory/b'

// Notes what a node asks of metrics
function recorder () {
  const calls = { registered: {}, used: {}, traced: {}, conns: [], streams: [], options: [], run: [] }
  const kinds = { Metric: ['update', 'increment', 'decrement', 'reset', 'timer'], Counter: ['increment', 'reset'], Histogram: ['observe', 'reset', 'timer'], Summary: ['observe', 'reset', 'timer'] }
  const metrics = {
    trackMultiaddrConnection: c => calls.conns.push(c), trackProtocolStream: s => calls.streams.push([s.protocol, s.direction]),
    traceFunction (name, fn, options) {
      calls.traced[name] = Object.keys(options ?? {}).sort()
      calls.options.push([name, options])
      return (...args) => { calls.run.push(name); return fn(...args) }
    },
    createTrace: () => 'trace'
  }
  for (const [kind, methods] of Object.entries(kinds)) {
    for (const group of ['', 'Group']) {
      metrics['register' + kind + group] = (name, options = {}) => {
        (calls.registered[kind + group] ??= []).push([name, Object.keys(options).sort(), options])
        if (options.calculate) return
        return Object.fromEntries(methods.map(m => [m, (...args) => { (calls.used[`${name}.${m}`] ??= []).push(show(args)); return m === 'timer' ? () => {} : undefined }]))
      }
    }
  }
  return { calls, metrics }
}

export const scenarios = {
  async metrics (api, { addr }) {
    const { calls, metrics } = recorder()
    let given
    const router = { [api.peerRoutingSymbol]: { async findPeer (id) { return { id, multiaddrs: [api.multiaddr('/ip4/1.1.1.1/tcp/1')] } }, async * getClosestPeers (key) { yield { id: await seeded(api, 9), multiaddrs: [api.multiaddr('/ip4/1.1.1.1/tcp/1')] } } } }
    const seen = await withNode(api, stack(api, { metrics: c => { given = ['logger', 'peerId', 'events'].map(k => typeof c[k]); return metrics }, services: { router: () => router } }), async (node, components) => {
      const c = await node.dial(api.multiaddr(addr))
      const s = await c.newStream('/t/echo')
      s.abort(Error('x'))
      await outcome(() => node.dial(api.multiaddr('/ip4/127.0.0.1/tcp/1/ws')))
      await node.peerRouting.findPeer(await seeded(api, 9))
      await all(node.peerRouting.getClosestPeers(Uint8Array.of(0, 1, 2)))
      // What the calculated ones say
      const ours = /^libp2p_(connection_manager_(connections|protocol_streams_total)$|connection_manager_protocol|dial_queue)/
      const calculated = {}
      for (const [kind, list] of Object.entries(calls.registered)) {
        for (const [name, , options] of list) if (options.calculate && ours.test(name)) calculated[kind + ' ' + name] = typeof await options.calculate()
      }
      return { calculated, same: node.metrics === components.metrics, identity: node.metrics === metrics }
    })
    // The transports, noise, yamux and the services register names of their own.
    // js-libp2p names a metric for its reconnect queue, but never hands that the metrics.
    const core = /^libp2p_(connection_manager|connection_monitor|dial_queue|registrar|transport_manager|upgrader|inbound|outbound)/
    const names = kind => (calls.registered[kind] ?? []).filter(([n]) => core.test(n)).map(([n, o]) => [n, o]).sort()
    const used = Object.keys(calls.used).filter(k => core.test(k)).sort()
    const methods = [...new Set(used.map(k => k.split('.')[1]))].sort()
    const attributes = Object.fromEntries(calls.options.filter(([n]) => n.startsWith('libp2p.peerRouting')).map(([n, o]) => [n, [o.optionsIndex, show(o.getAttributesFromArgs?.([Uint8Array.of(0, 1, 2), {}], { a: 1 })), show(o.getAttributesFromYieldedValue?.({ id: 'x' }, { peers: ['y'] }, 0)), typeof o.getAttributesFromReturnValue]]))
    const [conn] = calls.conns
    const found = {
      trackMultiaddrConnection: [calls.conns.length > 0, conn?.direction, String(conn?.remoteAddr)], trackProtocolStream: calls.streams.filter(([p]) => p?.startsWith('/t/')),
      traceFunction: [calls.traced, calls.run], createTrace: 'never called by the core'
    }
    for (const kind of ['Metric', 'Counter', 'Histogram', 'Summary']) for (const g of ['', 'Group']) found['register' + kind + g] = names(kind + g)
    return {
      ...rows('Metrics', found), 'Libp2p.metrics': [given, seen.same, seen.identity], ...each('Libp2pInit Libp2pOptions', { metrics: [given, seen.same] }),
      ...rows('CalculatedMetricOptions', { calculate: seen.calculated, label: names('MetricGroup'), help: names('MetricGroup') }), ...rows('MetricOptions', { label: names('CounterGroup'), help: names('CounterGroup') }),
      ...rows('CounterGroup', { increment: used }), ...rows('MetricGroup', { update: methods }), ...rows('TraceFunctionOptions', { optionsIndex: attributes, getAttributesFromArgs: attributes, getAttributesFromReturnValue: attributes }),
      ...rows('TraceGeneratorFunctionOptions', { optionsIndex: attributes, getAttributesFromArgs: attributes, getAttributesFromYieldedValue: attributes, getAttributesFromReturnValue: attributes })
    }
  },

  // Everything that a transport of the page sees of a node, and a node of it
  async transport (api, { plugins }) {
    const given = { dial: [], listen: [], filters: [] }
    const watched = (init) => components => {
      const inner = plugins.memory(init)(components)
      return new Proxy(inner, {
        get (target, name) {
          if (name === 'dial') return (ma, options) => { given.dial.push([String(ma), ['signal', 'upgrader', 'onProgress'].filter(k => k in options), typeof options.upgrader?.upgradeOutbound, show(options.signal)]); return target.dial(ma, options) }
          if (name === 'createListener') return options => { given.listen.push([Object.keys(options), typeof options.upgrader?.upgradeInbound]); return target.createListener(options) }
          if (name === 'dialFilter' || name === 'listenFilter') return addrs => { given.filters.push([name, addrs.map(String)]); return target[name](addrs) }
          const value = target[name]
          return typeof value === 'function' ? value.bind(target) : value
        }
      })
    }
    const protectedConns = []
    const progress = []
    const conns = {}
    const gater = side => ({ denyDialMultiaddr: () => false, ...Object.fromEntries(['denyInboundConnection', 'denyOutboundConnection', 'denyInboundEncryptedConnection', 'denyOutboundEncryptedConnection', 'denyInboundUpgradedConnection', 'denyOutboundUpgradedConnection'].map(k => [k, (...args) => { (conns[k] ??= []).push(args.map(show)); conns.last = args.at(-1); return false }])) })
    return pair(api, plugins, { transports: [watched()], connectionGater: gater(), connectionProtector: () => ({ protect: async (conn, options) => { protectedConns.push([show(conn.remoteAddr), show(options?.signal)]); return conn } }) }, { transports: [watched()], connectionGater: gater() }, async (a, b1, ac, bc) => {
      const happened = tell(b1, 'transport:listening', 'transport:close', 'connection:open', 'connection:close', 'peer:connect', 'peer:disconnect')
      const mine = tell(a, 'transport:listening', 'transport:close', 'connection:open', 'connection:close', 'peer:connect', 'peer:disconnect', 'peer:discovery', 'peer:identify', 'self:peer:update')
      const [listener] = bc.transportManager.getListeners()
      const c = await a.dial(api.multiaddr(b), { onProgress: evt => progress.push(evt.type), signal: AbortSignal.timeout(5000) })
      await until(() => b1.getConnections().length)
      const [back] = b1.getConnections()
      const maConn = conns.last
      await b1.handle('/p/1', stream => { stream.addEventListener('message', evt => stream.send(evt.data)) })
      const s = await c.newStream('/p/1')
      s.send(bytes('through the page'))
      const echoed = text((await next(s, 'message')).data)
      const both = [c, back].map(x => [x.direction, x.encryption, x.multiplexer, x.direct, show(x.limits), x.status, typeof x.rtt, String(x.remotePeer), x.streams.length, Object.keys(x.timeline).sort()])
      const more = [await outcome(() => b1.listen(api.multiaddr('/memory/c'))), b1.getMultiaddrs().map(String), await refused(() => b1.listen(api.multiaddr('/ip4/1.1.1.1/tcp/1'))), bc.transportManager.getAddrs().map(String)]
      await b1.unlisten(api.multiaddr('/memory/c'))
      const closed = next(c, 'close')
      const status = []
      const closing = c.close()
      status.push(c.status)
      await closing
      status.push(c.status, show((({ type, local, error }) => ({ type, local, error }))(await closed)), await outcome(() => c.newStream('/p/1')), await outcome(() => c.close()), typeof c.timeline.close, c.streams.length, s.status)
      await until(() => !b1.getConnections().length)
      const again = await a.dial(api.multiaddr(b))
      const abortion = next(again, 'close')
      again.abort(Error('page says so'))
      const aborted = [again.status, show((({ local, error }) => ({ local, error }))(await abortion))]
      await until(() => !b1.getConnections().length)
      const [transport] = ac.transportManager.getTransports()
      const shape = [transport[Symbol.toStringTag], transport[api.transportSymbol], api.isTransport(transport), String(ac.transportManager.dialTransportForMultiaddr(api.multiaddr(b))?.[Symbol.toStringTag]), show(ac.transportManager.listenTransportForMultiaddr(api.multiaddr('/ip4/1.1.1.1/tcp/1')))]
      const listening = [listener.getAddrs().map(String), typeof listener.updateAnnounceAddrs, listener.listenerCount('close') > 0]
      const events = xs => xs.map(e => [e.type, e.type.startsWith('transport') ? 'listener' : show(e.detail)])
      const ended = tell(listener, 'close')
      await b1.stop()
      const names = ['status', 'direction', 'timeline', 'remoteAddr', 'readBufferLength', 'writeBufferLength', 'writableNeedsDrain', 'readableEnded', 'inactivityTimeout', 'maxReadBufferLength', 'maxWriteBufferLength', 'log', 'send', 'push', 'unshift', 'pause', 'resume', 'onDrain', 'close', 'abort', 'addEventListener', 'removeEventListener', 'dispatchEvent', 'safeDispatchEvent', 'listenerCount']
      const conn = Object.fromEntries(names.map(k => [k, k === 'timeline' ? Object.keys(maConn[k]).sort() : k === 'log' ? 'function' : show(maConn[k])]))
      const flow = [echoed, progress]
      return {
        ...rows('Transport', { dial: given.dial, createListener: given.listen, dialFilter: given.filters, listenFilter: given.filters, '[toStringTag]': shape, '[transportSymbol]': shape }),
        'DialTransportOptions.upgrader': given.dial, 'DialTransportOptions.signal': given.dial, 'DialTransportOptions.onProgress': [given.dial, progress], 'CreateListenerOptions.upgrader': given.listen,
        ...rows('Listener', { listen: more, getAddrs: listening, updateAnnounceAddrs: listening, listenerCount: listening, close: [ended.length, bc.transportManager.getListeners().length], addEventListener: events(happened), removeEventListener: listening, dispatchEvent: ended.length, safeDispatchEvent: ended.length }),
        ...rows('ListenerEvents', { listening: events(happened), close: events(happened) }), ...rows('MultiaddrConnection', { ...conn, '[asyncIterator]': typeof maConn[Symbol.asyncIterator] }), ...rows('MultiaddrConnectionTimeline', { open: conn.timeline, close: conn.timeline, upgraded: conn.timeline }),
        'ConnectionProtector.protect': protectedConns, ...each('Libp2pInit Libp2pOptions', { connectionProtector: protectedConns, transports: flow, connectionEncrypters: both, streamMuxers: both, connectionGater: conns.denyOutboundConnection }),
        ...rows('ConnectionGater', Object.fromEntries(Object.entries(conns).filter(([k]) => k !== 'last'))),
        ...rows('Connection', { encryption: both, multiplexer: both, direction: both, direct: both, limits: both, streams: [both, status], timeline: [both, status], status: [both, status], remotePeer: both, close: status, abort: aborted, newStream: flow }), 'ConnectionEvents.close': [status, aborted],
        ...rows('Libp2pEvents', { 'transport:listening': events(happened), 'transport:close': events(happened), 'connection:open': events(mine), 'connection:close': events(mine), 'peer:connect': events(mine), 'peer:disconnect': events(mine), 'self:peer:update': events(mine) }),
        ...rows('Libp2p', { listen: more, unlisten: events(happened), getMultiaddrs: more, status: [a.status, b1.status] }), 'InboundConnectionUpgradeEvents.type': progress
      }
    })
  },

  // The upgrader in the hands of a page
  async upgrader (api, { plugins }) {
    return pair(api, plugins, {}, {}, async (a, b1, ac, bc) => {
      const [out, inn] = plugins.multiaddrConnectionPair({ outbound: { remoteAddr: api.multiaddr(`/memory/x/p2p/${b1.peerId}`) }, inbound: { remoteAddr: api.multiaddr('/memory/y') } })
      const steps = { outbound: [], inbound: [] }
      const note = side => e => steps[side].push(e.type)
      const signal = AbortSignal.timeout(5000)
      const [c] = await Promise.all([ac.upgrader.upgradeOutbound(out, { signal, onProgress: note('outbound'), limits: { bytes: 5n } }), bc.upgrader.upgradeInbound(inn, { signal, onProgress: note('inbound') })])
      const plain = [c.encryption, c.multiplexer, show(c.limits), c.status, a.getConnections().length, b1.getConnections().length, String(c.remoteAddr), String(c.remotePeer)]
      const limited = [await refused(() => c.newStream('/p/1')), await refused(() => c.newStream('/p/1', { runOnLimitedConnection: true }))]
      await c.close()
      // A connection that is secure already, with a muxer of its own
      const [out2, inn2] = plugins.multiaddrConnectionPair({ outbound: { remoteAddr: api.multiaddr(`/memory/x`) }, inbound: { remoteAddr: api.multiaddr('/memory/y') } })
      const muxerFactory = plugins.mplex()(ac)
      const skip = { skipEncryption: true, skipProtection: true, muxerFactory, signal }
      const bare = await outcome(() => ac.upgrader.upgradeOutbound(out2, skip))
      const [c2] = await Promise.all([ac.upgrader.upgradeOutbound(out2, { ...skip, remotePeer: b1.peerId }), bc.upgrader.upgradeInbound(inn2, { ...skip, muxerFactory: plugins.mplex()(bc), remotePeer: a.peerId })])
      const native = [bare, c2.encryption, c2.multiplexer, c2.status, String(c2.remotePeer), c2.direction]
      await c2.close()
      const [out3, inn3] = plugins.multiaddrConnectionPair({ outbound: { remoteAddr: api.multiaddr(`/memory/x`) }, inbound: { remoteAddr: api.multiaddr('/memory/y') } })
      const [c3] = await Promise.all([ac.upgrader.upgradeOutbound(out3, { ...skip, remotePeer: b1.peerId, initiator: false }), bc.upgrader.upgradeInbound(inn3, { ...skip, muxerFactory: plugins.mplex()(bc), remotePeer: a.peerId })])
      const initiator = c3.direction
      await c3.close()
      const wrong = plugins.multiaddrConnectionPair({ outbound: { remoteAddr: api.multiaddr(`/memory/x/p2p/${await seeded(api, 9)}`) } })
      const mistaken = await Promise.allSettled([ac.upgrader.upgradeOutbound(wrong[0], { signal }), bc.upgrader.upgradeInbound(wrong[1], { signal })])
      const late = plugins.multiaddrConnectionPair({ outbound: { remoteAddr: api.multiaddr('/memory/x') } })
      const stopped = await refused(() => ac.upgrader.upgradeOutbound(late[0], { signal: AbortSignal.timeout(50) }))
      const own = new AbortController()
      const inbound = ac.upgrader.createInboundAbortSignal(own.signal)
      const before = [inbound.aborted, show(inbound.reason), typeof inbound.clear, typeof inbound.addEventListener, inbound.onabort]
      const heard = tell(inbound, 'abort')
      own.abort(Error('mine'))
      const after = [inbound.aborted, show(inbound.reason), heard.length, await outcome(() => inbound.throwIfAborted()), show(inbound.clear())]
      const encrypters = [...ac.upgrader.getConnectionEncrypters()].map(([k, v]) => [k, v.protocol, typeof v.secureInbound, typeof v.secureOutbound])
      const muxers = [...ac.upgrader.getStreamMuxers()].map(([k, v]) => [k, v.protocol, typeof v.createStreamMuxer])
      const fails = [mistaken[0].reason?.name, stopped]
      const clear = [before, after]
      return {
        ...rows('Upgrader', { createInboundAbortSignal: clear, getConnectionEncrypters: encrypters, getStreamMuxers: muxers, upgradeOutbound: [plain, native, fails], upgradeInbound: [plain, native] }),
        ...rows('ClearableSignal', Object.fromEntries(['aborted', 'addEventListener', 'clear', 'dispatchEvent', 'onabort', 'reason', 'removeEventListener', 'throwIfAborted'].map(k => [k, clear]))),
        ...each('UpgraderOptions UpgraderWithoutEncryptionOptions', { initiator, limits: [plain, limited], muxerFactory: native, onProgress: steps, signal: fails, skipProtection: native, skipEncryption: native, remotePeer: native }),
        ...rows('InboundConnectionUpgradeEvents', { type: steps.inbound, detail: steps.inbound.length }), ...rows('OutboundConnectionUpgradeEvents', { type: steps.outbound, detail: steps.outbound.length }),
        ...rows('ConnectionEncrypter', { protocol: encrypters }), ...rows('StreamMuxerFactory', { protocol: muxers })
      }
    })
  },

  // What an encrypter and a muxer of the page are asked
  async upgrades (api, { plugins }) {
    const asked = []
    const made = []
    let muxer
    const encrypter = c => {
      const inner = plugins.plaintext()(c)
      const secure = name => async (conn, options) => {
        asked.push([name, show(options?.signal), show(options?.remotePeer), show(options?.skipStreamMuxerNegotiation)])
        const found = await inner[name](conn, options)
        made.push([Object.keys(found).filter(k => k !== 'protocol').sort(), String(found.remotePeer)])
        return found
      }
      return { protocol: '/page/enc', secureInbound: secure('secureInbound'), secureOutbound: secure('secureOutbound') }
    }
    const mux = c => {
      const inner = plugins.mplex()(c)
      return { protocol: '/page/mux', createStreamMuxer: conn => { muxer = inner.createStreamMuxer(conn); return muxer } }
    }
    const own = { connectionEncrypters: [encrypter], streamMuxers: [mux] }
    return pair(api, plugins, own, own, async (a, b1) => {
      await b1.handle('/p/1', stream => stream.close())
      const c = await a.dial(api.multiaddr(b))
      const s = await c.newStream('/p/1')
      const row = [c.encryption, c.multiplexer, s.protocol, s.status]
      const known = [muxer.status, muxer.streams.length >= 0, muxer.protocol]
      const other = await withNode(api, local(api, plugins, { seed: 3, connectionEncrypters: [plugins.plaintext()] }), node => outcome(() => node.dial(api.multiaddr(b))))
      const third = await withNode(api, local(api, plugins, { seed: 3, connectionEncrypters: [encrypter] }), node => refused(() => node.dial(api.multiaddr(b))))
      return {
        ...rows('ConnectionEncrypter', { secureInbound: [asked, row], secureOutbound: [asked, row] }), ...rows('SecureConnectionOptions', { signal: asked, remotePeer: asked, skipStreamMuxerNegotiation: asked }),
        ...rows('SecuredConnection', { connection: made, remotePeer: made }), 'StreamMuxerFactory.createStreamMuxer': row, ...rows('StreamMuxer', { status: known, streams: known, createStream: row }), 'StreamMuxerEvents.stream': s.protocol,
        '@libp2p/interface.UnsupportedProtocolError': other.name, '@libp2p/interface.MuxerUnavailableError': third
      }
    })
  }
}
