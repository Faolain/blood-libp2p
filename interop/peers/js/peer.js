// Reference peer on js-libp2p. The command line and events are described in interop/README.md.
import { writeSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { circuitRelayServer, circuitRelayTransport } from '@libp2p/circuit-relay-v2'
import { generateKeyPairFromSeed, privateKeyFromProtobuf } from '@libp2p/crypto/keys'
import { fetch } from '@libp2p/fetch'
import { gossipsub } from '@libp2p/gossipsub'
import { identify } from '@libp2p/identify'
import { kadDHT, passthroughMapper } from '@libp2p/kad-dht'
import { mplex } from '@libp2p/mplex'
import { noise } from '@libp2p/noise'
import { ping } from '@libp2p/ping'
import { plaintext } from '@libp2p/plaintext'
import { tcp } from '@libp2p/tcp'
import { tls } from '@libp2p/tls'
import { webSockets } from '@libp2p/websockets'
import { yamux } from '@libp2p/yamux'
import { multiaddr } from '@multiformats/multiaddr'
import { createLibp2p } from 'libp2p'
import { CID } from 'multiformats/cid'
import * as raw from 'multiformats/codecs/raw'
import { sha256 } from 'multiformats/hashes/sha2'
import { autoNATv2 } from '@libp2p/autonat-v2'
import { perf } from '@libp2p/perf'
import { preSharedKey } from '@libp2p/pnet'
import { runPerf, serveGossip, servePerf } from './perf.js'

const text = new TextEncoder()
const str = b => new TextDecoder().decode(b)
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const emit = (event, fields = {}) => writeSync(1, JSON.stringify({ event, impl: 'js', ...fields }) + '\n')
const fail = (stage, err) => {
  const inner = (err?.errors ?? []).map(e => e.message)
  emit('error', { stage, message: [err?.message ?? String(err), ...inner].join('; ') })
  process.exit(1)
}

// raw from bytes, then the seqno as 8 big-endian bytes: go's default
const sharedId = m => {
  const seqno = Buffer.alloc(8)
  seqno.writeBigUInt64BE(m.sequenceNumber)
  return new Uint8Array(Buffer.concat([m.from.toMultihash().bytes, seqno]))
}
const string = d => ({ type: 'string', default: d })
const { values: a } = parseArgs({
  options: {
    mode: string('listen'), do: string('ping'), transport: string('tcp'), security: string('noise'), muxer: string('yamux'),
    seed: string('00'.repeat(32)), identity: string(''), listen: string(''), peer: string(''), relay: string(''), topic: string('interop'),
    msgid: string('shared'), psk: string(''), bench: string('upload'), bytes: string('1048576'), streams: string('1'),
    message: string('hello'), key: string('/interop/key'), value: string('value'), count: string('3'), timeout: string('30'),
    'gossip-versions': string(''), settle: string('1500')
  }
})

const dialing = a.mode === 'dial'
const isKad = a.do.startsWith('kad')
if (a.do.startsWith('rendezvous')) fail('unsupported', 'js-libp2p has no rendezvous')
const seconds = Number(a.timeout)
setTimeout(() => dialing ? fail('timeout', `${a.do} did not finish`) : process.exit(0), seconds * 1000)
process.on('SIGTERM', () => process.exit(0))
process.on('unhandledRejection', e => fail('unhandled', e))

const secure = { noise: noise(), tls: tls(), plaintext: plaintext() }[a.security]
if (secure == null) fail('args', `unknown security ${a.security}`)
// `other` is yamux under a second name, to see which name two sides settle on.
const muxers = a.muxer.split(',').map(name => name === 'mplex' ? mplex() : components => {
  const factory = yamux()(components)
  if (name === 'yamux') return factory
  const protocol = `/${name}/1.0.0`
  return { protocol, createStreamMuxer: conn => Object.assign(factory.createStreamMuxer(conn), { protocol }) }
})
let base, listen
if (a.transport === 'tcp') [base, listen] = [tcp(), '/ip4/127.0.0.1/tcp/0']
else if (a.transport === 'ws') [base, listen] = [webSockets(), '/ip4/127.0.0.1/tcp/0/ws']
else if (a.transport === 'quic') [base, listen] = [(await import('@chainsafe/libp2p-quic')).quic(), '/ip4/127.0.0.1/udp/0/quic-v1']
else fail('args', `unknown transport ${a.transport}`)

const services = { identify: identify(), ping: ping() }
if (a.do === 'gossipsub' || (a.do === 'perf' && (!dialing || a.bench === 'gossip'))) services.pubsub = gossipsub(a.msgid === 'shared' ? { msgIdFn: sharedId } : {})
if (a.do.startsWith('fetch')) services.fetch = fetch()
// go only fetches from peers in the topic of the key.
if (a.do === 'fetch') services.pubsub = gossipsub()
if (a.do === 'autonat') services.autonat = autoNATv2()
if (a.do === 'perf-service') services.perf = perf()
if (a.do === 'relay') services.relay = circuitRelayServer()
if (isKad) {
  services.kad = kadDHT({
    protocol: '/interop/kad/1.0.0',
    clientMode: dialing,
    peerInfoMapper: passthroughMapper,
    validators: { interop: async () => {} },
    selectors: { interop: () => 0 }
  })
}

const seed = Buffer.from(a.seed, 'hex')
if (seed.length !== 32) fail('args', '--seed must be 64 hex digits')
const node = await createLibp2p({
  start: false,
  nodeInfo: { name: 'interop', version: '1.0.0', userAgent: 'interop-js' },
  privateKey: a.identity === '' ? await generateKeyPairFromSeed('Ed25519', seed) : privateKeyFromProtobuf(Buffer.from(a.identity, 'hex')),
  addresses: { listen: dialing && !isKad ? [] : [a.listen || listen] },
  transports: [base, circuitRelayTransport()],
  connectionEncrypters: [secure],
  streamMuxers: muxers,
  ...(a.psk === '' ? {} : { connectionProtector: preSharedKey({ psk: text.encode(`/key/swarm/psk/1.0.0/\n/base16/\n${a.psk}`) }) }),
  // js accepts 5 connections a second from one host by default, which would be all that `connect` measures.
  connectionManager: a.do === 'perf' ? { inboundConnectionThreshold: 1e9 } : {},
  connectionGater: { denyDialMultiaddr: () => false },
  services
}).catch(e => fail('start', e))
const me = node.peerId.toString()

node.addEventListener('connection:open', ({ detail: c }) => emit('connected', {
  peer: c.remotePeer.toString(), direction: c.direction, addr: c.remoteAddr.toString(), relayed: c.limits != null || c.remoteAddr.toString().includes('/p2p-circuit'),
  security: c.encryption, muxer: c.multiplexer
}))
const identified = new Promise(resolve => node.addEventListener('peer:identify', ({ detail: d }) => {
  emit('identify', {
    peer: d.peerId.toString(), protocol_version: d.protocolVersion, agent_version: d.agentVersion, protocols: d.protocols,
    listen_addrs: d.listenAddrs.map(String), observed_addr: d.observedAddr?.toString() ?? '', signed_record: d.signedPeerRecord != null
  })
  resolve()
}))

let gotMessage
const messageSeen = new Promise(resolve => { gotMessage = resolve })
if (a.do === 'gossipsub') {
  let published = false
  node.services.pubsub.addEventListener('message', ({ detail: m }) => {
    if (m.topic !== a.topic || m.from?.toString() === me) return
    emit('message', { from: m.from?.toString(), topic: m.topic, data: str(m.data), seqno: m.sequenceNumber?.toString(16).padStart(16, '0') })
    gotMessage()
  })
  node.services.pubsub.addEventListener('subscription-change', async ({ detail: d }) => {
    for (const s of d.subscriptions) if (s.subscribe && s.topic === a.topic) emit('subscribed', { peer: d.peerId.toString(), topic: s.topic })
    if (published) return
    published = true
    await sleep(Number(a.settle)) // one heartbeat at least, so that the mesh forms
    try {
      await node.services.pubsub.publish(a.topic, text.encode(a.message))
      emit('published', { topic: a.topic, data: a.message })
    } catch (e) { emit('error', { stage: 'publish', message: e.message }) }
  })
}

if (a['gossip-versions'] !== '') node.services.pubsub.protocols = a['gossip-versions'].split(',').map(v => `/meshsub/${v}.0`)
await node.start().catch(e => fail('start', e))
if (a.do === 'gossipsub') node.services.pubsub.subscribe(a.topic)
if (a.do === 'fetch') {
  node.services.fetch.registerLookupFunction('/interop/', async key => str(key) === a.key ? text.encode(a.value) : undefined)
  node.services.pubsub.subscribe(a.topic)
}
if (a.do === 'perf' && !dialing) {
  await servePerf(node)
  serveGossip(node, a.topic)
}
for (const ma of node.getMultiaddrs()) emit('listening', { peer: me, addr: ma.toString() })

if (!dialing) {
  if (a.do === 'gossipsub' && a.peer !== '') for (const p of a.peer.split(',')) await node.dial(multiaddr(p)).catch(e => fail('dial', e))
  if (a.relay) {
    await node.dial(multiaddr(a.relay)).catch(e => fail('dial', e))
    await node.components.transportManager.listen([multiaddr(a.relay + '/p2p-circuit')]).catch(e => fail('reserve', e))
    for (let i = 0; i < 100 && !node.getMultiaddrs().some(m => m.toString().includes('/p2p-circuit')); i++) await sleep(50)
    if (!node.getMultiaddrs().some(m => m.toString().includes('/p2p-circuit'))) fail('reserve', 'no relayed address')
    emit('reservation', { relay: a.relay.split('/p2p/').pop(), addr: `${a.relay}/p2p-circuit/p2p/${me}` })
  }
} else {
  const target = multiaddr(a.peer)
  const conn = await node.dial(target).catch(e => fail('dial', e))
  const cid = CID.createV1(raw.code, await sha256.digest(text.encode(a.key)))
  const hash = Buffer.from(cid.multihash.bytes).toString('hex')
  const kad = node.services.kad
  if (isKad) for (let i = 0; kad.routingTable.size === 0; i++) { if (i > 200) fail('kad', 'server never entered the routing table'); await sleep(50) }
  try {
    if (a.do === 'perf') {
      await runPerf(node, conn, target, { bench: a.bench, topic: a.topic, count: Number(a.count), streams: Number(a.streams), size: Number(a.bytes), emit })
    } else if (a.do === 'ping') {
      for (let i = 0; i < Number(a.count); i++) emit('ping', { peer: conn.remotePeer.toString(), rtt_us: Math.round(await node.services.ping.ping(conn.remotePeer) * 1000) })
    } else if (a.do === 'identify') {
      await identified
      await sleep(500)
    } else if (a.do === 'gossipsub') {
      await messageSeen
      await sleep(2000)
    } else if (a.do === 'fetch-get') {
      for (const key of [a.key, a.key + '-missing']) {
        const value = await node.services.fetch.fetch(conn.remotePeer, key)
        emit('fetch', { key, value: value == null ? null : str(value) })
      }
    } else if (a.do === 'kad-put') {
      let stored = 0
      for await (const e of kad.put(text.encode(a.key), text.encode(a.value))) {
        if (e.name === 'PEER_RESPONSE' && e.messageName === 'PUT_VALUE') stored++
        if (e.name === 'QUERY_ERROR') fail('kad-put', e.error)
      }
      if (stored === 0) fail('kad-put', 'no peer stored the record')
      emit('kad', { op: 'put', key: a.key, value: a.value })
    } else if (a.do === 'kad-get') {
      let value
      for await (const e of kad.get(text.encode(a.key))) if (e.name === 'VALUE') { value = e.value; break }
      if (value == null) fail('kad-get', 'not found')
      emit('kad', { op: 'get', key: a.key, value: str(value) })
    } else if (a.do === 'kad-provide') {
      for await (const e of kad.provide(cid)) if (e.name === 'QUERY_ERROR') fail('kad-provide', e.error)
      emit('kad', { op: 'provide', key: a.key, multihash: hash })
      await sleep(500)
    } else if (a.do === 'kad-find') {
      const providers = []
      for await (const e of kad.findProviders(cid)) if (e.name === 'PROVIDER') { providers.push(...e.providers.map(p => p.id.toString())); if (providers.length) break }
      if (providers.length === 0) fail('kad-find', 'no providers')
      emit('kad', { op: 'find', key: a.key, multihash: hash, providers })
    } else fail('args', `unknown --do ${a.do}`)
  } catch (e) { fail(a.do, e) }
  emit('done')
  process.exit(0)
}
