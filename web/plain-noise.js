// The Noise handshake, XX_25519_ChaChaPoly_SHA256, for an application that brings its own cryptography or certificate hashes. It only
// loads for one that does. https://github.com/libp2p/specs/tree/master/noise
import { bring, bytes, equal, error, isRare, peerIdFromPublicKey, publicKeyFromProtobuf, publicKeyToProtobuf, text } from './values.js'
import { Stream } from './stream.js'
import { fields, message } from './store.js'
import { reader } from './mss.js'
import { join } from './util.js'
import { pureJsCrypto } from './helpers.js'

const none = new Uint8Array()
const most = 65535
const tag = 16
// A message behind its length of two bytes
const frame = buf => {
  const size = buf.length < 2 ? Infinity : 2 + (buf[0] << 8 | buf[1])
  if (buf.length >= size) return [buf.slice(2, size), size]
}
const framed = data => join(Uint8Array.of(data.length >> 8, data.length & 255), data)
const fails = message => error('InvalidCryptoExchangeError', message)

class Cipher {
  #crypto
  #key
  #nonce = new Uint8Array(12)
  #count = 0
  constructor (crypto, key) { this.#crypto = crypto; this.#key = key }
  get keyed () { return Boolean(this.#key) }
  #next () {
    if (this.#count > 0xffffffff) throw fails('Cipherstate has reached maximum n, a new handshake must be performed')
    new DataView(this.#nonce.buffer).setUint32(4, this.#count++, true)
    return this.#nonce.slice()
  }
  seal (ad, data) { return this.#key ? bytes(this.#crypto.chaCha20Poly1305Encrypt(data, this.#next(), ad, this.#key)) : data }
  open (ad, data) {
    if (!this.#key) return data
    if (data.length < tag) throw fails('Invalid chunk')
    return bytes(this.#crypto.chaCha20Poly1305Decrypt(data, this.#next(), ad, this.#key))
  }
}

class Handshake {
  #crypto
  #cipher
  #chain = bytes('Noise_XX_25519_ChaChaPoly_SHA256')
  #hash = this.#chain
  #own
  #fresh
  #theirs
  constructor (crypto, prologue, own) {
    this.#crypto = crypto
    this.#own = own
    this.#cipher = new Cipher(crypto)
    this.#mix(prologue)
  }
  get remote () { return this.#theirs.static }
  #mix (data) { this.#hash = this.#crypto.hashSHA256(join(this.#hash, data)) }
  // Each side has one key of the two that make up a secret.
  secret (ours, theirs) {
    const shared = this.#crypto.generateX25519SharedKey({ static: this.#own, fresh: this.#fresh }[ours].privateKey, this.#theirs[theirs]).subarray(0, 32)
    // A key of low order makes a secret that anybody knows.
    if (shared.every(b => !b)) throw fails('Invalid public key')
    const [chain, key] = this.#crypto.getHKDF(this.#chain, shared)
    this.#chain = chain
    this.#cipher = new Cipher(this.#crypto, key)
  }
  seal (data) {
    const sealed = this.#cipher.seal(this.#hash, data)
    this.#mix(sealed)
    return sealed
  }
  open (data) {
    const plain = this.#cipher.open(this.#hash, data)
    this.#mix(data)
    return plain
  }
  sendFresh () {
    this.#fresh = this.#crypto.generateX25519KeyPair()
    this.#mix(this.#fresh.publicKey)
    return this.#fresh.publicKey
  }
  // Answers what follows the key.
  takeFresh (data) {
    if (data.length < 32) throw fails('message is not long enough')
    this.#theirs = { fresh: data.slice(0, 32) }
    this.#mix(this.#theirs.fresh)
    return data.subarray(32)
  }
  sendStatic () { return this.seal(this.#own.publicKey) }
  takeStatic (data) {
    if (data.length < 32 + tag) throw fails('message is not long enough')
    this.#theirs.static = this.open(data.slice(0, 32 + tag)).slice()
    return data.subarray(32 + tag)
  }
  split () { return this.#crypto.getHKDF(this.#chain, none).slice(0, 2).map(key => new Cipher(this.#crypto, key)) }
}

const signed = key => join(bytes('noise-libp2p-static-key:'), key)
async function introduce (key, own, certhashes, muxers) {
  const extensions = message([...certhashes.map(hash => [1, hash]), ...muxers.map(name => [2, name])])
  return message([[1, publicKeyToProtobuf(key.publicKey)], [2, await key.sign(signed(own.publicKey))], [4, extensions]])
}
async function meet (payload, remote, expected) {
  const row = []
  const remoteExtensions = { webtransportCerthashes: [], streamMuxers: [] }
  for (const [num, value] of fields(payload)) {
    row[num] = value
    if (num === 4) for (const [n, part] of fields(value)) if (n < 3) remoteExtensions[n === 1 ? 'webtransportCerthashes' : 'streamMuxers'].push(n === 1 ? part.slice() : text(part))
  }
  const publicKey = publicKeyFromProtobuf(row[1])
  const remotePeer = peerIdFromPublicKey(publicKey)
  if (expected && !equal(expected.toMultihash().bytes, remotePeer.toMultihash().bytes)) throw error('UnexpectedPeerError', `Payload peer id ${remotePeer} does not match expected remote peer id ${expected}`)
  if (isRare(publicKey.type)) await bring('keys', true)
  if (!await publicKey.verify(signed(remote), row[2])) throw error('UnexpectedPeerError', 'Invalid payload signature')
  return { remotePeer, remoteExtensions }
}

async function shake (conn, key, outbound, own, { signal, remotePeer }, muxers) {
  const { crypto = pureJsCrypto } = own
  const pair = own.pair ??= own.key.length ? crypto.generateX25519KeyPairFromSeed(own.key) : crypto.generateX25519KeyPair()
  const input = reader(conn, frame)
  const send = async data => { if (!conn.send(framed(data))) await conn.onDrain?.({ signal }) }
  const state = new Handshake(crypto, own.prologue, pair)
  try {
    const payload = await introduce(key, pair, own.certhashes, muxers)
    let who
    if (outbound) {
      await send(join(state.sendFresh(), state.seal(none)))
      let rest = state.takeFresh(await input.read(signal))
      state.secret('fresh', 'fresh')
      rest = state.takeStatic(rest)
      state.secret('fresh', 'static')
      who = await meet(state.open(rest), state.remote, remotePeer)
      const last = state.sendStatic()
      state.secret('static', 'fresh')
      await send(join(last, state.seal(payload)))
    } else {
      state.open(state.takeFresh(await input.read(signal)))
      const fresh = state.sendFresh()
      state.secret('fresh', 'fresh')
      const answer = state.sendStatic()
      state.secret('static', 'fresh')
      await send(join(fresh, answer, state.seal(payload)))
      const rest = state.takeStatic(await input.read(signal))
      state.secret('fresh', 'static')
      who = await meet(state.open(rest), state.remote, remotePeer)
    }
    const [first, second] = state.split()
    return { ...who, sender: outbound ? first : second, receiver: outbound ? second : first }
  } finally { input.done() }
}

/** Like `secure` in upgrade.js */
export async function secure (conn, key, outbound, own, opts = {}, muxers = [], counts = {}) {
  opts.signal?.throwIfAborted()
  const { sender, receiver, remotePeer, remoteExtensions } = await shake(conn, key, outbound, own, opts, muxers)
  let live = true
  let buf = none
  const stream = new Stream('', '/noise', conn.direction, {
    write (data) {
      for (let at = 0; at < data.length; at += most - tag) {
        if (!conn.send(framed(sender.seal(none, data.slice(at, at + most - tag))))) stream.writableNeedsDrain = true
        counts.sealed?.increment()
      }
      return data.length
    },
    async fin () { await conn.close() },
    done (reset) {
      if (!live) return
      live = false
      for (const [type, listener] of Object.entries(listeners)) conn.removeEventListener(type, listener)
      if (reset) conn.abort(error('StreamAbortedError'))
    }
  }, { maxReadBufferLength: conn.maxReadBufferLength, maxWriteBufferLength: conn.maxWriteBufferLength })
  const listeners = {
    message ({ data }) {
      buf = join(buf, bytes(data))
      try {
        for (let found = frame(buf); found && live; found = frame(buf)) {
          buf = buf.subarray(found[1])
          const plain = receiver.open(none, found[0])
          counts.opened?.increment()
          if (plain.length) stream.onData(plain.slice())
        }
      } catch {
        counts.broken?.increment()
        stream.abort(fails())
      }
    },
    remoteCloseWrite: () => stream.remoteEnd(),
    drain: () => stream.flushWrite(),
    close: evt => stream.finish(evt.error)
  }
  for (const [type, listener] of Object.entries(listeners)) conn.addEventListener(type, listener)
  const mine = outbound ? muxers : remoteExtensions.streamMuxers
  const others = outbound ? remoteExtensions.streamMuxers : muxers
  const muxer = mine.find(name => others.includes(name))
  if (mine.length && others.length && !muxer) throw fails('Early muxer negotiation was requested but the initiator and responder had no common muxers')
  return { connection: stream, remotePeer, remoteExtensions, muxer }
}
