// Vector generator on js-libp2p; same modes and output as the Go one.
// Message encoders are not exported by the packages, so they are imported by file path.
import { readFileSync } from 'node:fs'
import { privateKeyFromProtobuf, privateKeyToProtobuf, publicKeyFromProtobuf, publicKeyToProtobuf, generateKeyPairFromSeed } from '@libp2p/crypto/keys'
import { defaultLogger } from '@libp2p/logger'
import { noise } from '@libp2p/noise'
import { peerIdFromPrivateKey, peerIdFromPublicKey, peerIdFromString, peerIdFromCID } from '@libp2p/peer-id'
import { PeerRecord, RecordEnvelope } from '@libp2p/peer-record'
import { multiaddrConnectionPair } from '@libp2p/utils'
import { yamux } from '@libp2p/yamux'
import { multiaddr } from '@multiformats/multiaddr'
import { CID } from 'multiformats/cid'
import { base36 } from 'multiformats/bases/base36'
import { HopMessage, StopMessage, Status } from './node_modules/@libp2p/circuit-relay-v2/dist/src/pb/index.js'
import { ReservationVoucherRecord } from './node_modules/@libp2p/circuit-relay-v2/dist/src/server/reservation-voucher.js'
import { RPC } from './node_modules/@libp2p/gossipsub/dist/src/message/rpc.js'
import { validateToRawMessage } from './node_modules/@libp2p/gossipsub/dist/src/utils/buildRawMessage.js'
import { Identify } from './node_modules/@libp2p/identify/dist/src/pb/message.js'
import { Message, MessageType, ConnectionType, Record as KadRecord } from './node_modules/@libp2p/kad-dht/dist/src/message/dht.js'
import { defaultCrypto } from './node_modules/@libp2p/noise/dist/src/crypto/index.js'
import { generateCertificate, verifyPeerCertificate } from './node_modules/@libp2p/tls/dist/src/utils.js'

const hex = b => Buffer.from(b.subarray()).toString('hex')
const un = s => new Uint8Array(Buffer.from(s, 'hex'))
const text = new TextEncoder()
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const attempt = async (f, otherwise) => { try { return await f() } catch { return otherwise } }
const expand = s => {
  const [head, tail] = s.split('|')
  if (tail == null) return un(head)
  const [c, n] = tail.split('*')
  return new Uint8Array(Buffer.concat([un(head), Buffer.alloc(Number(n), parseInt(c, 16))]))
}
process.on('unhandledRejection', () => {})

const [, , mode, file] = process.argv
const v = JSON.parse(readFileSync(file, 'utf8'))
const result = mode === 'check' ? await check() : await gen()
process.stdout.write(JSON.stringify(result) + '\n', () => process.exit(0))

async function check () {
  const r = { signatures: {}, envelopes: {}, certificates: {} }
  for (const [n, x] of Object.entries(v.signatures)) r.signatures[n] = await attempt(async () => await publicKeyFromProtobuf(un(x.public)).verify(un(x.message), un(x.signature)), false)
  for (const [n, x] of Object.entries(v.envelopes)) {
    r.envelopes[n] = await attempt(async () => {
      const e = await RecordEnvelope.openAndCertify(un(x), PeerRecord.DOMAIN)
      return PeerRecord.createFromProtobuf(e.payload).peerId.toString()
    }, null)
  }
  for (const [n, x] of Object.entries(v.certificates)) r.certificates[n] = await attempt(async () => (await verifyPeerCertificate(un(x))).toString(), null)
  return r
}

