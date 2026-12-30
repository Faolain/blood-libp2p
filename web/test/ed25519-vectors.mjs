// Signatures on which implementations of Ed25519 disagree, made here with plain arithmetic: small and mixed order, numbers and
// points not in their one encoding.
import { createHash } from 'node:crypto'

const p = 2n ** 255n - 19n
const L = 2n ** 252n + 27742317777372353535851937790883648493n
const mod = (a, m = p) => (a % m + m) % m
const power = (a, e) => { let r = 1n; for (a = mod(a); e; e >>= 1n) { if (e & 1n) r = mod(r * a); a = mod(a * a) } return r }
const inverse = a => power(a, p - 2n)
const d = mod(-121665n * inverse(121666n))
const root = power(2n, (p - 1n) / 4n)
const add = ([x1, y1], [x2, y2]) => {
  const t = mod(d * x1 % p * x2 % p * y1 % p * y2)
  return [mod((x1 * y2 + x2 * y1) * inverse(1n + t)), mod((y1 * y2 + x1 * x2) * inverse(1n - t))]
}
const zero = [0n, 1n]
const times = (n, q) => { let r = zero; for (; n; n >>= 1n) { if (n & 1n) r = add(r, q); q = add(q, q) } return r }
function point (y, sign) {
  const u = mod(y * y - 1n)
  const v = mod(d * y * y + 1n)
  let x = mod(u * power(v, 3n) % p * power(u * power(v, 7n), (p - 5n) / 8n))
  if (mod(v * x * x) !== u) x = mod(x * root)
  if (mod(v * x * x) !== u) return
  return [(x & 1n) === sign ? x : mod(-x), mod(y)]
}
const base = point(mod(4n * inverse(5n)), 0n)
const number = data => data.reduceRight((n, b) => n << 8n | BigInt(b), 0n)
const encode = n => Uint8Array.from({ length: 32 }, (_, i) => Number(n >> BigInt(8 * i) & 255n))
const pack = ([x, y], extra = 0n) => encode(y + extra | (x & 1n) << 255n)
const hash = (...parts) => number(createHash('sha512').update(Buffer.concat(parts)).digest())

// One of the eight points of small order generates them all.
let eighth
for (let y = 2n; !eighth; y++) {
  const q = point(y, 0n)
  const t = q && times(L, q)
  if (t && times(4n, t)[1] !== 1n) eighth = t
}
const small = Array.from({ length: 8 }, (_, i) => times(BigInt(i), eighth))
const secret = 0x1234567890abcdef1234567890abcdef1234567890abcdefn
const nonce = 0xfedcba0987654321fedcba0987654321n
const full = q => q === zero ? 'neutral' : 'order ' + [1, 8, 4, 8, 2, 8, 4, 8][small.indexOf(q)]

/** `plain`: whether S*B = R + h*A. `eight`: whether eight times that holds, which lets points of small order cancel out. */
function made (name, A, R, s, wish = () => true) {
  for (let i = 0; ; i++) {
    const message = new TextEncoder().encode(name + i)
    const h = mod(hash(R, A, message), L)
    if (i < 200 && !wish(h)) continue
    return { name, key: [...A], signature: [...R, ...encode(typeof s === 'function' ? s(h) : s)], message: [...message] }
  }
}
export function vectors () {
  const A = times(secret, base)
  const R = times(nonce, base)
  const [a, r] = [pack(A), pack(R)]
  const answer = h => mod(nonce + h * secret, L)
  const all = [
    made('good', a, r, answer),
    made('S + L', a, r, h => answer(h) + L),
    made('S = 0', a, r, 0n),
    made('wrong S', a, r, h => mod(answer(h) + 1n, L)),
    made('key not on the curve', encode(2n), r, answer),
    made('R not on the curve', a, encode(2n), answer),
    made('key y = p + 2, not on the curve', encode(p + 2n), r, answer),
    made('key y = p + 3', encode(p + 3n), r, answer)
  ]
  small.forEach((t, i) => {
    const n = BigInt(i)
    const what = i + '/8, ' + (i ? full(t) : 'neutral')
    // With a key of small order anyone can sign: S*B = R + h*A with S the nonce, if h is a multiple of the order.
    all.push(made('small key ' + what, pack(t), r, nonce, h => h * n % 8n === 0n))
    all.push(made('small key and R ' + what, pack(t), pack(small[(8 - i) % 8]), 0n, h => (h * n + 8n - n) % 8n === 0n))
    if (!i) return
    all.push(made('small R ' + what, a, pack(t), h => mod(h * secret, L)))
    all.push(made('mixed key, cancelled ' + what, pack(add(A, t)), r, answer, h => h * n % 8n === 0n))
    all.push(made('mixed key, left over ' + what, pack(add(A, t)), r, answer, h => h * n % 8n !== 0n))
    all.push(made('mixed R ' + what, a, pack(add(R, t)), answer))
    all.push(made('mixed key and R, cancelled ' + what, pack(add(A, t)), pack(add(R, t)), answer, h => (h + 1n) * n % 8n === 0n))
  })
  all.push(made('neutral R', a, pack(zero), h => mod(h * secret, L)))
  // Second encodings: y + p, and a sign for x = 0
  const twice = [['neutral, y + p', encode(p + 1n), 0], ['neutral, sign', encode(1n | 1n << 255n), 0], ['neutral, both', encode(p + 1n | 1n << 255n), 0],
    ['order 2, sign', encode(p - 1n | 1n << 255n), 4], ['order 4, y + p', encode(p), 2], ['order 4, y + p, sign', encode(p | 1n << 255n), 6]]
  for (const [what, bytes, n] of twice) {
    all.push(made('second encoding of the key: ' + what, bytes, r, nonce, h => h * BigInt(n) % 8n === 0n))
    all.push(made('second encoding of R: ' + what, a, bytes, h => mod(h * secret, L)))
    all.push(made('second encoding of key and R: ' + what, bytes, bytes, 0n, h => (h + 1n) * BigInt(n) % 8n === 0n))
  }
  return all
}
