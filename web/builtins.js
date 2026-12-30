// The services that the swarm itself runs. Each hands it its settings when the node starts.
import { check, service, positive, unsupported } from './options.js'
import { bytes, text, error } from './values.js'

// The same services over the streams of the page, for where the swarm can't run them
const plain = () => import('./plain.js')

const MB = 1048576
const HOUR = 3600000
const capabilities = Symbol.for('@libp2p/service-capabilities')
const dependencies = Symbol.for('@libp2p/service-dependencies')

function count (path, n, max) { if (n !== 0) positive(path, n, max) }

function settings (name, options, defaults) {
  const s = { limited: true, auto: true, maxMessageSize: 8192, maxListenAddresses: 100, concurrency: 32, every: 1000, debounce: 0, retries: 3, threshold: 100, ...defaults }
  for (const [key, value] of Object.entries(options)) if (value != null && key !== 'protocolPrefix') s[key] = value
  const { protocolPrefix = defaults.prefix } = options
  if (defaults.prefix && (typeof protocolPrefix !== 'string' || protocolPrefix.includes('\n'))) unsupported(name + '.protocolPrefix')
  positive(name + '.timeout', s.timeout, 2147483647)
  count(name + '.maxInboundStreams', s.maxInboundStreams)
  count(name + '.maxOutboundStreams', s.maxOutboundStreams)
  positive(name + '.maxMessageSize', s.maxMessageSize, MB)
  if (s.runOnLimitedConnection !== undefined) s.limited = !!s.runOnLimitedConnection
  s.protocol = defaults.prefix ? '/' + protocolPrefix + '/' + defaults.path : defaults.path
  s.prefix = protocolPrefix
  return s
}

// `which` is the number that the swarm has for the protocol.
function configure (node, which, s, served = true) {
  node.take(which)
  const row = [s.protocol, s.timeout, s.maxInboundStreams, +s.limited, +s.auto, s.maxMessageSize, Math.min(500, s.maxListenAddresses), s.maxOutboundStreams && s.concurrency, s.every, s.debounce, s.retries, s.threshold, +served]
  if (node.send(52, which, JSON.stringify(row.map(String))) < 0) throw error('InvalidParametersError', 'Protocol name ' + s.protocol + ' is taken')
}

// Counts what is under way on each connection, as the swarm opens these streams and the page doesn't see them.
function quota (s) {
  const open = new Map()
  return async (c, opts, run) => {
    opts?.signal?.throwIfAborted()
    if (c.status !== 'open') throw error('ConnectionClosedError')
    if (c.limits && !(opts?.runOnLimitedConnection ?? s.runOnLimitedConnection ?? s.limited)) throw error('LimitedConnectionError')
    const n = open.get(c.id) ?? 0
    if (n >= s.maxOutboundStreams) throw error('TooManyOutboundProtocolStreamsError')
    open.set(c.id, n + 1)
    try { return await run() } finally {
      if (open.get(c.id) > 1) open.set(c.id, open.get(c.id) - 1)
      else open.delete(c.id)
    }
  }
}

// `serve` answers the streams that the swarm doesn't: all of them if the service has other parts than those of its node. The swarm
// then has to keep still. `start` comes first in either case.
function base (node, capability, s, which, { serve, start } = {}) {
  const { protocol } = s
  const options = s.registered ?? { maxInboundStreams: s.maxInboundStreams, maxOutboundStreams: s.maxOutboundStreams, runOnLimitedConnection: s.limited }
  let started = false
  let own
  return {
    protocol,
    [capabilities]: capability,
    isStarted: () => started,
    async start () {
      if (started) return
      started = true
      own = node.own
      await start?.(own)
      if (own) {
        configure(node, which, s)
        await node.registrar.speak([protocol], true, { handler: serve, options })
      } else {
        if (!serve) unsupported('components (a service of the swarm needs those of its node)')
        await node.registrar.handle(protocol, serve, options)
        if (which < 2 && node.take?.(which)) configure(node, which, { ...s, auto: false, maxOutboundStreams: 0 }, false)
      }
    },
    async stop () {
      if (!started) return
      started = false
      if (!own) return node.registrar.unhandle(protocol)
      if (which < 3 && node.engine.running) configure(node, which, s, false)
      await node.registrar.speak([protocol], false)
    }
  }
}
// Whether the swarm can do what the service is to do on this connection
const swarmed = (node, c) => node.own && node.carries(c)

