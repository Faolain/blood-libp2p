// Identify, its pushes, ping and fetch over the streams of the page. The swarm runs them for a service that works with the parts of its
// own node. This is for the others: a service that was given parts of the page's making, and connections with an encryption or a muxer
// of the page's making. It only loads once there is such a one.
import { bytes, error, text, multiaddr, peerIdFromPublicKey, publicKeyFromProtobuf, publicKeyToProtobuf } from './values.js'
import { message, fields, openRecord } from './store.js'
import { messages, framed, write, during } from './frames.js'
import { echo } from './monitor.js'
import { random } from './host.js'
import { join } from './util.js'
import { isNetworkAddress, isPrivate, matches, tryNetConfig } from './net.js'

const LONGEST = 4194304

export async function ping (open, options) {
  const stream = await open()
  return during(stream, async () => {
    const start = Date.now()
    const answer = echo(stream, random(32), options?.signal ?? new AbortController().signal)
    answer.catch(() => {})
    await stream.close(options)
    await answer
    return Date.now() - start
  })
}
export async function servePing (stream, { timeout }) {
  const signal = AbortSignal.timeout(timeout)
  signal.addEventListener('abort', () => stream.abort(error('TimeoutError', 'Ping timed out')))
  for await (const buf of stream) {
    if (stream.status !== 'open') break
    if (!stream.send(buf)) await stream.onDrain({ signal })
  }
  await stream.close({ signal })
}

const codes = { found: 0, absent: 1, failed: 2 }
export async function fetch (stream, key, { signal }) {
  return during(stream, async () => {
    const input = messages(stream, LONGEST)
    await write(stream, message([[1, key]]), signal)
    let status = 0
    let data = new Uint8Array()
    for (const [num, value] of fields(await input.read(signal))) {
      if (num === 1) status = Number(value)
      else if (num === 2) data = bytes(value)
    }
    await stream.close({ signal })
    if (status === codes.found) return data
    if (status === codes.absent) return
    if (status === codes.failed) throw error('ProtocolError', 'Error in fetch protocol response: ' + text(data))
    throw error('InvalidMessageError', 'Unknown response status')
  })
}
export async function serveFetch (stream, { timeout, lookup }) {
  const signal = AbortSignal.timeout(timeout)
  const input = messages(stream, LONGEST)
  let key = new Uint8Array()
  for (const [num, value] of fields(await input.read(signal))) if (num === 1) key = bytes(value)
  const [kind, data] = await lookup(key)
  await write(stream, message([[1, codes[kind] || undefined], [2, data]]), signal)
  await stream.close({ signal })
}

const DOMAIN = bytes('libp2p-peer-record')
const TYPE = Uint8Array.of(3, 1)
async function signedRecord ({ peerId, privateKey }, addrs) {
  const record = message([[1, peerId.toMultihash().bytes], [2, Date.now()], ...addrs.map(ma => [3, message([[1, ma.bytes]])])])
  const signature = await privateKey.sign(join(...[DOMAIN, TYPE, record].map(framed)))
  return message([[1, publicKeyToProtobuf(privateKey.publicKey)], [2, TYPE], [3, record], [5, signature]])
}
const ownAddrs = ({ addressManager }) => addressManager.getAddresses().map(ma => ma.decapsulateCode(421))

/** What a peer says of itself, with the bytes that said it */
async function readIdentity (stream, { maxMessageSize }, signal) {
  const input = messages(stream, maxMessageSize)
  const said = { listenAddrs: [], protocols: [], raw: [] }
  for (let i = 0; i < 10; i++) {
    try {
      const part = await input.read(signal)
      said.raw.push(framed(part))
      for (const [num, value] of fields(part)) {
        if (num === 1) said.publicKey = value
        else if (num === 2) said.listenAddrs.push(value)
        else if (num === 3) said.protocols.push(text(value))
        else if (num === 4) said.observedAddr = value
        else if (num === 5) said.protocolVersion = text(value)
        else if (num === 6) said.agentVersion = text(value)
        else if (num === 8) said.record = value
      }
    } catch (err) {
      if (!i) throw err
      break
    }
  }
  said.protocols = [...new Set(said.protocols)]
  await stream.close({ signal }).catch(err => stream.abort(err))
  return said
}
function readAddr (raw) { try { return raw.length ? multiaddr(raw) : undefined } catch {} }

