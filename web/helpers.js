import { bring, invoke, bytes, text, error } from './values.js'
import { random } from './host.js'
import { blooded } from './init.js'
import { message, fields } from './store.js'

function codec (op, input, extra) {
  const [status, parts] = invoke((e, ...args) => e.web_codec(op, ...args), bytes(input), extra && bytes(extra))
  if (status < 0) throw error(op === 25 ? 'InvalidCryptoExchangeError' : 'InvalidParametersError')
  return parts
}

export class Record {
  constructor (key, value, timeReceived) {
    for (const [name, data] of Object.entries({ key, value })) {
      if (!(data instanceof Uint8Array)) throw Error(name + ' must be a Uint8Array')
    }
    Object.assign(this, { key, value, timeReceived })
  }
  prepareSerialize () {
    return { key: this.key, value: this.value, timeReceived: this.timeReceived.toISOString().replace('Z', '000000Z') }
  }
  serialize () {
    const { key, timeReceived, value } = this.prepareSerialize()
    if (timeReceived.length !== 30 || key.length + value.length > 4194258) throw error('InvalidParametersError')
    return message([[1, key], [2, value], [5, timeReceived]])
  }
  static deserialize (input) {
    const row = []
    try { for (const [num, part] of fields(input)) row[num] = part } catch { throw RangeError('index out of range') }
    return new Record(row[1] ?? new Uint8Array(), row[2] ?? new Uint8Array(), new Date(text(row[5] ?? new Uint8Array())))
  }
  static fromDeserialized ({ key, value, timeReceived }) {
    const date = new Date(timeReceived)
    if (!Number.isFinite(+date)) throw Error('Invalid format')
    return new Record(key, value, date)
  }
}

function cipher (op, data, nonce, ad, key) {
  if (key.length !== 32 || nonce.length !== 12 || ad.length > 16777172) throw error('InvalidParametersError')
  const header = new Uint8Array(44 + ad.length)
  header.set(key)
  header.set(nonce, 32)
  header.set(ad, 44)
  try { return codec(op, header, data)[0] } finally { header.fill(0) }
}
function fromSeed (privateKey) {
  return { privateKey, publicKey: codec(22, privateKey)[0] }
}
export const pureJsCrypto = /* #__PURE__ */ blooded({
  hashSHA256: data => codec(20, data)[0],
  getHKDF (ck, ikm) {
    const [out] = codec(21, ck, ikm)
    return [0, 32, 64].map(i => out.subarray(i, i + 32))
  },
  generateX25519KeyPair: () => fromSeed(random(32)),
  generateX25519KeyPairFromSeed: fromSeed,
  generateX25519SharedKey: (secret, pub) => codec(23, secret, pub)[0],
  chaCha20Poly1305Encrypt: (data, nonce, ad, key) => cipher(24, data, nonce, ad, key),
  chaCha20Poly1305Decrypt (data, nonce, ad, key, dst) {
    const out = cipher(25, data, nonce, ad, key)
    if (!dst) return out
    if (dst.length !== out.length) throw error('InvalidParametersError')
    dst.set(out)
    return dst
  }
})

export async function keyStretcher (cipher, hash, secret) {
  const type = ['AES-128', 'AES-256', 'Blowfish'].indexOf(cipher)
  const alg = ['SHA1', 'SHA256', 'SHA512'].indexOf(hash)
  if (type < 0 || alg < 0 || !(secret instanceof Uint8Array)) throw error('InvalidParametersError')
  const iv = type === 2 ? 8 : 16
  const mac = iv + (type === 0 ? 16 : 32)
  const half = mac + 20
  await Promise.all(['tools', ...alg === 2 ? ['ed25519'] : []].map(part => bring(part)))
  const [out] = codec(26, secret, Uint8Array.of(alg + 1, 2 * half))
  const keys = i => ({ iv: out.subarray(i, i + iv), cipherKey: out.subarray(i + iv, i + mac), macKey: out.subarray(i + mac, i + half) })
  return { k1: keys(0), k2: keys(half) }
}

const base64url = data => btoa(String.fromCharCode(...data)).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')
export async function generateEphemeralKeyPair (namedCurve) {
  const bits = { 'P-256': 256, 'P-384': 384, 'P-521': 528 }[namedCurve]
  if (typeof bits !== 'number') throw error('InvalidParametersError')
  random(1)
  const algorithm = { name: 'ECDH', namedCurve }
  const pair = await crypto.subtle.generateKey(algorithm, false, ['deriveBits'])
  return {
    key: new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey)),
    async genSharedKey (theirs, own) {
      const half = bits / 8
      const point = raw => {
        if (raw[0] !== 4) throw error('InvalidParametersError', 'Cannot unmarshal public key - invalid key format')
        return { kty: 'EC', crv: namedCurve, x: base64url(raw.subarray(1, half + 1)), y: base64url(raw.subarray(half + 1)), ext: true }
      }
      const privateKey = own == null ? pair.privateKey : await crypto.subtle.importKey('jwk', { ...point(own.public), d: base64url(own.private) }, algorithm, false, ['deriveBits'])
      const pub = await crypto.subtle.importKey('jwk', point(theirs), algorithm, false, [])
      return new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: pub }, privateKey, bits))
    }
  }
}

export { privateKeyFromCryptoKeyPair, privateKeyToCryptoKeyPair } from './keys.js'