const identifying = ['protocolPrefix', 'timeout', 'maxMessageSize', 'maxInboundStreams', 'maxOutboundStreams', 'maxObservedAddresses', 'maxListenAddresses', 'runOnLimitedConnection']
function identity (name, options, defaults) {
  const s = settings(name, options, { prefix: 'ipfs', timeout: 5000, maxInboundStreams: 1, maxOutboundStreams: 1, ...defaults })
  count(name + '.maxListenAddresses', s.maxListenAddresses)
  count(name + '.maxObservedAddresses', s.maxObservedAddresses)
  return s
}

const introduce = (node, s) => node.peerStore.merge(node.peerId, { metadata: { AgentVersion: bytes(s.agent), ProtocolVersion: bytes(s.version) } })

export const identify = /* #__PURE__ */ service('identify', [...identifying, 'runOnConnectionOpen'], options => {
  const s = identity('identify', options, { path: 'id/1.0.0' })
  s.auto = options.runOnConnectionOpen !== false
  s.version = s.prefix + '/0.1.0'
  return node => {
    const run = quota(s)
    const log = node.logger.forComponent('libp2p:identify')
    const agent = s.agent = node.nodeInfo?.userAgent ?? ''
    const over = async (c, opts) => (await plain()).identify(node, s, log, c, opts)
    if (s.auto) node.events.addEventListener('connection:open', ({ detail: c }) => { if (!swarmed(node, c)) over(c).catch(() => {}) })
    return {
      ...base(node, ['@libp2p/identify'], s, 0, {
        serve: async (stream, c) => (await plain()).serveIdentify(node, s, stream, c),
        start: own => {
          if (own) s.agent = node.command(53, 0, JSON.stringify([s.version, agent])).text
          return introduce(node, s)
        }
      }),
      identify: (c, opts) => !swarmed(node, c) ? over(c, opts) : run(c, opts, () => {
        if (node.send(36, c.id) < 0) throw error('ProtocolError')
        return node.wait('identify:' + c.id, opts)
      })
    }
  }
})

export const identifyPush = /* #__PURE__ */ service('identifyPush', [...identifying, 'runOnSelfUpdate', 'concurrency', 'debounce'], options => {
  const s = identity('identifyPush', options, { path: 'id/push/1.0.0', debounce: 1000, every: 0 })
  s.auto = options.runOnSelfUpdate !== false
  s.version = s.prefix + '/0.1.0'
  positive('identifyPush.concurrency', s.concurrency)
  count('identifyPush.debounce', s.debounce)
  return node => {
    const log = node.logger.forComponent('libp2p:identify-push')
    s.agent = node.nodeInfo?.userAgent ?? ''
    // The swarm pushes on its connections, and the page on those of its own.
    let timer
    const over = () => {
      clearTimeout(timer)
      timer = setTimeout(async () => {
        const others = all.isStarted() ? node.connectionManager.getConnections().filter(c => !swarmed(node, c)) : []
        if (others.length) (await plain()).push(node, s, log, others).catch(err => log.error('error pushing updates to peers - %e', err))
      }, s.debounce)
    }
    if (s.auto) node.events.addEventListener('self:peer:update', over)
    const all = {
      ...base(node, ['@libp2p/identify-push'], s, 1, { serve: async (stream, c) => (await plain()).servePush(node, s, stream, c), start: () => introduce(node, s) }),
      async push () {
        if (node.own) node.send(34, 0)
        over()
      }
    }
    return all
  }
})

export const ping = /* #__PURE__ */ service('ping', ['protocolPrefix', 'maxInboundStreams', 'maxOutboundStreams', 'runOnLimitedConnection', 'timeout'], options => {
  const s = settings('ping', options, { prefix: 'ipfs', path: 'ping/1.0.0', timeout: 10000, maxInboundStreams: 2, maxOutboundStreams: 1 })
  return node => {
    const run = quota(s)
    return {
      ...base(node, ['@libp2p/ping'], s, 2, { serve: async stream => (await plain()).servePing(stream, s) }),
      [Symbol.toStringTag]: '@libp2p/ping',
      async ping (target, opts) {
        const { connectionManager } = node
        const limited = { runOnLimitedConnection: s.limited, ...opts }
        if (!node.own) return (await plain()).ping(() => connectionManager.openStream(target, s.protocol, limited), opts)
        const c = await connectionManager.openConnection(target, opts)
        if (!node.carries(c)) return (await plain()).ping(() => c.newStream(s.protocol, limited), opts)
        return run(c, opts, () => {
          if (node.send(2, c.id) < 0) throw error('ProtocolError')
          return node.wait('ping:' + c.id, opts)
        })
      }
    }
  }
})

