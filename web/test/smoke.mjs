import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

const { instance: { exports: e } } = await WebAssembly.instantiate(await readFile('build/smoke.wasm'))
e.__wasm_call_ctors?.()
const handle = e.pair()
assert.notEqual(handle, 0n)
assert.equal(e.transfer(handle), 1)
assert.equal(e.transfer(handle), 0)
console.log('Noise XX + yamux passed')
