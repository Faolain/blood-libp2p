// Peer IDs and keys
import { bytes, convert, equal, error, bring, isRare, text } from './values.js'
import * as browser from './ed25519.js'
import { random } from './host.js'

const peerSymbol = Symbol.for('@libp2p/peer-id')
const LIBP2P_KEY = 0x72
const HTTP_GATEWAY = 0x920

const base64 = data => btoa(String.fromCharCode(...data)).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')
const fromBase64 = s => Uint8Array.from(atob(s.replaceAll('-', '+').replaceAll('_', '/')), c => c.charCodeAt(0))
export function base32 (data) {
  let out = 'b'
  let bits = 0
  let held = 0
  for (const byte of data) {
    held = held << 8 | byte
    for (bits += 8; bits >= 5; bits -= 5) out += 'abcdefghijklmnopqrstuvwxyz234567'[held >> bits - 5 & 31]
    held &= (1 << bits) - 1
  }
  return bits ? out + 'abcdefghijklmnopqrstuvwxyz234567'[held << 5 - bits & 31] : out
}

export function base58 (data) {
  let n = data.reduce((sum, byte) => sum * 256n + BigInt(byte), 0n)
  let out = ''
  for (; n; n /= 58n) out = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'[n % 58n] + out
  return '1'.repeat(data.findIndex(byte => byte) === -1 ? data.length : data.findIndex(byte => byte)) + out
}

// The parts of a DER sequence, each without its header. Only for keys that Blood has read already.
function parts (der) {
  const out = []
  function item (at) {
    let size = der[at + 1]
    let start = at + 2
    if (size > 127) {
      const count = size - 128
      size = 0
      while (start < at + 2 + count) size = size * 256 + der[start++]
    }
    return [start, start + size]
  }
  let [at, end] = item(0)
  while (at < end) {
    const [start, next] = item(at)
    out.push(der.subarray(start, next))
    at = next
  }
  return out
}
const integer = data => base64(data[0] === 0 ? data.subarray(1) : data)

function rsaJwk (raw) {
  if (raw[0] !== 48) throw error('InvalidParametersError')
  const all = parts(raw)
  if (all.length === 2) {
    const [n, e] = parts(all[1].subarray(1))
    return { kty: 'RSA', n: integer(n), e: integer(e) }
  }
  return Object.fromEntries([['kty', 'RSA'], ...['n', 'e', 'd', 'p', 'q', 'dp', 'dq', 'qi'].map((name, i) => [name, integer(all[i + 1])])])
}
// An uncompressed point is the last thing in either form of a P-256 key.
function ecJwk (raw, d) {
  const curve = { ext: true, kty: 'EC', crv: 'P-256', key_ops: [d ? 'sign' : 'verify'], x: base64(raw.slice(-64, -32)), y: base64(raw.slice(-32)) }
  return d ? { ...curve, d: base64(d) } : curve
}

const P256 = [6, 8, 42, 134, 72, 206, 61, 3, 1, 7]
const pkix = point => Uint8Array.of(48, 89, 48, 19, 6, 7, 42, 134, 72, 206, 61, 2, 1, ...P256, 3, 66, 0, 4, ...point)
// js-libp2p writes public ECDSA keys in a form of its own, for which this gives the usual one.
const JS_PUBLIC = [48, 85, 2, 1, 1, 160, 10, ...P256, 161, 68, 3, 66, 0, 4]
const usual = raw => raw.length === 87 && JS_PUBLIC.every((x, i) => raw[i] === x) ? pkix(raw.subarray(23)) : raw
// The two numbers of a signature as DER. WebCrypto and js-libp2p have them side by side.
function derSignature (sig) {
  const numbers = [sig.subarray(0, 32), sig.subarray(32)].map(n => {
    let i = 0
    while (i < 31 && !n[i]) i++
    return n[i] > 127 ? [0, ...n.subarray(i)] : [...n.subarray(i)]
  })
  const body = numbers.flatMap(n => [2, n.length, ...n])
  return Uint8Array.of(48, body.length, ...body)
}