export const fetch = /* #__PURE__ */ service('fetch', ['protocolPrefix', 'maxInboundStreams', 'maxOutboundStreams', 'timeout'], options => {
  const s = settings('fetch', options, { prefix: 'libp2p', path: 'fetch/0.0.1', timeout: 10000, maxInboundStreams: 32, maxOutboundStreams: 64, limited: false })
  s.registered = { maxInboundStreams: options.maxInboundStreams, maxOutboundStreams: options.maxOutboundStreams }
  return node => {
    const run = quota(s)
    const lookups = new Map()
    async function lookup (key) {
      const prefix = [...lookups.keys()].find(p => text(key).startsWith(p))
      if (prefix === undefined) return ['failed', bytes('No lookup function registered for key')]
      try {
        const value = await lookups.get(prefix)(key)
        return value == null ? ['absent'] : value instanceof Uint8Array ? ['found', value] : ['failed', bytes('Not a Uint8Array')]
      } catch (err) { return ['failed', bytes(String(err?.message)).subarray(0, 1024)] }
    }
    return {
      // The page counts its own time while it asks, so the swarm only bounds what is forgotten.
      ...base(node, [], { ...s, timeout: HOUR }, 3, {
        serve: async stream => (await plain()).serveFetch(stream, { ...s, lookup }),
        start: own => { if (own) node.send(16, 0, JSON.stringify([s.maxInboundStreams, s.timeout].map(String))) }
      }),
      [Symbol.toStringTag]: '@libp2p/fetch',
      registerLookupFunction (prefix, fn) {
        if (lookups.has(prefix)) throw error('InvalidParametersError', `Fetch protocol handler for key prefix '${prefix}' already registered`)
        lookups.set(prefix, fn)
      },
      unregisterLookupFunction (prefix, fn) { if (fn == null || lookups.get(prefix) === fn) lookups.delete(prefix) },
      async fetch (target, key, opts) {
        const all = { ...opts, signal: opts?.signal ?? AbortSignal.timeout(s.timeout) }
        const c = await node.connectionManager.openConnection(target, all)
        if (!swarmed(node, c)) return (await plain()).fetch(await c.newStream(s.protocol, all), bytes(key), all)
        return run(c, all, () => {
          const id = node.send(17, c.id, bytes(key))
          if (id < 0) throw error('InvalidParametersError')
          return node.wait('fetch:' + id, all, () => node.send(10, id))
        })
      },
      async onSwarmEvent (kind, id, arg, parts) {
        if (kind !== 'lookup') return
        const [found, value] = await lookup(parts[0])
        const op = { found: 18, absent: 19, failed: 20 }[found]
        if (node.status !== 'started') return
        if (node.send(op, id, value) < 0 && op === 18) node.send(20, id, bytes('Value too long'))
      }
    }
  }
})

export const autoNAT = /* #__PURE__ */ service('autoNAT', ['protocolPrefix', 'timeout', 'startupDelay', 'refreshInterval', 'maxInboundStreams', 'maxOutboundStreams', 'connectionThreshold', 'maxMessageSize'], options => {
  const { startupDelay = 0, refreshInterval = 600000, connectionThreshold = 80 } = options
  const s = settings('autoNAT', options, { prefix: 'libp2p', path: 'autonat/1.0.0', timeout: 30000, maxInboundStreams: 2, maxOutboundStreams: 20, limited: false, every: refreshInterval, threshold: connectionThreshold })
  count('autoNAT.startupDelay', startupDelay, 2147483647)
  positive('autoNAT.refreshInterval', refreshInterval)
  count('autoNAT.connectionThreshold', connectionThreshold, 100)
  return node => {
    node.parts?.add('autonat').add('transports')
    let timer
    const all = base(node, ['@libp2p/autonat'], s, 4, { start: () => { timer = setTimeout(() => { if (node.status !== 'stopped') node.send(31, 0) }, startupDelay) } })
    return { ...all, [Symbol.toStringTag]: '@libp2p/autonat', [dependencies]: ['@libp2p/identify'], stop () { clearTimeout(timer); return all.stop() } }
  }
})
