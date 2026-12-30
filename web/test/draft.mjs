// Our Noise with ML-KEM-768 against the draft for js-libp2p, https://github.com/libp2p/js-libp2p/pull/3761 and what its author has built on it. Not in
// verify.sh, as it needs that source and one more package:
//   git clone --depth 1 -b feat/noise-hfs-pr2 https://github.com/paschal533/js-libp2p DIR/src
//   npm install --prefix DIR @noble/post-quantum@0.7.1
//   JS_DRAFT=DIR node web/test/draft.mjs
// It calls itself /noise-mlkem768-hfs/0.2.0, and the draft of the specification 0.1.0, as we do. Here it gets our name. The handshake is the same.
import './env.mjs'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { circuitRelayTransport } from '@libp2p/circuit-relay-v2'
import * as ours from '../index.js'
import { withPages, withPeer } from './pages.mjs'
import { multiaddrConnectionPair } from './plugins.js'
import * as js from './reference.js'

const dir = process.env.JS_DRAFT
const out = dir + '/draft.mjs'
const { outputFiles: [{ text }] } = await build({ entryPoints: [dir + '/src/packages/connection-encrypter-noise/src/index.ts'], bundle: true, format: 'esm', platform: 'node', write: false,
  nodePaths: [fileURLToPath(new URL('../node_modules', import.meta.url)), dir + '/node_modules'], alias: { '#dist': '.' }, banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" } })
const [, theirs] = text.match(/NOISE_HFS_PROTOCOL_ID = "([^"]+)"/)
console.log('The draft calls itself', theirs)
const { writeFile } = await import('node:fs/promises')
await writeFile(out, text.replaceAll(theirs, ours.NOISE_HFS_PROTOCOL_ID))
const draft = await import(pathToFileURL(out))

for (const brought of [false, true]) for (const back of [false, true]) {
  const make = async (factory, api, options) => {
    const privateKey = await api.generateKeyPair('Ed25519')
    return factory(options)({ privateKey, peerId: api.peerIdFromPrivateKey(privateKey), logger: js.defaultLogger(), upgrader: { getStreamMuxers: () => new Map([['/yamux/1.0.0', {}]]) } })
  }
  const pair = [await make(ours.noiseHFS, ours, brought ? { crypto: { ...ours.pureJsCrypto } } : {}), await make(draft.noiseHFS, js)]
  if (back) pair.reverse()
  for (let i = 0; i < 50; i++) {
    const [there, here] = multiaddrConnectionPair({ outbound: { remoteAddr: js.multiaddr('/memory/x') }, inbound: { remoteAddr: js.multiaddr('/memory/y') } })
    const signal = AbortSignal.timeout(5000)
    const [a, b] = await Promise.all([pair[0].secureOutbound(there, { signal }), pair[1].secureInbound(here, { signal })])
    assert.ok(a.streamMuxer && b.streamMuxer)
    const sent = Buffer.alloc(200000, String(i))
    const got = []
    b.connection.addEventListener('message', ({ data }) => { got.push(...data.subarray()) })
    a.connection.send(sent)
    for (let n = 0; n < 200 && got.length < sent.length; n++) await new Promise(resolve => setTimeout(resolve, 5))
    assert.deepEqual(Buffer.from(got), sent)
    for (const { connection } of [a, b]) connection.abort(Error('done'))
  }
  console.log(`50 handshakes, ours ${brought ? 'in the page' : 'in Blood'}, as the ${back ? 'listener' : 'dialer'}`)
}

const node = (listen, encrypters) => js.createLibp2p({
  addresses: { listen }, transports: [js.webSockets(), circuitRelayTransport()], connectionEncrypters: encrypters, streamMuxers: [js.yamux()], connectionGater: { denyDialMultiaddr: () => false },
  services: { identify: js.identify(), ping: js.ping() }, connectionManager: { inboundConnectionThreshold: 1000 }
})
const [only, first] = await Promise.all([[draft.noiseHFS()], [draft.noiseHFS(), draft.noise()]].map(e => node(['/ip4/127.0.0.1/tcp/0/ws'], e)))
await withPages(async (browser, page) => {
  await withPeer(['--transport', 'ws', '--do', 'relay', '--security', 'noise-any'], async relay => {
    for (const carrier of ['swarm', 'crypto', 'muxer']) for (const alone of [true, false]) {
      const p = await page()
      const start = await p.evaluate(async ([carrier, alone, relay, peers]) => {
        const [a, theirs] = [await import('/index.js'), await import('/reference.js')]
        const options = carrier === 'crypto' ? { crypto: { ...a.pureJsCrypto } } : {}
        globalThis.node = await a.createLibp2p({
          addresses: { listen: [relay + '/p2p-circuit'] }, transports: [a.webSockets(), a.circuitRelayTransport()], connectionGater: { denyDialMultiaddr: () => false },
          connectionEncrypters: [a.noiseHFS(options), ...alone ? [] : [a.noise(options)]], streamMuxers: [(carrier === 'muxer' ? theirs : a).yamux()], services: { identify: a.identify(), ping: a.ping() }
        })
        const dialed = []
        for (const peer of peers) {
          const conn = await node.dial(a.multiaddr(peer), { signal: AbortSignal.timeout(8000) })
          await node.services.ping.ping(conn.remotePeer)
          dialed.push(conn.encryption)
        }
        return { dialed, own: String(node.getMultiaddrs()[0]) }
      }, [carrier, alone, relay, [only, first].map(n => String(n.getMultiaddrs()[0]))])
      assert.deepEqual(start.dialed, [ours.NOISE_HFS_PROTOCOL_ID, ours.NOISE_HFS_PROTOCOL_ID])
      const caller = await node([], [draft.noiseHFS()])
      const conn = await caller.dial(js.multiaddr(start.own), { signal: AbortSignal.timeout(8000) })
      await caller.services.ping.ping(conn.remotePeer)
      assert.deepEqual([conn.encryption, conn.limits != null], [ours.NOISE_HFS_PROTOCOL_ID, true])
      await caller.stop()
      await p.close()
    }
  })
  console.log(browser, 'dials js-libp2p with the draft over WebSocket, and js-libp2p with the draft dials the page through a relay')
})
await Promise.all([only, first].map(n => n.stop()))