async function gen () {
  const r = Object.fromEntries(['keys', 'public_keys', 'peer_ids', 'signatures', 'envelopes', 'certificates', 'multiaddr_text', 'multiaddr_bytes', 'noise', 'yamux_server', 'yamux_client', 'messages'].map(k => [k, {}]))
  const addrs = v.record.addresses.map(a => multiaddr(a))
  for (const [name, x] of Object.entries(v.private_keys)) {
    let k
    try { k = privateKeyFromProtobuf(un(x)) } catch (e) { r.keys[name] = { public: null, error: e.message }; continue }
    const pub = hex(publicKeyToProtobuf(k.publicKey))
    for (const [m, msg] of Object.entries(v.messages)) r.signatures[`${name}/${m}`] = { public: pub, message: msg, signature: hex(await k.sign(un(msg))) }
    let id
    // js-libp2p has ECDSA keys but no ECDSA peer IDs, so everything below is missing for them.
    try { id = peerIdFromPrivateKey(k) } catch (e) { r.keys[name] = { public: pub, private_reencoded: hex(privateKeyToProtobuf(k)), peer_id: null, error: e.message }; continue }
    r.keys[name] = { public: pub, private_reencoded: hex(privateKeyToProtobuf(k)), peer_id: id.toString(), peer_id_bytes: hex(id.toMultihash().bytes), peer_id_cid: id.toCID().toString() }
    const record = new PeerRecord({ peerId: id, multiaddrs: addrs, seqNumber: BigInt(v.record.seq) })
    const e = await RecordEnvelope.seal(record, k)
    r.envelopes[name] = { envelope: hex(e.marshal()), payload: hex(e.payload), payload_type: hex(e.payloadType) }
    const c = await generateCertificate(k)
    const der = pem => hex(Buffer.from(pem.replace(/-----[^-]+-----/g, '').replace(/\s/g, ''), 'base64'))
    r.certificates[name] = { certificate: der(c.cert), certificate_key_pkcs8: der(c.key) }
  }
  for (const [name, x] of Object.entries(v.public_keys)) {
    r.public_keys[name] = await attempt(() => { const k = publicKeyFromProtobuf(un(x)); return { peer_id: peerIdFromPublicKey(k).toString(), reencoded: hex(publicKeyToProtobuf(k)) } }, { peer_id: null })
  }
  for (const t of v.peer_id_texts) r.peer_ids[t] = await attempt(() => { const p = t.startsWith('k') ? peerIdFromCID(CID.parse(t, base36)) : peerIdFromString(t); return { bytes: hex(p.toMultihash().bytes), text: p.toString() } }, { bytes: null })
  for (const t of v.multiaddr_texts) r.multiaddr_text[t] = await attempt(() => { const m = multiaddr(t); return { bytes: hex(m.bytes), text: m.toString() } }, { bytes: null })
  for (const [n, x] of Object.entries(v.multiaddr_bytes)) r.multiaddr_bytes[n] = await attempt(() => { const m = multiaddr(un(x)); return { text: m.toString(), reencoded: hex(m.bytes) } }, { text: null })
  r.noise['no extensions'] = await noiseRun([])
  r.noise['with muxers'] = await noiseRun(v.noise.muxers)
  for (const [n, frames] of Object.entries(v.yamux_server)) r.yamux_server[n] = await yamuxRun(frames, false)
  r.yamux_client['open, hello, close'] = await yamuxRun(v.yamux_client_reply, true)
  await messages(r.messages, addrs)
  return r
}

