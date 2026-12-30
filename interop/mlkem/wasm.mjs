// Speaks as interop/mlkem/tool does, with p2p.mlkem as WebAssembly in Node: node wasm.mjs KEM.wasm. See check.py wasm.
import { readFileSync } from 'node:fs'

const module = await WebAssembly.compile(readFileSync(process.argv[2]))
const absent = name => () => { throw Error(name + ' called') }
const e = new WebAssembly.Instance(module, { env: Object.fromEntries(WebAssembly.Module.imports(module).map(({ name }) => [name, absent(name)])) }).exports
const bytes = text => Buffer.from(text, 'hex')
/** Hands over byte strings and takes back as many as `sizes` says, or the code if that isn't 0. */
function call (name, inputs, sizes) {
  const all = [...inputs, ...sizes.map(n => Buffer.alloc(n))]
  const size = all.reduce((n, data) => n + data.length, 1)
  const from = e.blood_alloc(size, 16)
  let at = from
  const places = all.map(data => { new Uint8Array(e.memory.buffer).set(data, at); at += data.length; return [at - data.length, data.length] })
  const code = e[name](...places.flat())
  const results = places.slice(inputs.length).map(([p, n]) => Buffer.from(e.memory.buffer.slice(p, p + n)))
  e.blood_free(from, size)
  return code || results
}
const answer = results => Array.isArray(results) ? results.map(r => r.toString('hex')).join(' ') : 'bad'
const checked = results => Array.isArray(results) ? 'ok' : 'bad'
const answers = {
  keygen: seed => answer(call('kem_keygen', [seed], [1184, 2400])),
  encaps: (ek, m) => answer(call('kem_encaps', [ek, m], [1088, 32])),
  decaps: (dk, ct) => answer(call('kem_decaps', [dk, ct], [32])),
  ek: ek => checked(call('kem_encaps', [ek, Buffer.alloc(32)], [1088, 32])),
  dk: dk => checked(call('kem_decaps', [dk, Buffer.alloc(1088)], [32])),
  time (text) {
    const rounds = Number(text)
    const jobs = [['kem_keygen', [Buffer.alloc(64)], [1184, 2400]]]
    const [ek, dk] = call(...jobs[0])
    jobs.push(['kem_encaps', [ek, Buffer.alloc(32)], [1088, 32]])
    jobs.push(['kem_decaps', [dk, call(...jobs[1])[0]], [32]])
    return jobs.map(job => { const from = performance.now(); for (let i = 0; i < rounds; i++) call(...job); return Math.round((performance.now() - from) / rounds * 1e6) }).join(' ')
  }
}
const lines = readFileSync(0, 'utf8').trim().split('\n').map(line => line.split(' '))
process.stdout.write(lines.map(([name, ...args]) => name === 'time' ? answers.time(...args) : answers[name](...args.map(bytes))).join('\n') + '\n')
