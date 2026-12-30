import { Events } from './stream.js'
import { bytes, error, invoke, multiaddr, peerIdFromString, peerIdFromMultihash, publicKeyFromProtobuf, publicKeyToProtobuf, text } from './values.js'
import { check, unsupported, service } from './options.js'
import { Queue } from './util.js'

const mesh = { D: 6, Dlo: 4, Dhi: 12, Dscore: 4, Dout: 2, Dlazy: 6, heartbeatInterval: 1000 }
const thresholds = { gossipThreshold: -10, publishThreshold: -50, graylistThreshold: -80, acceptPXThreshold: 10, opportunisticGraftThreshold: 20 }
const scoring = {
  topicScoreCap: 10, appSpecificWeight: 10, IPColocationFactorWeight: -5, IPColocationFactorThreshold: 10,
  behaviourPenaltyWeight: -10, behaviourPenaltyThreshold: 0, behaviourPenaltyDecay: 0.2, decayInterval: 1000, decayToZero: 0.1, retainScore: 3600000
}
const tuning = {
  fanoutTTL: 60000, seenTTL: 120000, mcacheLength: 5, mcacheGossip: 3, gossipFactor: 0.25, prunePeers: 16, pruneBackoff: 60000,
  unsubcribeBackoff: 10000, graftFloodThreshold: 10000, opportunisticGraftPeers: 2, opportunisticGraftTicks: 60, directConnectTicks: 300,
  gossipsubIWantFollowupMs: 3000, idontwantMinDataSize: 512, idontwantMaxMessages: 512, maxTopicBytesPerPeer: 1048576,
  maxInboundDataLength: 4194304, maxOutboundBufferSize: 4194304, maxInboundStreams: 32
}
const decoding = { maxSubscriptions: 5000, maxMessages: 5000, maxIhaveMessageIDs: 5000, maxIwantMessageIDs: 5000,
  maxIdontwantMessageIDs: 512, maxControlMessages: 5000, maxPeerInfos: 16 }
const topicScore = {
  topicWeight: 0.5, timeInMeshWeight: 1, timeInMeshQuantum: 1, timeInMeshCap: 3600,
  firstMessageDeliveriesWeight: 1, firstMessageDeliveriesDecay: 0.5, firstMessageDeliveriesCap: 2000,
  meshMessageDeliveriesWeight: -1, meshMessageDeliveriesDecay: 0.5, meshMessageDeliveriesCap: 100,
  meshMessageDeliveriesThreshold: 20, meshMessageDeliveriesWindow: 10, meshMessageDeliveriesActivation: 5000,
  meshFailurePenaltyWeight: -1, meshFailurePenaltyDecay: 0.5, invalidMessageDeliveriesWeight: -1, invalidMessageDeliveriesDecay: 0.3
}
const flags = ['fallbackToFloodsub', 'floodPublish', 'batchPublish', 'doPX', 'asyncValidation', 'allowPublishToZeroTopicPeers',
  'ignoreDuplicatePublishError', 'awaitRpcHandler', 'awaitRpcMessageHandler', 'tagMeshPeers', 'emitSelf', 'canRelayMessage', 'runOnLimitedConnection']
const functions = ['msgIdFn', 'fastMsgIdFn', 'msgIdToStrFn']
const protocols = ['/meshsub/1.2.0', '/meshsub/1.1.0', '/meshsub/1.0.0', '/floodsub/1.0.0']
const RESULTS = 256
const REPORTS = 4096
// Messages of ours that wait for the page to name them
const DRAFTS = 32

// Numbers cross as the bits of an f64.
const bits = n => String(new BigUint64Array(Float64Array.of(n).buffer)[0])
const float = bits => new Float64Array(BigUint64Array.of(BigInt(bits)).buffer)[0]

