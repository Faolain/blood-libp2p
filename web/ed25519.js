// The browser's own Ed25519. Old browsers and pages without a secure context have none.
const subtle = globalThis.crypto?.subtle
const name = 'Ed25519'
const pkcs8 = [0x30, 0x2e, 2, 1, 0, 0x30, 5, 6, 3, 0x2b, 0x65, 0x70, 4, 0x22, 4, 0x20]

let known
export const native = () => known ??= subtle ? subtle.generateKey(name, false, ['sign', 'verify']).then(() => true, () => false) : Promise.resolve(false)

const secret = (seed, extractable = false) => subtle.importKey('pkcs8', Uint8Array.of(...pkcs8, ...seed), name, extractable, ['sign'])
export async function publicHalf (seed) {
  const { x } = await subtle.exportKey('jwk', await secret(seed, true))
  return Uint8Array.from(atob(x.replaceAll('-', '+').replaceAll('_', '/')), c => c.charCodeAt(0))
}
export const sign = async (seed, data) => new Uint8Array(await subtle.sign(name, await secret(seed), data))

// Browsers differ in which odd keys and signatures they take. Ours takes none of them, so these are refused as well.
const P = 2n ** 255n - 19n
const L = 2n ** 252n + 27742317777372353535851937790883648493n
const number = data => data.reduceRight((n, b) => n << 8n | BigInt(b), 0n)
const mod = n => { n %= P; return n < 0n ? n + P : n }
const sound = new Set()
/** Whether a point on the curve is of prime order and in its one encoding. All that others can be is public, so time may tell. */
export function isSound (key) {
  const known = String(key)
  if (sound.has(known)) return true
  const y = number(key) & 2n ** 255n - 1n
  // The ladder can't do with the points of order 1 and 2.
  if (y >= P - 1n || y === 1n) return false
  // Montgomery's: L times the point has to be the neutral one, whose z is 0.
  const [x1, z1] = [1n + y, mod(1n - y)]
  let [a, c, b, d] = [1n, 0n, x1, z1]
  for (let i = 252n; i >= 0n; i--) {
    const bit = L >> i & 1n
    if (bit) [a, c, b, d] = [b, d, a, c]
    const [s, t] = [a + c, a - c]
    const [u, v] = [(b - d) * s % P, (b + d) * t % P]
    const [ss, tt] = [s * s % P, t * t % P]
    const e = ss - tt
    ;[b, d] = [(u + v) ** 2n % P * z1 % P, (u - v) ** 2n % P * x1 % P]
    ;[a, c] = [ss * tt % P, e * (ss + 121665n * e) % P]
    if (bit) [a, c, b, d] = [b, d, a, c]
  }
  if (c !== 0n) return false
  if (sound.size > 999) sound.clear()
  sound.add(known)
  return true
}
export async function verify (key, data, signature) {
  if (number(signature.subarray(32)) >= L || number(signature.subarray(0, 32)) === 1n) return false
  const valid = subtle.verify(name, await subtle.importKey('raw', key, name, false, ['verify']), signature, data)
  valid.catch(() => {})
  // The browser verifies on another thread meanwhile.
  return isSound(key) && await valid
}

/** What the swarm asks. `raw` is the node's key if that is an Ed25519 key. */
export function proofs (raw) {
  const key = raw && secret(raw.subarray(0, 32))
  key?.catch(() => {})
  return {
    sign: async text => new Uint8Array(await subtle.sign(name, await key, text)),
    check: async (key, text, signature) => await verify(key, text, signature) ? 1 : -1
  }
}