// Keeps it as js-libp2p does and tells who listens. `node.learn` lets the swarm know as well, whose own services go by it.
async function consume (node, connection, said, { maxListenAddresses }, push, log) {
  const { peerStore, events } = node
  const { remotePeer: peerId } = connection
  log('received identify from %p', peerId)
  const wrong = why => { throw error('InvalidMessageError', why) }
  if (said.publicKey && !peerIdFromPublicKey(publicKeyFromProtobuf(said.publicKey)).equals(peerId)) wrong('public key did not match remote PeerId')
  const listenAddrs = said.listenAddrs.slice(0, maxListenAddresses).map(readAddr).filter(Boolean)
  const data = {
    ...said.listenAddrs.length && { addresses: listenAddrs.map(multiaddr => ({ isCertified: false, multiaddr })) },
    ...said.protocols.length && { protocols: said.protocols }, ...said.publicKey && { publicKey: publicKeyFromProtobuf(said.publicKey) }
  }
  let signedPeerRecord
  if (said.record) {
    let envelope = said.record
    let [seq, signer, addrs] = await openRecord(envelope, true)
    if (seq === undefined || !signer.equals(peerId)) wrong('signing key does not match remote PeerId')
    const known = await peerStore.get(peerId).catch(err => { if (err.name !== 'NotFoundError') throw err })
    if (known) data.metadata = known.metadata
    if (known?.peerRecordEnvelope) {
      const [before, , kept] = await openRecord(known.peerRecordEnvelope, true)
      if (before >= seq) [seq, addrs, envelope] = [before, kept, known.peerRecordEnvelope]
    }
    const addresses = addrs.map(readAddr).filter(Boolean).slice(0, maxListenAddresses)
    Object.assign(data, { peerRecordEnvelope: envelope, addresses: addresses.map(multiaddr => ({ isCertified: true, multiaddr })) })
    signedPeerRecord = { seq, addresses }
  }
  await peerStore.patch(peerId, data)
  const { protocolVersion, agentVersion } = said
  const versions = Object.entries({ AgentVersion: agentVersion, ProtocolVersion: protocolVersion }).filter(([, v]) => v !== undefined)
  if (versions.length) await peerStore.merge(peerId, { metadata: Object.fromEntries(versions.map(([k, v]) => [k, bytes(v)])) })
  const result = {
    peerId, protocolVersion, agentVersion, publicKey: said.publicKey, listenAddrs, protocols: said.protocols, signedPeerRecord, connection,
    observedAddr: said.observedAddr && multiaddr(said.observedAddr)
  }
  await node.learn?.(connection, join(...said.raw), push, !!said.record)
  events.safeDispatchEvent('peer:identify', { detail: result })
  return result
}
// Where others see us only helps if it may be reached from elsewhere. A port of a dialer's isn't one that it listens on.
function observed ({ addressManager }, raw) {
  const ma = raw && readAddr(raw)
  if (!ma || isPrivate(ma) || matches.tcp(ma)) return
  const { type, host } = tryNetConfig(ma) ?? {}
  if (type !== 'ip6' || /^[23]...:/.test(host)) addressManager.addObservedAddr(ma)
}

export async function identify (node, s, log, connection, options) {
  const opts = { ...options, signal: options?.signal ?? AbortSignal.timeout(s.timeout) }
  log('run identify on new connection %a', connection.remoteAddr)
  const stream = await connection.newStream(s.protocol, { ...opts, runOnLimitedConnection: s.limited })
  const said = await during(stream, () => readIdentity(stream, s, opts.signal))
  if (!said.publicKey) throw error('InvalidMessageError', 'Public key was missing from identify message')
  const id = peerIdFromPublicKey(publicKeyFromProtobuf(said.publicKey))
  if (!connection.remotePeer.equals(id)) throw error('InvalidMessageError', 'Identified peer does not match the expected peer')
  if (node.peerId.equals(id)) throw error('InvalidMessageError', 'Identified peer is our own peer id?')
  observed(node, said.observedAddr)
  log('completed for peer %p and protocols %o', id, said.protocols)
  return consume(node, connection, said, s, false, log)
}
export async function serveIdentify (node, s, stream, { remoteAddr }) {
  const signal = AbortSignal.timeout(s.timeout)
  const { peerStore, peerId, privateKey } = node
  const self = await peerStore.get(peerId, { signal })
  const addrs = ownAddrs(node)
  await write(stream, message([
    [1, publicKeyToProtobuf(privateKey.publicKey)], ...addrs.map(ma => [2, ma.bytes]), ...self.protocols.map(p => [3, p]),
    [4, isNetworkAddress(remoteAddr) ? remoteAddr.bytes : undefined], [5, s.version], [6, s.agent],
    [8, self.peerRecordEnvelope ?? (addrs.length ? await signedRecord(node, addrs) : undefined)]
  ]), signal)
  await stream.close({ signal })
}

export async function push (node, s, log, waiting) {
  const { peerStore, peerId, registrar } = node
  const addrs = ownAddrs(node)
  const record = await signedRecord(node, addrs)
  const { metadata } = await peerStore.get(peerId)
  const news = message([
    ...addrs.map(ma => [2, ma.bytes]), ...registrar.getProtocols().map(p => [3, p]),
    [5, metadata.get('ProtocolVersion') ?? s.version], [6, metadata.get('AgentVersion') ?? s.agent], [8, record]
  ])
  await Promise.all(Array.from({ length: Math.min(s.concurrency, waiting.length) }, async () => {
    for (let c = waiting.shift(); c; c = waiting.shift()) await tell(c).catch(err => log.error('could not push identify update to peer - %e', err))
  }))
  async function tell (connection) {
    if (!(await peerStore.get(connection.remotePeer)).protocols.includes(s.protocol)) return
    const signal = AbortSignal.timeout(s.timeout)
    const stream = await connection.newStream(s.protocol, { signal, runOnLimitedConnection: s.limited })
    await during(stream, async () => {
      await write(stream, news, signal)
      await stream.close({ signal })
    })
  }
}
export async function servePush (node, s, stream, connection) {
  if (node.peerId.equals(connection.remotePeer)) throw Error('received push from ourselves?')
  const signal = AbortSignal.timeout(s.timeout)
  await consume(node, connection, await readIdentity(stream, s, signal), s, true, stream.log.newScope('identify-push'))
}