async function signEd (raw, data) {
  if (await browser.native()) return browser.sign(raw.subarray(0, 32), data)
  await bring('ed25519')
  return convert(5, raw.subarray(0, 32), data)[0]
}
const verifiers = {
  async Ed25519 (key, data, sig) {
    if (sig.length !== 64) return false
    if (await browser.native()) return browser.verify(key, data, sig)
    await bring('ed25519')
    return convert(6, Uint8Array.of(...key, ...sig), data)
  },
  secp256k1: (key, data, sig) => sig.length > 0 && sig.length <= 73 && convert(10, Uint8Array.of(...key, ...sig), data) === 1,
  async RSA (key, data, sig) {
    if (sig.length > 1024) return false
    await bring('keys')
    return convert(15, Uint8Array.of(key.length >> 8, key.length & 255, ...key, ...sig), data) === 1
  }
}
verifiers.ECDSA = async (key, data, sig) => await verifiers.RSA(key, data, sig) || (sig.length === 64 && verifiers.RSA(key, data, derSignature(sig)))
async function signRare (raw, data) {
  await bring('keys')
  return convert(13, raw, data)[0]
}
const jwks = { RSA: rsaJwk, ECDSA: ecJwk }

// As in js-libp2p, all but secp256k1 keys answer with a promise.
const checked = (result, opts) => result.then?.(x => { opts?.signal?.throwIfAborted(); return x }) ?? result

// IDs and keys are data with their methods on a class, as in js-libp2p, so that two of the same peer are deeply equal, also one of ours and one of
// js-libp2p's, and can be cloned. What only we need isn't enumerable. Some test libraries compare the names of classes too.
const hide = (object, key, value) => Object.defineProperty(object, key, { value })
const byType = (Base, suffix) => Object.fromEntries(['RSA', 'Ed25519', 'secp256k1', 'ECDSA'].map(type => {
  const name = type[0].toUpperCase() + type.slice(1) + suffix
  return [type, { [name]: class extends Base {} }[name]]
}))
class Digest {
  constructor (bytes, at = 2) {
    this.code = bytes[0]
    this.digest = bytes.slice(at)
    this.size = this.digest.length
    this.bytes = bytes
  }
}
class CID {
  version = 1
  constructor (code, prefix, multihash) {
    this.code = code
    this.multihash = multihash
    // By this multiformats knows a CID from another copy of itself.
    this['/'] = this.bytes = Uint8Array.of(...prefix, ...multihash.bytes)
  }
  toString (encoder) { return encoder ? encoder.encode(this.bytes) : base32(this.bytes) }
  toJSON () { return { '/': this.toString() } }
  equals (other) { return equal(this.bytes, other?.bytes) }
}
const publicKeys = byType(class {
  constructor (type, raw, id) {
    this.type = type
    this.raw = raw
    hide(this, 'id', id)
    if (jwks[type]) Object.defineProperty(this, 'jwk', { enumerable: true, get: () => jwks[type](raw) })
  }
  toMultihash () { return this.id.multihash }
  toCID () { return this.id.toCID() }
  toString () { return this.id.toString() }
  equals (other) { return equal(this.raw, other?.raw) }
  verify (data, signature, opts) {
    opts?.signal?.throwIfAborted()
    return checked(verifiers[this.type](this.raw, bytes(data), signature), opts)
  }
}, 'PublicKey')
const privateKeys = byType(class {
  constructor (type, raw, publicKey) {
    this.type = type
    this.raw = raw
    this.publicKey = publicKey
    if (jwks[type]) Object.defineProperty(this, 'jwk', { enumerable: true, get: () => type === 'RSA' ? rsaJwk(raw) : ecJwk(raw, raw.subarray(7, 39)) })
  }
  equals (other) { return equal(this.raw, other?.raw) }
  sign (data, opts) {
    opts?.signal?.throwIfAborted()
    const { type, raw } = this
    return type === 'secp256k1' ? convert(9, raw, bytes(data))[0] : checked((isRare(type) ? signRare : signEd)(raw, bytes(data)), opts)
  }
}, 'PrivateKey')

