// What a page downloads: each file, and typical configurations next to js-libp2p's. raw, gzip and brotli bytes.
import { readFile, readdir } from 'node:fs/promises'
import { gzipSync, brotliCompressSync } from 'node:zlib'
import { bundle } from './pages.mjs'

const size = files => [x => x, gzipSync, brotliCompressSync].map(fn => files.reduce((n, file) => n + fn(file).length, 0))
const print = (name, files) => console.log(name.padEnd(28), ...size(files).map(n => String(n).padStart(9)))
const web = await readdir('web')
const read = names => Promise.all(names.map(name => readFile('web/' + name)))

const wasm = web.filter(name => name.endsWith('.wasm'))
for (const name of wasm) print(name, await read([name]))
print('all files as served', await read([...web.filter(name => name.endsWith('.js')), ...wasm]))

// Both bundled and minified from the same names, so each leaves out what the page does not import.
const reference = new Map([...(await readFile('web/test/reference.js', 'utf8')).matchAll(/export \{ (.*) \} from '(.*)'/g)]
  .flatMap(([, names, from]) => names.split(', ').map(name => [name, from])))
const small = ['createLibp2p', 'webSockets', 'noise', 'yamux', 'identify', 'ping']
const configurations = {
  'WS, identify, ping': small,
  '+ Noise with ML-KEM': [...small, 'noiseHFS'],
  '+ gossipsub': [...small, 'gossipsub'],
  '+ gossipsub, DHT': [...small, 'gossipsub', 'kadDHT'],
  '+ WebRTC, relay': [...small, 'webRTC', 'circuitRelayTransport'],
  // The first row leaves AutoNAT's file out, as earlier measurements did.
  everything: ['gossipsub', 'kadDHT', 'webRTC'],
  'everything, with AutoNAT': ['gossipsub', 'kadDHT', 'webRTC', 'autoNAT']
}
// As in engine.js. The parts `keys` and `tools` aren't in here: a page loads them when it meets an RSA or ECDSA key, or for Noise by itself.
const parts = { noiseHFS: ['mlkem'], gossipsub: ['ed25519', 'gossipsub'], kadDHT: ['kad-dht'], autoNAT: ['autonat', 'transports'], webRTC: ['ed25519', 'transports'], circuitRelayTransport: ['ed25519', 'transports'] }
for (const [title, names] of Object.entries(configurations)) {
  const files = await read(['libp2p.wasm', ...[...new Set(names.flatMap(name => parts[name] ?? []))].map(name => `libp2p-${name}.wasm`)])
  const all = title.startsWith('everything')
  print(title, [await bundle('', `export ${all ? '*' : `{ ${names} }`} from './index.js'`), ...files])
  // js-libp2p has it in a draft only.
  if (!names.includes('noiseHFS')) print('  js-libp2p', [all ? await bundle('web/test/reference.js') : await bundle('', names.map(name => `export { ${name} } from '${reference.get(name)}'`).join('\n'))])
}