// The whole js handshake, both sides, with the key generator replaced by fixed keys.
async function noiseRun (muxers) {
  const n = v.noise
  const out = { protocol: 'Noise_XX_25519_ChaChaPoly_SHA256' }
  const wire = { initiator: [], responder: [] }
  const [outbound, inbound] = multiaddrConnectionPair()
  const tap = (conn, name) => { const send = conn.send.bind(conn); conn.send = b => { wire[name].push(Buffer.from(b.subarray())); return send(b) } }
  tap(outbound, 'initiator')
  tap(inbound, 'responder')
  const side = async name => {
    const privateKey = await generateKeyPairFromSeed('Ed25519', un(n[`${name}_seed`]))
    const s = defaultCrypto.generateX25519KeyPairFromSeed(un(n[`${name}_static`]))
    const crypto = { ...defaultCrypto, generateX25519KeyPair: () => defaultCrypto.generateX25519KeyPairFromSeed(un(n[`${name}_ephemeral`])) }
    const factories = new Map(muxers.map(m => [m, { protocol: m }]))
    out[`${name}_static_public`] = hex(s.publicKey)
    out[`${name}_peer_id`] = peerIdFromPrivateKey(privateKey).toString()
    return noise({ staticNoiseKey: un(n[`${name}_static`]), crypto })({ privateKey, logger: defaultLogger(), upgrader: { getStreamMuxers: () => factories } })
  }
  const [a, b] = [await side('initiator'), await side('responder')]
  const [i, r] = await Promise.all([a.secureOutbound(outbound), b.secureInbound(inbound)])
  await sleep(50)
  const all = name => Buffer.concat(wire[name])
  const split = buf => { const l = []; while (buf.length > 0) { const len = 2 + buf.readUInt16BE(0); l.push(buf.subarray(0, len).toString('hex')); buf = buf.subarray(len) } return l }
  ;[out.message_1, out.message_3] = split(all('initiator'))
  ;[out.message_2] = split(all('responder'))
  wire.initiator.length = wire.responder.length = 0
  for (const p of n.initiator_sends) i.connection.send(un(p))
  for (const p of n.responder_sends) r.connection.send(un(p))
  await sleep(50)
  out.initiator_records = split(all('initiator'))
  out.responder_records = split(all('responder'))
  return out
}

async function yamuxRun (frames, client) {
  const [outbound, inbound] = multiaddrConnectionPair()
  const [far, near] = client ? [inbound, outbound] : [outbound, inbound]
  const sent = []
  const streams = []
  far.addEventListener('message', e => sent.push(Buffer.from(e.data.subarray())))
  const muxer = yamux({ enableKeepAlive: false })().createStreamMuxer(near)
  const serve = (s, reply) => {
    const got = []
    const end = how => {
      const b = Buffer.concat(got)
      streams.push(`${b.length > 64 ? `(${b.length} bytes)` : b} ${how}`)
      if (how === 'eof' && reply) { s.send(text.encode(reply)); s.close().catch(() => {}) }
    }
    ;(async () => { for await (const b of s) got.push(Buffer.from(b.subarray())) })().then(() => end('eof'), () => end('error'))
  }
  muxer.addEventListener('stream', e => serve(e.detail, 'world'))
  if (client) {
    const s = await muxer.createStream()
    serve(s, '')
    s.send(text.encode('hello'))
    s.close().catch(() => {})
    await sleep(100)
  }
  for (const f of frames) { try { far.send(expand(f)) } catch {} await sleep(5) }
  await sleep(300)
  return { streams, session_closed: muxer.status !== 'open', sent: Buffer.concat(sent).toString('hex') }
}