function row (defaults, input) {
  return Object.entries(defaults).map(([name, fallback]) => {
    const n = input[name] ?? fallback
    if (!Number.isFinite(n) || Math.abs(n) > 1e10) unsupported('gossipsub.' + name)
    const whole = defaults === mesh || defaults === decoding || (defaults === tuning && name !== 'gossipFactor') ||
      /Interval|Quantum|Window|Activation|retainScore/.test(name)
    if (whole && (!Number.isSafeInteger(n) || n < 0 || n > (/^D/.test(name) ? 1024 : 0xffffffff))) unsupported('gossipsub.' + name)
    return bits(n)
  })
}
/** Defaults that the given sizes leave no room for give way, as the router has rules about them. */
function sizes (options) {
  const D = options.D ?? mesh.D
  const Dlo = options.Dlo ?? Math.min(mesh.Dlo, D)
  const Dhi = options.Dhi ?? Math.max(mesh.Dhi, D)
  return { ...options, D, Dlo, Dhi, Dscore: options.Dscore ?? Math.min(mesh.Dscore, Dhi),
    Dout: options.Dout ?? Math.max(0, Math.min(mesh.Dout, Dlo - 1, Math.floor(D / 2))) }
}
function nested (options) {
  return [
    check('gossipsub.scoreThresholds', options.scoreThresholds, Object.keys(thresholds)),
    check('gossipsub.scoreParams', options.scoreParams, [...Object.keys(scoring), 'topics', 'appSpecificScore', 'IPColocationFactorWhitelist']),
    check('gossipsub.decodeRpcLimits', options.decodeRpcLimits, Object.keys(decoding))
  ]
}
function settings (options) {
  const [limits, score, decode] = nested(options)
  if (score.appSpecificScore !== undefined && typeof score.appSpecificScore !== 'function') throw error('InvalidPeerScoreParamsError', 'missing application specific score function')
  const offered = (options.protocols ?? protocols).filter(p => options.fallbackToFloodsub !== false || p !== '/floodsub/1.0.0')
  const rows = [
    [...row(mesh, sizes(options)), ...row(thresholds, limits), ...row(scoring, score), ...row(tuning, options), ...row(decoding, decode)],
    offered, [...score.IPColocationFactorWhitelist ?? []], [...options.allowedTopics ?? []]
  ]
  for (const [topic, params] of Object.entries(score.topics ?? {})) {
    check('gossipsub.scoreParams.topics.' + topic, params, Object.keys(topicScore))
    rows.push([topic, ...row(topicScore, params)])
  }
  const data = JSON.stringify(rows)
  const [code, [field]] = invoke((e, ...args) => e.web_codec(27, ...args), data)
  if (code < 0) {
    const name = field ? text(field) : 'settings'
    if (['gossip', 'publish', 'graylist', 'accept_px', 'opportunistic_graft'].includes(name)) throw error('InvalidPeerScoreThresholdsError', 'invalid threshold ' + name)
    if (!options.scoreParams || Object.hasOwn(names, name)) unsupported('gossipsub.' + (names[name] ?? name))
    throw error('InvalidPeerScoreParamsError', 'invalid score parameter ' + name)
  }
  return { data, offered }
}
const names = { settings: 'settings', protocols: 'protocols', d_low: 'Dlo', d_high: 'Dhi', d_score: 'Dscore', d_out: 'Dout', gossip_factor: 'gossipFactor',
  heartbeat_interval: 'heartbeatInterval', history_length: 'mcacheLength', history_gossip: 'mcacheGossip', prune_backoff: 'pruneBackoff',
  unsubscribe_backoff: 'unsubcribeBackoff', opportunistic_graft_ticks: 'opportunisticGraftTicks', explicit_peer_ticks: 'directConnectTicks',
  'limits.rpc_bytes': 'maxInboundDataLength', ip_colocation_whitelist: 'scoreParams.IPColocationFactorWhitelist' }

function message (topic, [author, data, seq, signature, key]) {
  if (!author.length) return { type: 'unsigned', topic, data }
  const from = peerIdFromMultihash({ bytes: author })
  const sequenceNumber = seq.reduce((x, b) => (x << 8n) + BigInt(b), 0n)
  return { type: 'signed', topic, data, from, sequenceNumber, signature, key: key.length ? publicKeyFromProtobuf(key) : from.publicKey }
}
const wire = (topic, [from, data, seqno, signature, key]) => ({ topic, data, ...from.length && { from, seqno, signature }, ...key.length && { key } })
function defaultId (msg) {
  if (msg.type === 'unsigned') return invoke((e, ...args) => e.web_codec(20, ...args), msg.data)[1][0]
  const seq = new Uint8Array(8)
  new DataView(seq.buffer).setBigUint64(0, msg.sequenceNumber)
  return Uint8Array.of(...publicKeyToProtobuf(msg.from.publicKey ?? msg.key), ...seq)
}
const base64 = id => btoa(String.fromCharCode(...id)).replace(/=+$/, '')
const isTicket = id => id.length === 129 && id.subarray(0, 121).every(b => b === 0)
/** Keeps the last `most` entries. */
function keep (map, key, value, most) {
  map.set(key, value)
  if (map.size > most) map.delete(map.keys().next().value)
}

