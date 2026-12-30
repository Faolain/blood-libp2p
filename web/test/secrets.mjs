// The ML-KEM-768 that pages load: NIST's vectors, the OpenSSL of Node in both directions, and whether an instruction branches on a secret, uses
// one as an address or divides it. What an engine then makes of the instructions is another matter (pkg/mlkem/README.md).
import './env.mjs'
import assert from 'node:assert/strict'
import { createHash, createPrivateKey, createPublicKey, decapsulate, encapsulate, randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { bring, invoke } from '../values.js'
import { checkVectors, kemVectors } from './kem.mjs'
import { Machine } from './taint.mjs'

// The names of the part's functions, by their number. The build has written them down.
const [first, ...listed] = (await readFile('build/link/libp2p-mlkem.txt', 'utf8')).trim().split('\n')
const names = new Map(listed.map((name, i) => [Number(first) + i, name]))
const read = name => readFile(new URL('../' + name, import.meta.url))
const [main, part] = await Promise.all([read('libp2p.wasm'), read('libp2p-mlkem.wasm')])
await bring('mlkem')
const spoil = data => data.map((b, i) => i === 700 ? b ^ 1 : b)
const web = (op, ...parts) => invoke((e, ...args) => e.web_kem(op, ...args), Buffer.concat(parts))
console.log('NIST:', await checkVectors(invoke, await kemVectors()))
if (decapsulate) {
  const url = data => Buffer.from(data).toString('base64url')
  const jwk = (seed, ek) => ({ kty: 'AKP', alg: 'ML-KEM-768', pub: url(ek), ...seed && { priv: url(seed) } })
  for (let i = 0; i < 100; i++) {
    const seed = randomBytes(64)
    const [status, [ek]] = web(0, seed)
    assert.deepEqual([status, ek.length], [0, 1184])
    const theirs = createPrivateKey({ key: jwk(seed, ek), format: 'jwk' })
    const { ciphertext, sharedKey } = encapsulate(createPublicKey({ key: jwk(undefined, ek), format: 'jwk' }))
    assert.deepEqual(Buffer.from(web(2, seed, ciphertext)[1][0]), sharedKey)
    assert.deepEqual(Buffer.from(web(2, seed, spoil(ciphertext))[1][0]), decapsulate(theirs, spoil(ciphertext)))
    const [, [ct, secret]] = web(1, ek, randomBytes(32))
    assert.deepEqual(decapsulate(theirs, ct), Buffer.from(secret))
  }
  console.log('OpenSSL', process.versions.openssl, 'agrees 100 times in both directions, and on what a changed ciphertext gives')
} else console.log('This Node has no ML-KEM to compare with')

// What can't be right gets no answer.
const [, [sample]] = web(0, randomBytes(64))
const large = Uint8Array.from(sample)
large.set([255, 255], 0)
for (const [op, ...parts] of [[0, new Uint8Array(63)], [0, new Uint8Array(65)], [1, sample, new Uint8Array(31)], [1, sample.subarray(1), new Uint8Array(32)], [1, large, new Uint8Array(32)],
  [2, new Uint8Array(64)], [2, new Uint8Array(64 + 1087)], [2, new Uint8Array(64 + 1089)], [3, new Uint8Array(64)]]) assert.deepEqual(web(op, ...parts), [-1, []], op + ' ' + parts.map(p => p.length))

/** Calls `web_kem` with `data`, of which the bytes in `secret` are secret, and says where it depended on them. The seed of the matrix comes from
 * a secret but is public, `rho`. */
const results = []
const machine = new Machine({ main, parts: { mlkem: part }, names: { mlkem: names }, host: { web_result: (p, n) => { results.push(Buffer.from(machine.memory.subarray(p, p + n))) }, web_ready: () => 1 } })
function follow (op, data, secret, rho) {
  results.length = 0
  machine.found.clear()
  machine.open = new Set(rho && [0, 8, 16, 24].map(at => rho.readBigUInt64LE(at)))
  const at = machine.call('blood_alloc', data.length, 16)
  machine.memory.set(data, at)
  machine.secret.fill(0)
  machine.secret.fill(1, at + secret[0], at + secret[1])
  const before = machine.steps
  assert.equal(machine.call('web_kem', op, at, data.length) | 0, 0)
  const all = results.map(r => Buffer.from(r))
  machine.call('blood_free', at, data.length)
  return { results: all, steps: machine.steps - before, found: [...machine.found.keys()] }
}
const steps = new Map()
let ek
for (let i = 0; i < 10; i++) {
  const seed = randomBytes(64)
  const rho = createHash('sha3-512').update(seed.subarray(0, 32)).update(Uint8Array.of(3)).digest().subarray(0, 32)
  const made = follow(0, seed, [0, 64], rho)
  assert.deepEqual(made.results[0], Buffer.from(web(0, seed)[1][0]))
  // The matrix takes as long as its seed wants, so only what is sealed to one key takes the same number of steps.
  ek ??= made.results[0]
  const sealed = follow(1, Buffer.concat([made.results[0], randomBytes(32)]), [1184, 1216])
  const again = follow(1, Buffer.concat([ek, randomBytes(32)]), [1184, 1216])
  const opened = [sealed.results[0], spoil(sealed.results[0])].map(ct => follow(2, Buffer.concat([seed, ct]), [0, 64], rho))
  assert.deepEqual(opened[0].results[0], sealed.results[1])
  assert.notDeepEqual(opened[1].results[0], sealed.results[1])
  assert.equal(opened[0].steps, opened[1].steps)
  steps.set(again.steps, seed)
  for (const [name, r] of Object.entries({ made, sealed, again, good: opened[0], refused: opened[1] })) assert.deepEqual(r.found, [], name)
}
assert.equal(steps.size, 1)
console.log('No branch, select, address, length or division depends on a secret:', machine.steps, 'instructions followed')

// That it would be seen: reading a key branches on it, which is right as long as the key is public.
const control = follow(1, Buffer.concat([ek, randomBytes(32)]), [0, 1184])
assert.ok(control.found.some(place => place.startsWith('branch')), control.found)