async function messages (out, addrs) {
  const k = privateKeyFromProtobuf(un(v.private_keys['spec-ed25519']))
  const peerId = peerIdFromPrivateKey(k)
  const id = peerId.toMultihash().bytes
  const pub = publicKeyToProtobuf(k.publicKey)
  const raw = addrs.map(a => a.bytes)
  const put = (name, type, m) => { out[name] = { bytes: hex(type.encode(m)) } }
  const env = (await RecordEnvelope.seal(new PeerRecord({ peerId, multiaddrs: addrs, seqNumber: BigInt(v.record.seq) }), k)).marshal()
  put('identify/full', Identify, { protocolVersion: 'interop/1.0.0', agentVersion: 'interop-vectors', publicKey: pub, listenAddrs: raw,
    observedAddr: multiaddr('/ip4/1.2.3.4/tcp/5678').bytes, protocols: ['/ipfs/id/1.0.0', '/ipfs/ping/1.0.0'], signedPeerRecord: env })
  put('identify/protocols only', Identify, { listenAddrs: [], protocols: ['/ipfs/ping/1.0.0'] })

  const msg = { from: id, data: text.encode('hello gossip'), seqno: un('0000000000000001'), topic: 'interop' }
  const signed = new Uint8Array(Buffer.concat([text.encode('libp2p-pubsub:'), RPC.Message.encode(msg)]))
  msg.signature = await k.sign(signed)
  out['gossipsub/signature input'] = { bytes: hex(signed) }
  put('gossipsub/signed message', RPC.Message, msg)
  out['gossipsub/signed message'].js_accepts = (await validateToRawMessage('StrictSign', msg)).valid
  const rpc = m => ({ subscriptions: [], messages: [], publish: [], ...m })
  const control = m => rpc({ control: { ihave: [], iwant: [], graft: [], prune: [], idontwant: [], ...m } })
  put('gossipsub/subscribe', RPC, rpc({ subscriptions: [{ subscribe: true, topic: 'interop' }, { subscribe: false, topic: 'old' }] }))
  put('gossipsub/publish', RPC, rpc({ messages: [msg], publish: [msg] }))
  const ids = [new Uint8Array([...id, 0, 0, 0, 0, 0, 0, 0, 1]), un('ff00fe')]
  put('gossipsub/control', RPC, control({
    ihave: [{ topicID: 'interop', messageIDs: ids }], iwant: [{ messageIDs: ids.slice(0, 1) }], graft: [{ topicID: 'interop' }],
    prune: [{ topicID: 'interop', backoff: 60, peers: [{ peerID: id, signedPeerRecord: env }] }]
  }))
  put('gossipsub/idontwant', RPC, control({ idontwant: [{ messageIDs: ids }] }))

  const key = text.encode('/interop/key')
  const peers = [{ id, multiaddrs: raw, connection: ConnectionType.CONNECTED }]
  const record = KadRecord.encode({ key, value: text.encode('value'), timeReceived: '2026-01-02T03:04:05Z' })
  const kad = (name, type, m) => put(`kad/${name}`, Message, { type, closer: [], providers: [], ...m })
  kad('find node request', MessageType.FIND_NODE, { key: id })
  kad('find node response', MessageType.FIND_NODE, { closer: peers })
  kad('put value', MessageType.PUT_VALUE, { key, record })
  kad('get value request', MessageType.GET_VALUE, { key })
  kad('get value response', MessageType.GET_VALUE, { key, record, closer: peers })
  kad('add provider', MessageType.ADD_PROVIDER, { key, providers: peers })
  kad('get providers response', MessageType.GET_PROVIDERS, { key, providers: peers, closer: peers })
  kad('ping', MessageType.PING, {})

  const sealed = await RecordEnvelope.seal(new ReservationVoucherRecord({ relay: peerId, peer: peerId, expiration: 1800000000 }), k)
  out['relay/voucher envelope'] = { bytes: hex(sealed.marshal()) }
  // As the js relay server does it: the voucher field is a nested message here, bytes elsewhere.
  const voucher = { publicKey: publicKeyToProtobuf(k.publicKey), payloadType: sealed.payloadType, payload: { relay: id, peer: id, expiration: 1800000000n }, signature: sealed.signature }
  const limit = { duration: 120, data: 131072n }
  const who = { id, addrs: raw.slice(0, 1) }
  put('relay/hop reserve', HopMessage, { type: HopMessage.Type.RESERVE })
  put('relay/hop connect', HopMessage, { type: HopMessage.Type.CONNECT, peer: who })
  put('relay/hop reservation ok', HopMessage, { type: HopMessage.Type.STATUS, status: Status.OK, limit, reservation: { expire: 1800000000n, addrs: raw.slice(0, 1), voucher } })
  put('relay/hop refused', HopMessage, { type: HopMessage.Type.STATUS, status: Status.RESERVATION_REFUSED })
  put('relay/stop connect', StopMessage, { type: StopMessage.Type.CONNECT, peer: who, limit })
  put('relay/stop ok', StopMessage, { type: StopMessage.Type.STATUS, status: Status.OK })
}