export const isPeerId = x => Boolean(x?.[peerSymbol])
class PeerId {
  [peerSymbol] = true
  constructor (type, multihash, name) {
    this.type = type
    this.multihash = multihash
    this.publicKey = undefined
    hide(this, 'name', name)
  }
  get [Symbol.toStringTag] () { return `PeerId(${this})` }
  [Symbol.for('nodejs.util.inspect.custom')] () { return `PeerId(${this.url ?? this})` }
  toMultihash () { return this.multihash }
  toCID () { return new CID(LIBP2P_KEY, [1, LIBP2P_KEY], this.multihash) }
  toString () { return this.name }
  toJSON () { return this.toString() }
  equals (other) { return typeof other === 'string' ? this.toString() === other : equal(this.multihash.bytes, other?.toMultihash?.().bytes ?? other) }
}
const peerIds = byType(PeerId, 'PeerId')
class URLPeerId extends PeerId {
  constructor (url, multihash) {
    super('url', multihash)
    this.url = url
  }
  toCID () { return new CID(HTTP_GATEWAY, [1, 160, 18], this.multihash) }
  toString () { return this.toCID().toString() }
  equals (other) { return other != null && this.toString() === (other instanceof Uint8Array ? text(other) : String(other)) }
}
function peer (op, value) {
  const [raw, base58, , key] = convert(op, value)
  const mh = new Digest(raw)
  if (raw[0] === 0 && !key) return urlPeer(mh.digest)
  const type = raw[0] === 18 ? 'RSA' : raw[3] === 2 ? 'secp256k1' : 'Ed25519'
  const id = new peerIds[type](type, mh, text(base58))
  if (key) id.publicKey = new publicKeys[type](type, key, id)
  return id
}
function urlPeer (digest) {
  let url
  try { url = new URL(text(digest)).toString() } catch { throw error('InvalidMultihashError', 'Supplied PeerID Multihash is invalid') }
  const data = bytes(url)
  if (data.length > 1024) throw error('InvalidMultihashError', 'URL too long')
  const size = data.length < 128 ? [data.length] : [data.length & 127 | 128, data.length >> 7]
  return new URLPeerId(url, new Digest(Uint8Array.of(0, ...size, ...data), size.length + 1))
}

export function peerIdFromString (s, decoder) {
  // Like js-libp2p, use the decoder for other forms than the usual ones alone.
  if (/^([1Q]|k51qzi5uqu5|kzwfwjn5ji4|k2k4r8|bafz)/.test(s)) return peer(2, s)
  if (typeof decoder !== 'object') {
    // Blood also knows IDs in other bases.
    try { return peer(2, s) } catch { throw error('InvalidParametersError', 'Please pass a multibase decoder for strings that do not start with "1" or "Q"') }
  }
  return peer(3, decoder.decode(s))
}
export function peerIdFromMultihash (mh) {
  try { return peer(3, mh.bytes) } catch {
    if (mh.code !== 0 || !mh.digest) throw error('InvalidMultihashError', 'Supplied PeerID Multihash is invalid')
    return urlPeer(mh.digest)
  }
}
export function peerIdFromCID (cid) {
  if (!cid?.multihash || cid.version == null || (cid.version === 1 && ![LIBP2P_KEY, HTTP_GATEWAY].includes(cid.code))) throw error('InvalidCIDError', 'Supplied PeerID CID is invalid')
  return cid.code === HTTP_GATEWAY ? urlPeer(cid.multihash.digest) : peerIdFromMultihash(cid.multihash)
}
export function peerIdFromPublicKey (key) {
  if (key.type === 'ECDSA') throw error('UnsupportedKeyTypeError')
  const id = peerIdFromMultihash(key.toMultihash())
  if (!id.publicKey) id.publicKey = key
  return id
}
export const peerIdFromPrivateKey = key => peerIdFromPublicKey(key.publicKey)

