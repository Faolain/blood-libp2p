// What is known of the services, keys, loggers and transports, by what the runners saw in a browser with js-libp2p and with ours. A member
// is "same" only if the scenarios named for it were. EVIDENCE is a directory with a log RUNNER.log of each runner, which verify.sh
// leaves behind. Without it they run here, in Chrome.
import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { reasons } from './reasons-services.mjs'

const runners = ['members-services', 'pubsub', 'wire', 'builtins', 'dht', 'keys', 'transports', 'logger', 'reach', 'kad-options', 'given']
const root = fileURLToPath(new URL('../..', import.meta.url))
const run = name => new Promise(resolve => execFile('node', [`web/test/${name}.mjs`], { cwd: root, env: { BROWSERS: 'chrome', ...process.env }, maxBuffer: 2 ** 26 }, (err, stdout) => resolve(stdout)))
// By runner, the outcome of each scenario or member: the first one that isn't the same counts.
const seen = {}
for (const name of runners) {
  const log = process.env.EVIDENCE ? await readFile(`${process.env.EVIDENCE}/${name}.log`, 'utf8') : await run(name)
  seen[name] = new Map()
  for (const line of log.split('\n')) {
    const [, scenario, outcome] = line.match(/^(?:chrome|firefox|webkit) (.+?) (same|DIFFERS|DIFFERENT|MISSING)\b/) ?? line.match(/^(?:PASS|SEEN) \w+ \/index\.js (.+)()$/) ?? []
    if (scenario && (seen[name].get(scenario) ?? 'same') === 'same') seen[name].set(scenario, outcome || 'same')
  }
  if (!seen[name].size) throw Error(`Nothing seen by ${name}`)
}