async function bounded (fn, signal) {
  signal.throwIfAborted()
  let cancel
  const stop = new Promise((_, reject) => {
    cancel = () => reject(signal.reason)
    signal.addEventListener('abort', cancel, { once: true })
  })
  try { return await Promise.race([fn(), stop]) } finally { signal.removeEventListener('abort', cancel) }
}

export const gossipsub = /* #__PURE__ */ service('gossipsub', [
  ...Object.keys(mesh), ...Object.keys(tuning), ...flags, ...functions, 'globalSignaturePolicy', 'directPeers', 'scoreParams', 'scoreThresholds',
  'decodeRpcLimits', 'allowedTopics', 'protocols', 'dataTransform', 'debugName', 'maxOutboundStreams', 'messageProcessingConcurrency', 'metricsRegister', 'metricsTopicStrToLabel'
], options => {
  const globalSignaturePolicy = options.globalSignaturePolicy ?? 'StrictSign'
  if (!['StrictNoSign', 'StrictSign'].includes(globalSignaturePolicy)) unsupported('gossipsub.globalSignaturePolicy')
  for (const key of flags) if (options[key] !== undefined && typeof options[key] !== 'boolean') unsupported('gossipsub.' + key)
  for (const key of functions) if (options[key] !== undefined && typeof options[key] !== 'function') unsupported('gossipsub.' + key)
  for (const key of ['maxOutboundStreams', 'messageProcessingConcurrency']) {
    if (options[key] !== undefined && !(options[key] >= 1)) unsupported('gossipsub.' + key)
  }
  nested(options)
  const { metricsRegister: register, metricsTopicStrToLabel: labels } = options
  if (register != null && typeof register.gauge !== 'function') unsupported('gossipsub.metricsRegister')
  if (labels !== undefined && typeof labels?.get !== 'function') unsupported('gossipsub.metricsTopicStrToLabel')
  const transform = options.dataTransform
  if (transform && !['inboundTransform', 'outboundTransform'].every(key => typeof transform[key] === 'function')) unsupported('gossipsub.dataTransform')
  const deferred = !!(options.msgIdFn ?? options.fastMsgIdFn ?? transform)
  const mode = Number(globalSignaturePolicy === 'StrictNoSign') | (options.floodPublish === false ? 0 : 2) | (options.doPX ? 4 : 0) |
    (deferred ? 8 : 0) | (options.runOnLimitedConnection ? 16 : 0) | (options.allowedTopics ? 32 : 0) | (options.asyncValidation ? 64 : 0)
  const direct = new Map((options.directPeers ?? []).map(p => [String(p.id), p]))
  const idOf = options.msgIdFn ?? defaultId
  const nameOf = options.msgIdToStrFn ?? base64
  const appScore = options.scoreParams?.appSpecificScore
  return node => {
    const { data: config, offered } = settings(options)
    const log = node.logger.forComponent(options.debugName ?? 'libp2p:gossipsub')
    const scoreLog = node.logger.forComponent('libp2p:gossipsub:score')
    node.parts?.add('gossipsub')
    const topics = new Set()
    const events = new Events()
    const topicValidators = new Map()
    // Messages by ID that a transform has already been through, IDs by fast ID, IDs that wait for a report, and the
    // last job for each peer whose messages go one at a time.
    const opened = new Map()
    const fast = new Map()
    const waiting = new Map()
    const turns = new Map()
    const tagged = new Map()
    let life
    let topologies = []
    let meter
    // The swarm runs pubsub on its own connections, and the page on the others.
    let loading
    const guests = () => loading ??= import('./plain-gossip.js').then(({ Guests }) => new Guests(node, offered, {
      limited: !!options.runOnLimitedConnection, longest: options.maxInboundDataLength ?? tuning.maxInboundDataLength
    }, log), err => { loading = undefined; throw err })
    const carried = {
      handler: async (stream, connection) => (await guests()).accept(stream, connection),
      options: { maxInboundStreams: options.maxInboundStreams, maxOutboundStreams: options.maxOutboundStreams, runOnLimitedConnection: options.runOnLimitedConnection }
    }
    const drafting = new Queue(DRAFTS)
    const peers = (op, topic) => JSON.parse(node.command(op, 0, topic).text)
    function change (topic, add) {
      const name = bytes(topic)
      if (node.send(add ? 13 : 14, name.length, name) < 0) throw error('InvalidParametersError')
      if (topics.has(topic) !== add) meter?.joined(topic, add)
      if (add) topics.add(topic)
      else topics.delete(topic)
    }
    function deliver (propagationSource, msg, id) {
      events.emit('gossipsub:message', { propagationSource, msg, msgId: nameOf(id) })
      events.emit('message', msg)
    }
    function read (topic, parts) {
      const msg = message(topic, parts)
      if (transform) msg.data = transform.inboundTransform(topic, msg.data)
      return msg
    }
    async function custom (msg, signal) {
      const id = await bounded(() => idOf(msg), signal)
      if (!(id instanceof Uint8Array) || !id.length || id.length > 1024 || isTicket(id)) unsupported('gossipsub.msgIdFn result (1..1024 bytes)')
      return id
    }
    function scoreApp (list) {
      if (!appScore) return
      const rows = []
      for (const peer of list) {
        try {
          const value = Number(appScore(peer))
          if (Number.isFinite(value)) rows.push([peer, bits(value)])
        } catch (err) { scoreLog.error('appSpecificScore failed', err) }
      }
      for (let i = 0; i < rows.length; i += 256) node.send(50, 0, JSON.stringify(rows.slice(i, i + 256)))
    }
    async function identify (topic, parts, ticket, signal) {
      const quick = options.fastMsgIdFn?.(wire(topic, parts))
      const known = quick === undefined ? undefined : fast.get(quick)
      let id = known
      let bad = false
      if (!known) {
        let msg
        try { msg = read(topic, parts) } catch (err) {
          log('Invalid message, transform failed', err)
          bad = true
        }
        if (msg) {
          id = await custom(msg, signal).catch(err => { if (!signal.aborted) log.error('message ID failed', err) })
          if (id && transform) keep(opened, base64(id), msg, RESULTS)
          if (id && quick !== undefined) keep(fast, quick, id, REPORTS)
        }
      }
      return () => node.send(42, Number(bad), Uint8Array.of(...ticket, ...id ?? []))
    }
    async function validate (source, topic, parts, id, signal) {
      const msg = opened.get(base64(id)) ?? read(topic, parts)
      const fn = topicValidators.get(topic)
      let code = 0
      try {
        const verdict = fn ? await bounded(() => fn(source, msg), signal) : 'accept'
        code = verdict === 'accept' ? 1 : verdict === 'reject' ? 2 : 0
      } catch (err) {
        if (err?.code === 'ERR_TOPIC_VALIDATOR_REJECT') code = 2
      }
      return () => {
        if (code !== 1) meter?.refused(topic)
        if (code !== 1 || !options.asyncValidation) return node.send(43, code, id)
        keep(waiting, nameOf(id), { id, topic }, REPORTS)
        deliver(source, msg, id)
      }
    }
    async function judge (source, topic, parts, run) {
      const signal = AbortSignal.any([run.signal, AbortSignal.timeout(10000)])
      const id = parts[5]
      const done = await (isTicket(id) ? identify(topic, parts, id, signal) : validate(source, topic, parts, id, signal))
      if (!run.signal.aborted) done()
    }
    function inTurn (key, job) {
      const last = (turns.get(key) ?? Promise.resolve()).then(job)
      turns.set(key, last)
      return last.finally(() => { if (turns.get(key) === last) turns.delete(key) })
    }
    function tag (peer, topic, on) {
      if (options.tagMeshPeers === false) return
      const held = tagged.get(peer) ?? new Set()
      if (on) held.add(topic)
      else if (!held.delete(topic)) return
      if (held.size) tagged.set(peer, held)
      else tagged.delete(peer)
      node.peerStore.merge(peerIdFromString(peer), { tags: { [topic]: on ? { value: 100 } : undefined } })
        .catch(err => log.error('Error tagging peer %s with topic %s', peer, topic, err))
    }
    function untag (peer) {
      const held = tagged.get(peer)
      if (!tagged.delete(peer)) return
      node.peerStore.merge(peerIdFromString(peer), { tags: new Map([...held].map(topic => [topic, undefined])) })
        .catch(err => log.error('Error untagging mesh peer %s', peer, err))
    }
    // What one RPC changes comes as one event.
    const changes = []
    function tellChanges () {
      while (changes.length) {
        const { id } = changes[0]
        const end = changes.findIndex(c => c.id !== id)
        const subscriptions = changes.splice(0, end < 0 ? changes.length : end).map(({ topic, subscribe }) => ({ topic, subscribe }))
        events.emit('subscription-change', { peerId: peerIdFromString(id), subscriptions })
      }
    }
    const topology = {
      notifyOnLimitedConnection: options.runOnLimitedConnection,
      onConnect: async (_, connection) => { if (!node.registered || !node.carries(connection)) (await guests()).met(connection) },
      onDisconnect: async peer => {
        untag(String(peer))
        if (loading) (await loading).left(String(peer))
      }
    }
    async function put (topic, data, opts) {
      opts.signal?.throwIfAborted()
      const name = bytes(topic)
      const body = transform ? transform.outboundTransform(topic, data) : data
      if (body.length > 4194304) throw error('InvalidParametersError', 'Message too large')
      const buf = new Uint8Array(name.length + body.length)
      buf.set(name)
      buf.set(body, name.length)
      const draft = node.command(38, name.length, buf)
      if (draft.status < 0) throw error('PublishError')
      const run = life
      const msg = { ...message(topic, draft.parts.map(p => p.slice())), data }
      let id
      try {
        if (deferred) {
          const signal = AbortSignal.any([run.signal, AbortSignal.timeout(10000), ...opts.signal ? [opts.signal] : []])
          id = await custom(msg, signal)
          signal.throwIfAborted()
        }
      } catch (err) {
        if (!run.signal.aborted) node.send(41, draft.status)
        throw err
      }
      const self = options.emitSelf && topics.has(topic)
      const allow = self || (opts.allowPublishToZeroTopicPeers ?? options.allowPublishToZeroTopicPeers)
      const flood = opts.floodPublish === undefined ? 0 : opts.floodPublish ? 6 : 2
      const sent = node.command(39, draft.status, Uint8Array.of(Number(!!allow) | flood, ...id ?? []))
      if (sent.status < 0) {
        if (opts.ignoreDuplicatePublishError ?? options.ignoreDuplicatePublishError) return { recipients: [] }
        throw Error('PublishError.Duplicate')
      }
      const recipients = JSON.parse(sent.text).map(peerIdFromString)
      if (allow || recipients.length) meter?.published(topic, recipients.length, body.length)
      if (!allow && !recipients.length) throw Error('PublishError.NoPeersSubscribedToTopic')
      if (self) {
        recipients.push(node.peerId)
        deliver(node.peerId, msg, sent.parts[0])
      }
      return { recipients }
    }
    return Object.assign(events, {
      feature: 1, globalSignaturePolicy, topicValidators, protocols: offered,
      [Symbol.for('@libp2p/service-capabilities')]: ['@libp2p/pubsub'],
      [Symbol.for('@libp2p/service-dependencies')]: ['@libp2p/identify'],
      async start () {
        log('starting')
        life = new AbortController()
        if (node.send(37, mode | (node.registered ? 0 : 128), config) < 0) unsupported('gossipsub settings')
        if (register) {
          const { graylistThreshold: graylist, publishThreshold: publish, gossipThreshold: gossip } = { ...thresholds, ...options.scoreThresholds }
          meter ??= (await import('./gossip-metrics.js')).meter(register, labels, offered, { graylist, publish, gossip, mesh: 0 }, () => {
            const { status, text } = life.signal.aborted ? { status: -1 } : node.command(56, 0)
            if (status < 0) return [[], [], []]
            const [all, topics, scores] = JSON.parse(text)
            return [all, topics, scores.map(float)]
          })
          meter.restart()
          node.command(56, 1)
        }
        for (const id of direct.keys()) if (node.send(44, 0, id) < 0) unsupported('gossipsub.directPeers')
        topologies = await Promise.all(offered.map(protocol => node.registrar.register(protocol, topology)))
        if (node.registered) await node.registrar.speak(offered, true, carried)
        else await Promise.all(offered.map(protocol => node.registrar.handle(protocol, carried.handler, carried.options)))
        scoreLog('started')
        log('started')
      },
      async stop () {
        if (!life || life.signal.aborted) return
        log('stopping')
        life.abort()
        for (const id of topologies) node.registrar.unregister(id)
        if (loading) (await loading).stop()
        for (const peer of [...tagged.keys()]) untag(peer)
        for (const map of [topics, opened, fast, waiting, turns]) map.clear()
        await (node.registered ? node.registrar.speak(offered, false) : Promise.all(offered.map(protocol => node.registrar.unhandle(protocol))))
        scoreLog('stopped')
        log('stopped')
      },
      isStarted: () => !!life && !life.signal.aborted,
      getTopics: () => [...topics],
      getSubscribers: topic => peers(48, topic).map(peerIdFromString),
      getMeshPeers: topic => peers(47, topic),
      getPeers: () => peers(46).map(peerIdFromString),
      getScore (peer) {
        scoreApp([String(peer)])
        return new Float64Array(node.command(45, 0, String(peer)).result.buffer)[0]
      },
      dumpPeerScoreStats () {
        const now = Date.now()
        return Object.fromEntries(JSON.parse(node.command(51, 0).text).map(([[peer, connected, expire, behaviourPenalty], ips, topics]) => [peer, {
          connected: connected === 'true', expire: connected === 'true' ? 0 : now + Number(expire), knownIPs: new Set(ips), behaviourPenalty: float(behaviourPenalty),
          topics: Object.fromEntries(topics.map(([topic, inMesh, age, meshTime, first, deliveries, active, failure, invalid]) => [topic, {
            inMesh: inMesh === 'true', graftTime: inMesh === 'true' ? now - Number(age) : 0, meshTime: Number(meshTime), firstMessageDeliveries: float(first),
            meshMessageDeliveries: float(deliveries), meshMessageDeliveriesActive: active === 'true', meshFailurePenalty: float(failure), invalidMessageDeliveries: float(invalid)
          }]))
        }]))
      },
      reportMessageValidationResult (msgId, propagationSource, acceptance) {
        const held = waiting.get(msgId)
        meter?.reported(held?.topic, acceptance)
        if (!held) return
        waiting.delete(msgId)
        node.send(43, acceptance === 'accept' ? 1 : acceptance === 'reject' ? 2 : 0, held.id)
      },
      subscribe: topic => change(topic, true),
      unsubscribe: topic => change(topic, false),
      // Naming a message may take a while, and only so many are held meanwhile. The rest wait for their turn.
      publish: async (topic, data = new Uint8Array(), opts = {}) => deferred ? drafting.add(() => put(topic, data, opts), { signal: opts.signal }) : put(topic, data, opts),
      onSwarmEvent (kind, id, arg, parts) {
        if (kind === 'message') {
          const key = base64(parts[5])
          const topic = JSON.parse(arg)
          if (!options.asyncValidation) deliver(peerIdFromString(id), opened.get(key) ?? read(topic, parts), parts[5])
          opened.delete(key)
        } else if (kind === 'validate') {
          const job = () => judge(peerIdFromString(id), JSON.parse(arg), parts, life)
          const run = options.awaitRpcHandler || options.awaitRpcMessageHandler ? inTurn(id, job) : job()
          run.catch(err => log.error('message failed', err))
        } else if (kind === 'subscribe' || kind === 'unsubscribe') {
          changes.push({ id, topic: JSON.parse(arg), subscribe: kind === 'subscribe' })
          if (changes.length === 1) queueMicrotask(tellChanges)
        } else if (kind === 'graft' || kind === 'prune') {
          const [direction] = arg.split(' ', 1)
          const topic = JSON.parse(arg.slice(direction.length + 1))
          tag(id, topic, kind === 'graft')
          events.emit('gossipsub:' + kind, { peerId: id, topic, direction })
        } else if (kind === 'rpc') loading?.then(g => g.send(id, parts[0]))
        else if (kind === 'met') scoreApp([id])
        else if (kind === 'heartbeat') {
          if (appScore) scoreApp(peers(46))
          loading?.then(g => g.beat())
          meter?.update()
          events.emit('gossipsub:heartbeat')
        } else if (kind === 'gossipPeer' && !direct.has(id)) {
          const peer = peerIdFromString(id).toMultihash().bytes
          for (const entry of JSON.parse(arg)) {
            const addr = multiaddr(entry)
            if (node.send(49, peer.length, Uint8Array.of(...peer, ...addr.bytes)) >= 0) break
          }
        } else if (kind === 'gossipPeer' && direct.has(id)) {
          const p = direct.get(id)
          node.peerStore.merge(p.id, { multiaddrs: p.addrs }).then(() => node.connectionManager.openConnection(p.id, { signal: life.signal })).catch(err => log.error(err))
        }
      }
    })
  }
})