export async function generateKeyPairFromSeed (type, seed) {
  if (type !== 'Ed25519' && type !== 'secp256k1') throw error('UnsupportedKeyTypeError')
  const secp = type === 'secp256k1'
  if (seed.length !== 32) throw error('InvalidParametersError')
  let pub, id
  if (!secp && await browser.native()) {
    pub = await browser.publicHalf(seed)
    id = Uint8Array.of(0, 36, 8, 1, 18, 32, ...pub)
  } else {
    if (!secp) await bring('ed25519')
    ;[pub, id] = convert(secp ? 8 : 4, seed)
  }
  return new privateKeys[type](type, secp ? seed.slice() : Uint8Array.of(...seed, ...pub), peer(3, id).publicKey)
}
export async function generateKeyPair (type, how) {
  if (type === 'RSA') {
    const modulusLength = parseInt(how ?? 2048, 10)
    if (!(modulusLength >= 2048 && modulusLength <= 4096)) throw error('InvalidParametersError', 'RSA keys have 2048 to 4096 bits')
    return privateKeyFromCryptoKeyPair(await crypto.subtle.generateKey({ ...rsa, modulusLength, publicExponent: Uint8Array.of(1, 0, 1) }, true, ['sign', 'verify']))
  }
  if (type === 'ECDSA') {
    if (how != null && how !== 'P-256') throw error('InvalidParametersError', 'Unsupported curve, should be P-256')
    return privateKeyFromCryptoKeyPair(await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']))
  }
  return generateKeyPairFromSeed(type, random(32))
}

const kinds = { 0: 'RSA', 3: 'ECDSA' }
export function publicKeyFromProtobuf (data) {
  // The four bytes before js-libp2p's form of an ECDSA key are its type and length.
  if (data.length === 91 && data[0] === 8 && data[1] === 3 && data[2] === 18) data = Uint8Array.of(...[8, 3, 18, 91], ...usual(data.subarray(4)))
  const [id, raw, kind] = convert(7, data)
  const p = peer(3, id)
  if (p.publicKey) return p.publicKey
  const type = kinds[text(kind)]
  return new publicKeys[type](type, raw, p)
}
export const publicKeyToProtobuf = key => convert(14, usual(key.raw))[0]
export const publicKeyFromRaw = raw => publicKeyFromProtobuf(convert(14, usual(raw))[0])
function privateKey (op, data) {
  const [raw, proto, pub] = convert(op, data)
  proto.fill(0)
  const publicKey = publicKeyFromProtobuf(pub)
  return new privateKeys[publicKey.type](publicKey.type, raw, publicKey)
}
export const privateKeyFromProtobuf = data => privateKey(11, data)
export const privateKeyFromRaw = data => privateKey(12, data)
export function privateKeyToProtobuf (key) {
  const [raw, proto] = convert(12, key.raw)
  raw.fill(0)
  return proto
}

export function publicKeyFromMultihash (digest) {
  if (digest.code !== 0) throw error('InvalidMultihashError')
  return publicKeyFromProtobuf(digest.digest)
}
export async function publicKeyForPeer (peer, supplied, options) {
  options?.signal?.throwIfAborted()
  const key = supplied instanceof Uint8Array ? publicKeyFromProtobuf(supplied) : supplied ?? peer.publicKey
  if (!key || !equal(key.toMultihash().bytes, peer.toMultihash().bytes)) throw error('InvalidPublicKeyError')
  return key
}

const rsa = { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }
// WebCrypto uses PKCS#8. Blood takes the inner PKCS#1 RSAPrivateKey.
// RSA keys within Blood's limits always use two length octets here.
function pkcs8Header (length) {
  return Uint8Array.of(48, 130, (length + 22) >> 8, length + 22, 2, 1, 0, 48, 13,
    6, 9, 42, 134, 72, 134, 247, 13, 1, 1, 1, 5, 0, 4, 130, length >> 8, length)
}
export async function privateKeyFromCryptoKeyPair (pair) {
  const { name } = pair.privateKey.algorithm
  if (name === 'ECDSA') {
    const { crv, d, x, y } = await crypto.subtle.exportKey('jwk', pair.privateKey)
    if (crv !== 'P-256') throw error('InvalidParametersError', 'Unsupported curve, should be P-256')
    return privateKeyFromRaw(Uint8Array.of(48, 119, 2, 1, 1, 4, 32, ...fromBase64(d), 160, 10, ...P256, 161, 68, 3, 66, 0, 4, ...fromBase64(x), ...fromBase64(y)))
  }
  if (name !== rsa.name) throw error('InvalidParametersError', 'Only RSA and ECDSA keys are supported')
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey('pkcs8', pair.privateKey))
  try {
    if (!pkcs8Header(pkcs8.length - 26).every((x, i) => pkcs8[i] === x)) throw error('InvalidPrivateKeyError')
    return privateKeyFromRaw(pkcs8.subarray(26))
  } finally { pkcs8.fill(0) }
}
export async function privateKeyToCryptoKeyPair (key) {
  if (key.type !== 'RSA' && key.type !== 'ECDSA') throw error('InvalidParametersError', 'Only RSA and ECDSA keys are supported')
  const algorithm = key.type === 'RSA' ? rsa : { name: 'ECDSA', namedCurve: 'P-256' }
  return {
    privateKey: await crypto.subtle.importKey('jwk', key.jwk, algorithm, true, ['sign']),
    publicKey: await crypto.subtle.importKey('jwk', key.publicKey.jwk, algorithm, true, ['verify'])
  }
}