export default function (mark, { rows, packages, exported }) {
  const observed = seen['members-services']
  // `scenarios` are "runner: name, name"
  function shown (groups, names, scenarios) {
    const [runner, list] = scenarios.split(': ')
    const outcomes = list.split(', ').map(name => seen[runner].get(name) ?? (() => { throw Error(`${runner} has no scenario ${name}`) })())
    const same = outcomes.every(o => o === 'same')
    known(groups, names)
    mark(groups, names, same ? `${runner}.mjs: ${list}` : `Not the same in ${runner}.mjs: ${list}`, same ? 'same' : 'differs')
  }
  function known (groups, names) {
    for (const group of groups.split(' ')) for (const name of names.split(' ')) if (!rows.has(group + '.' + name)) throw Error(`No row ${group}.${name}`)
  }
  const differs = (groups, names, why) => { known(groups, names); mark(groups, names, why) }
  const missing = (groups, names, why) => { known(groups, names); mark(groups, names, why, 'missing') }
  const absent = (groups, names, why) => { known(groups, names); mark(groups, names, why, 'not applicable in a browser') }

  // Everything a page can look at directly
  for (const [member, outcome] of observed) {
    const [group, name] = [member.slice(0, member.lastIndexOf('.')), member.slice(member.lastIndexOf('.') + 1)]
    if (!rows.has(member)) continue
    if (outcome === 'same') mark(group, name, 'members-services.mjs compares it', 'same')
    else mark(group, name, reasons[member] ?? 'Not the same in members-services.mjs', outcome === 'MISSING' ? 'missing' : 'differs')
  }

  // Factories. That a name is there doesn't say what it makes.
  shown('@libp2p/bootstrap', 'bootstrap', 'transports: bootstrap, bootstrap tags')
  shown('BootstrapInit', 'list timeout', 'transports: bootstrap')
  shown('BootstrapInit', 'tagName tagValue tagTTL', 'transports: bootstrap tags')
  shown('@libp2p/identify', 'identify', 'builtins: members, identify on request')
  shown('@libp2p/identify', 'identifyPush', 'builtins: members, push')
  shown('@libp2p/ping', 'ping', 'builtins: members, served, other prefix')
  shown('@libp2p/fetch', 'fetch', 'builtins: members, served, asked')
  shown('@libp2p/dcutr', 'dcutr', 'builtins: members, dcutr retries 1, dcutr retries 2')
  shown('@libp2p/autonat', 'autoNAT', 'builtins: members, autonat limits')
  shown('@libp2p/gossipsub', 'gossipsub', 'pubsub: mesh, refusals')
  shown('@libp2p/kad-dht', 'kadDHT', 'dht: members, defaults, put and get')
  shown('@libp2p/logger', 'enable disable enabled', 'logger: early, stored, enabled')
  shown('@libp2p/logger', 'logger', 'logger: lines, members, scopes, trace, forced, own')
  shown('@libp2p/logger', 'peerLogger prefixLogger defaultLogger', 'logger: makers')
  shown('LoggerOptions PeerLoggerOptions', 'onLog', 'logger: seen, scopes')
  shown('PeerLoggerOptions', 'prefixLength suffixLength', 'logger: makers')

  // Identify, pushes, ping, fetch
  shown('IdentifyInit IdentifyPushInit PingInit FetchInit', 'protocolPrefix', 'builtins: prefixes')
  shown('IdentifyInit FetchInit', 'timeout', 'builtins: silent peer')
  shown('IdentifyInit', 'maxMessageSize', 'builtins: identify limits')
  shown('IdentifyInit', 'maxInboundStreams maxOutboundStreams', 'builtins: identify streams')
  shown('IdentifyInit', 'maxListenAddresses runOnConnectionOpen', 'builtins: identify on request')
  shown('IdentifyInit IdentifyPushInit PingInit', 'runOnLimitedConnection', 'builtins: limited connection by default, limited connection true, limited connection false')
  shown('IdentifyInit IdentifyPushInit', 'maxObservedAddresses', 'builtins: every option')
  shown('IdentifyPushInit', 'runOnSelfUpdate', 'builtins: push on request')
  shown('IdentifyPushInit', 'debounce concurrency', 'builtins: push')
  shown('IdentifyPushInit', 'maxMessageSize', 'builtins: pushed, pushed too much')
  shown('IdentifyPushInit', 'maxInboundStreams', 'builtins: pushed, no pushes in')
  shown('IdentifyPushInit', 'maxOutboundStreams', 'builtins: push, no pushes out')
  shown('IdentifyPushInit', 'maxListenAddresses', 'builtins: pushed addresses')
  shown('IdentifyPushInit', 'timeout', 'builtins: silent push')
  shown('IdentifyPush', 'push', 'builtins: push on request')
  shown('PingInit FetchInit', 'maxInboundStreams', 'builtins: inbound streams')
  shown('PingInit FetchInit', 'maxOutboundStreams', 'builtins: streams at once')
  differs('PingInit', 'timeout', 'Also ends our own ping, as its documentation says. js-libp2p uses it for incoming ones alone (b)')
  shown('Ping', 'ping', 'builtins: prefixes, other prefix, streams at once')
  shown('Fetch', 'protocol', 'builtins: members')
  shown('Fetch', 'fetch', 'builtins: asked')
  shown('Fetch', 'registerLookupFunction unregisterLookupFunction', 'builtins: served')

  // AutoNAT and DCUtR
  shown('AutoNATServiceInit', 'protocolPrefix maxInboundStreams', 'builtins: autonat streams')
  shown('AutoNATServiceInit', 'timeout maxMessageSize', 'builtins: autonat limits')
  differs('AutoNATServiceInit', 'startupDelay refreshInterval', 'Followed. js-libp2p takes them and never reads them (b)')
  differs('AutoNATServiceInit', 'maxOutboundStreams connectionThreshold', 'Followed where a node asks about its own addresses. A page has none that others can dial and asks nobody (d)')
  shown('DCUtRServiceInit', 'retries', 'builtins: dcutr retries 1, dcutr retries 2')
  shown('DCUtRServiceInit', 'timeout maxInboundStreams maxOutboundStreams', 'given: dcutr options')

  // Transports, muxer, encrypter
  shown('NoiseInit', 'staticNoiseKey', 'transports: own noise key')
  shown('NoiseInit', 'prologueBytes extensions', 'transports: same prologue, other prologue')
  shown('NoiseInit', 'crypto', 'transports: noise crypto brought, noise crypto broken')
  shown('NoiseExtensions', 'webtransportCerthashes', 'transports: same prologue')
  shown('YamuxMuxerInit', 'enableKeepAlive', 'transports: no pings')
  shown('YamuxMuxerInit', 'keepAliveInterval', 'transports: pings')
  shown('YamuxMuxerInit', 'maxInboundStreams', 'transports: few streams in')
  shown('YamuxMuxerInit', 'maxOutboundStreams', 'transports: few streams out')
  differs('YamuxMuxerInit', 'streamOptions', 'The same with the usual window. A larger one is announced to the peer, which js-libp2p forgets (b)')
  differs('YamuxMuxerInit', 'maxMessageSize', 'The same checks, and frames of at most 1 MiB, which is 16 times the usual (d)')
  differs('WebRTCTransportInit WebRTCTransportDirectInit', 'maxEarlyStreams', 'Taken. It bounds the channels from before there is a muxer, and here the muxer is there first (d)')
  shown('WebSocketsInit', 'maxBufferedAmount bufferedAmountPollInterval', 'transports: websocket buffer')
  shown('WebSocketsInit', 'http inboundHandshakeTimeout', 'transports: websocket buffer')
  absent('WebSocketsInit', 'https', 'For the server in Node')
  shown('WebSocketsInit', 'signal', 'transports: websocket signal')
  shown('DataChannelOptions', 'maxMessageSize maxBufferedAmount', 'transports: rtc messages')
  differs('DataChannelOptions', 'finAckTimeout', 'Followed: without an answer in that time the channel is closed. In js-libp2p close() then rejects and the channel stays open (b)')
  shown('WebRTCTransportDirectInit', 'dataChannel', 'transports: rtc messages')
  shown('WebRTCTransportDirectInit', 'rtcConfiguration', 'transports: rtc configuration, rtc fetched configuration')
  shown('WebRTCTransportDirectInit', 'dialerVersion', 'transports: rtc version 1, rtc version 2')
  shown('WebRTCTransportInit', 'rtcConfiguration', 'transports: ice default, ice empty options, ice other option, ice off, ice own, ice function, ice function off, ice function own')
  shown('WebRTCTransportInit', 'dataChannel', 'transports: ice small messages')
  shown('CircuitRelayTransportInit', 'maxInboundStopStreams', 'transports: relayed calls, one relayed call')
  shown('CircuitRelayTransportInit', 'maxOutboundStopStreams', 'transports: relayed calls')
  shown('CircuitRelayTransportInit', 'reservationConcurrency', 'transports: search default, search at once')
  shown('CircuitRelayTransportInit', 'reservationCompletionTimeout', 'transports: search default, search impatient')
  shown('CircuitRelayTransportInit', 'discoveryFilter', 'transports: search filter, search filter refuses')
  shown('CircuitRelayTransportInit', 'maxReservationQueueLength', 'transports: search queue, search long queue')

  // GossipSub
  shown('GossipsubOpts', 'D Dlo Dhi Dscore Dout floodPublish batchPublish', 'pubsub: flood, refusals')
  shown('GossipsubOpts', 'Dlazy gossipFactor', 'wire: gossip to one, gossip to a part, gossip to all')
  shown('GossipsubOpts', 'mcacheLength mcacheGossip', 'wire: gossip to one, gossip to all, seen')
  shown('GossipsubOpts', 'doPX prunePeers pruneBackoff', 'wire: exchange, no exchange')
  shown('GossipsubOpts', 'unsubcribeBackoff', 'wire: backoff')
  shown('GossipsubOpts', 'graftFloodThreshold', 'wire: regraft early, regraft')
  shown('GossipsubOpts', 'gossipsubIWantFollowupMs', 'wire: broken promise')
  shown('GossipsubOpts', 'directPeers directConnectTicks', 'wire: direct')
  shown('GossipsubOpts', 'opportunisticGraftPeers opportunisticGraftTicks', 'wire: opportunistic, not opportunistic')
  shown('GossipsubOpts', 'scoreThresholds', 'wire: graylist, gossip threshold')
  shown('GossipsubOpts', 'scoreParams', 'pubsub: app, refusals')
  shown('GossipsubOpts', 'heartbeatInterval', 'wire: heartbeat')
  shown('GossipsubOpts', 'fanoutTTL', 'wire: fanout kept, fanout forgotten')
  shown('GossipsubOpts', 'seenTTL', 'wire: seen')
  shown('GossipsubOpts', 'idontwantMinDataSize idontwantMaxMessages', 'wire: not wanted')
  shown('GossipsubOpts', 'maxInboundStreams', 'wire: streams in')
  shown('GossipsubOpts', 'maxOutboundStreams', 'wire: streams out')
  shown('GossipsubOpts', 'maxInboundDataLength', 'wire: frame size')
  shown('GossipsubOpts', 'maxTopicBytesPerPeer', 'wire: topic bytes')
  shown('GossipsubOpts', 'decodeRpcLimits', 'wire: maxSubscriptions, maxMessages, maxIhaveMessageIDs, maxIwantMessageIDs, maxIdontwantMessageIDs, maxControlMessages, maxPeerInfos')
  shown('GossipsubOpts', 'globalSignaturePolicy', 'wire: signed, seen')
  shown('GossipsubOpts', 'emitSelf allowPublishToZeroTopicPeers ignoreDuplicatePublishError', 'wire: own messages, others only')
  shown('GossipsubOpts', 'canRelayMessage messageProcessingConcurrency', 'wire: quiet client')
  shown('GossipsubOpts', 'msgIdFn fastMsgIdFn msgIdToStrFn', 'pubsub: ids')
  shown('GossipsubOpts', 'dataTransform', 'pubsub: transform')
  shown('GossipsubOpts', 'allowedTopics', 'pubsub: allowed')
  shown('GossipsubOpts', 'asyncValidation', 'pubsub: async')
  shown('GossipsubOpts', 'awaitRpcHandler awaitRpcMessageHandler', 'pubsub: turns')
  shown('GossipsubOpts', 'tagMeshPeers', 'pubsub: mesh, untagged')
  shown('GossipsubOpts', 'fallbackToFloodsub', 'pubsub: refusals')
  shown('GossipsubOpts', 'runOnLimitedConnection', 'builtins: limited connection by default, limited connection true, limited connection false')
  differs('GossipsubOpts', 'protocols', 'Followed. js-libp2p documents it and never reads it (b)')
  shown('GossipsubOpts', 'debugName', 'given: gossipsub options')
  shown('GossipsubOpts', 'maxOutboundBufferSize', 'wire: deaf peer, deaf peer and short buffer')
  shown('GossipsubOpts', 'metricsTopicStrToLabel', 'given: gossipsub counted as it is, gossipsub judged as it is')
  differs('GossipsubOpts', 'metricsRegister', 'Gets what became of messages, the meshes, the peers and their scores, under the same names. The other metrics are about the insides of js-libp2p, such as the sizes of its caches (d)')
  known('GossipsubOpts', 'messageCache')
  mark('GossipsubOpts', 'messageCache', 'The type is a class with private fields, `MessageCache`, that no entry point of the package exports. `mcacheLength` and `mcacheGossip` set the size of the cache in both. If given anyway, it is ignored with a warning', 'internal to js-libp2p')
  shown('GossipSub', 'getTopics', 'pubsub: mesh')

  // The DHT
  shown('KadDHTInit', 'kBucketSize alpha', 'dht: members')
  differs('KadDHTInit', 'disjointPaths', reasons['DisjointPath.index'])
  shown('KadDHTInit', 'clientMode', 'dht: a client refuses, a page that serves, modes')
  shown('KadDHTInit', 'protocol', 'dht: put and get, a page that serves')
  shown('KadDHTInit', 'validators selectors', 'dht: put and get, refusals, no selector, corrections, a page that serves')
  shown('KadDHTInit', 'allowQueryWithZeroPeers', 'dht: nobody, zero peers allowed, waits for a peer')
  shown('KadDHTInit', 'peerInfoMapper', 'dht: mapper that refuses, mapper that sees, private addresses')
  shown('KadDHTInit', 'maxInboundStreams', 'dht: limits of a page that serves')
  shown('KadDHTInit', 'initialQuerySelfInterval querySelfInterval', 'dht: self queries, no self queries')
  shown('KadDHTInit', 'reprovide', 'dht: providers')
  shown('ReProvideInit', 'threshold interval validity concurrency', 'dht: providers')
  shown('KadDHTInit', 'maxOutboundStreams', 'dht: limits of a page that asks')
  shown('KadDHTInit', 'kBucketSplitThreshold prefixLength', 'kad-options: kBucketSplitThreshold 2 and prefixLength 32, kBucketSplitThreshold 4 and prefixLength 32, kBucketSplitThreshold 8 and prefixLength 1, prefixLength 1 and full buckets')
  differs('KadDHTInit', 'incomingMessageTimeout', 'Followed. js-libp2p takes it and never hands it on (b)')
  shown('KadDHTInit', 'logPrefix metricsPrefix', 'kad-options: logPrefix and metricsPrefix')
  shown('KadDHTInit', 'datastorePrefix', 'kad-options: datastorePrefix, stored by js-libp2p, stored by ours')
  shown('KadDHTInit', 'networkDialTimeout', 'kad-options: networkDialTimeout')
  shown('KadDHTInit', 'routingTableUpdateQueueConcurrency', 'kad-options: routingTableUpdateQueueConcurrency, routingTableUpdateQueueConcurrency from alpha')
  for (const name of ['routingTableUpdateMaxQueueSize', 'onPeerConnectTimeout', ...['Timeout', 'Concurrency', 'MaxQueueSize'].flatMap(x => ['pingNewContact' + x, 'pingOldContact' + x])]) shown('KadDHTInit', name, 'kad-options: ' + name)
  shown('ReProvideInit', 'maxQueueSize', 'kad-options: reprovide.maxQueueSize')
  differs('KadDHTInit', 'providers', 'See ProvidersInit (b)')
  differs('ProvidersInit', 'cleanupInterval provideValidity', 'Followed as documented (b)')
  absent('ProvidersInit', 'cacheSize', 'js-libp2p takes it and never reads it, and neither do we')
  shown('KadDHT SingleKadDHT', 'setMode', 'dht: modes by hand')
  shown('SetModeOptions', 'force signal', 'dht: modes by hand')
  shown('KadDHT SingleKadDHT', 'refreshRoutingTable', 'dht: modes')
  shown('KadDHT SingleKadDHT', 'cancelReprovide', 'dht: providers')
  shown('RoutingTable', 'size', 'dht: members, mapper that refuses, private addresses')
  absent('AddPeerEvent', 'type name peer path', 'js-libp2p declares it and never sends one')

  // What a page has no use for, or could never see
  const wanting = group => [...rows.keys()].filter(key => key.startsWith(group + '.')).map(key => key.slice(group.length + 1)).join(' ')
  const server = 'Belongs to the relay server, which needs a listener that others can reach'
  for (const group of ['CircuitRelayServerInit', 'CircuitRelayServerComponents', 'ServerReservationStoreInit', 'CircuitRelayService', 'CircuitRelayServiceEvents', 'Limit', 'RelayReservation']) absent(group, wanting(group), server)
  absent('@libp2p/circuit-relay-v2', 'circuitRelayServer', server)
  for (const group of ['RelayDiscoveryEvents', 'RelayDiscoveryInit', 'RelayDiscoveryComponents', 'TransportReservationStoreInit', 'TransportReservationStoreComponents']) absent(group, wanting(group), 'Between classes of the relay transport that the package does not export')
  for (const group of ['TLSCertificate', 'TransportCertificate', 'WebTransportCertificate']) absent(group, wanting(group), 'For a listener, which a page cannot be')
  absent('WebTransportInit', 'certificates', 'For the server in Node')
  absent('WebRTCTransportDirectInit', 'certificate certificateDatastoreKey certificateKeychainName certificateLifespan certificateRenewalThreshold', 'For the listener in Node')
  absent('FrameHeader', wanting('FrameHeader'), 'Inside the muxer. No member of the package gives or takes one')

  shown('WebTransportDialEvents', 'type detail', 'given: webTransport session as it is')
  shown('WebTransportMetrics', 'dialerEvents', 'given: webTransport session metrics')

  // Services and transports with a component of the application in place of the node's own
  const given = {
    PingComponents: 'ping', FetchComponents: 'fetch', IdentifyComponents: 'identify', IdentifyPushComponents: 'identifyPush', BootstrapComponents: 'bootstrap', DCUtRServiceComponents: 'dcutr',
    KadDHTComponents: 'kadDHT', GossipSubComponents: 'gossipsub', CircuitRelayTransportComponents: 'circuitRelayTransport', WebSocketsComponents: 'webSockets',
    WebTransportComponents: 'webTransport', WebRTCDirectTransportComponents: 'webRTCDirect', WebRTCTransportComponents: 'webRTC', NoiseComponents: 'noise'
  }
  const identity = 'The swarm answers for the identity of the node. Another one here is not used. A node has one identity, and its peers know it by that (d)'
  const meant = {
    'GossipSubComponents.peerId': identity, 'GossipSubComponents.privateKey': identity, 'WebTransportComponents.privateKey': identity, 'WebRTCDirectTransportComponents.privateKey': identity,
    'WebRTCDirectTransportComponents.metrics': 'Counts the connections, not the events of each channel (d)',
    'WebRTCTransportComponents.metrics': 'Counts the connections, not the events of each channel or of the listener (d)',
    'WebRTCTransportComponents.registrar': 'The calls that come in belong to the swarm (d)', 'WebRTCTransportComponents.upgrader': 'The calls that come in belong to the swarm (d)',
    'NoiseComponents.metrics': 'Counts the handshakes, but packets only on connections that the page carries itself. For the others each would have to come up from the swarm (d)'
  }
  for (const group of new Set([...rows.keys()].map(key => key.split('.')[0]).filter(group => group.endsWith('Components')))) {
    for (const name of wanting(group).split(' ')) {
      if (rows.get(group + '.' + name)[0].startsWith('not') || !observed.has('components.' + name)) continue
      if (observed.get('components.' + name) === 'MISSING') missing(group, name, 'The container that our factories get has none')
      else if (meant[group + '.' + name]) differs(group, name, meant[group + '.' + name])
      else if (given[group]) shown(group, name, `given: ${given[group]} ${name}`)
      else differs(group, name, 'The swarm answers here, with the parts of its node. With another one in its place createLibp2p fails and says so. In a page this service only answers others (d)')
    }
  }
  // A name without any evidence isn't more than that.
  for (const group of packages) for (const name of exported) if (rows.get(group + '.' + name)?.[0] === 'missing' && !observed.has(group + '.' + name)) mark(group, name, 'Exported, without a comparison')
}
