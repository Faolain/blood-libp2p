// NIST's vectors for ML-KEM-768 through `web_kem`, which is how pages have it. It takes seeds only, so decapsulation is up to
// secrets.mjs, which asks OpenSSL, and to `interop/mlkem/check.py wasm`, which builds p2p.mlkem by itself and runs all there are.
import { readFile } from 'node:fs/promises'

/** Those in pkg/mlkem/vector_tests.blood */
export async function kemVectors () {
  const text = await readFile(new URL('../../pkg/mlkem/vector_tests.blood', import.meta.url), 'utf8')
  const table = name => [...text.match(new RegExp(`const ${name}:.*?= \\[\n(.*?)\n\\]`, 's'))[1].matchAll(/^ {4}\[(.*)\]$/gm)].map(row => JSON.parse(`[${row[1]}]`))
  return { keys: table('KEYS'), sealed: table('SEALED'), bad: text.match(/const BAD_EK: str = "([0-9a-f]+)"/)[1] }
}

/** Runs them, here or in a page, and says how many. Keys and ciphertexts are there as SHA-256. `invoke` is from values.js. */
export async function checkVectors (invoke, { keys, sealed, bad }) {
  const hex = data => Array.from(data, b => b.toString(16).padStart(2, '0')).join('')
  const bytes = text => Uint8Array.from(text.match(/../g), x => parseInt(x, 16))
  const kem = (op, data) => invoke((e, ...args) => e.web_kem(op, ...args), bytes(data))
  const check = (what, got, want) => { if (got !== want) throw Error(`${what}: ${got} instead of ${want}`) }
  const hash = async data => hex(new Uint8Array(await crypto.subtle.digest('SHA-256', data)))
  for (const [seed, ek] of keys) {
    const [code, [made]] = kem(0, seed)
    check('key', code + await hash(made), 0 + ek)
  }
  for (const [ek, m, ct, secret] of sealed) {
    const [code, [sent, shared]] = kem(1, ek + m)
    check('ciphertext', code + await hash(sent), 0 + ct)
    check('secret', hex(shared), secret)
  }
  const [code, results] = kem(1, bad + sealed[0][1])
  check('a key that NIST calls bad', `${code} ${results.length}`, '-1 0')
  return `${keys.length} keys, ${sealed.length} encapsulations and a bad key`
}
