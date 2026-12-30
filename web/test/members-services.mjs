// Runs every scenario of members-services.js on js-libp2p and on our module and compares member by member. BROWSERS as usual, ONLY=name,name for
// some scenarios, SHOW=Type.member for all of what both answered. Differences that reasons-services.mjs explains are printed, others fail.
import { withPages } from './pages.mjs'
import * as js from './reference.js'
import * as keys from '@libp2p/crypto/keys'
import { Message, MessageType } from '../node_modules/@libp2p/kad-dht/dist/src/message/dht.js'
import { lpStream } from '@libp2p/utils'
import { build } from 'esbuild'
import { readFile } from 'node:fs/promises'
import { scenarios } from './members-services.js'
import { isDeepStrictEqual } from 'node:util'
import { reasons } from './reasons-services.mjs'

export const packages = ['peer-id', 'crypto/keys', 'noise', 'yamux', 'websockets', 'webtransport', 'webrtc', 'circuit-relay-v2', 'bootstrap', 'identify', 'ping', 'fetch', 'gossipsub', 'kad-dht', 'autonat', 'dcutr', 'logger'].map(name => '@libp2p/' + name)
const wanted = ['peerId', 'privateKey', 'logger', 'upgrader', 'metrics', 'events', 'registrar', 'peerStore', 'addressManager', 'transportManager', 'connectionManager', 'connectionGater', 'randomWalk', 'datastore', 'nodeInfo', 'ping', 'keychain']
const protocol = '/x/kad/1.0.0'

const server = (services, options = {}) => js.createLibp2p({
  addresses: { listen: ['/ip4/127.0.0.1/tcp/0/ws'] }, transports: [js.webSockets()], connectionEncrypters: [js.noise()], streamMuxers: [js.yamux()], connectionManager: { inboundConnectionThreshold: 1000 },
  connectionGater: { denyDialMultiaddr: () => false }, services: { identify: js.identify(), ping: js.ping(), ...services }, ...options
})
// It doesn't graft by itself, neither at a heartbeat nor when it hears of a subscription, so the page does.
async function talker (globalSignaturePolicy, privateKey) {
  const node = await server({ pubsub: js.gossipsub({ globalSignaturePolicy, heartbeatInterval: 3600000, Dlo: 0, allowPublishToZeroTopicPeers: true }) }, { privateKey })
  const { pubsub } = node.services
  pubsub.subscribe('news')
  pubsub.subscribe('ask')
  pubsub.addEventListener('message', ({ detail }) => { if (detail.topic === 'ask') pubsub.publish('news', new TextEncoder().encode('from the server')).catch(() => {}) })
  return node
}
const table = () => server({ dht: js.kadDHT({ protocol, clientMode: false, peerInfoMapper: js.passthroughMapper, validators: { app: async () => {} }, selectors: { app: () => 0 } }) })

async function peers (key) {
  const nodes = await Promise.all([talker('StrictSign', key), talker('StrictNoSign'), table(), table(), server({})])
  const [signed, , near, far, broken] = nodes
  // Good enough for a table, but it answers nothing else.
  await broken.handle(protocol, async stream => {
    const lp = lpStream(stream)
    const ping = Message.decode(await lp.read())
    if (ping.type !== MessageType.PING) return stream.abort(Error('broken'))
    await lp.write(Message.encode(ping))
  }, { maxInboundStreams: 10 })
  await near.dial(far.getMultiaddrs())
  for (let i = 0; i < 100 && !near.services.dht.routingTable.size; i++) await new Promise(resolve => setTimeout(resolve, 50))
  return { nodes, args: Object.fromEntries(['addr', 'unsigned', 'near', 'far', 'broken'].map((name, i) => [name, String(nodes[i].getMultiaddrs()[0])])), signed }
}

// js-libp2p's packages as one flat module like ours. Two of them export a `multicodec`.
async function flat () {
  const contents = [...packages, 'libp2p', '@multiformats/multiaddr'].map(name => `export * from '${name}'`).join('\n') +
    "\nexport { multicodec } from '@libp2p/gossipsub'\nexport { logger } from '@libp2p/logger'\nexport { multicodec as 'dcutr multicodec' } from '@libp2p/dcutr'"
  const { outputFiles: [file] } = await build({ stdin: { contents, resolveDir: 'web' }, bundle: true, format: 'esm', platform: 'browser', write: false, minify: true })
  return file.text
}

const only = process.env.ONLY?.split(',')
const bad = []
const code = await flat()
const script = await readFile(new URL('members-services.js', import.meta.url), 'utf8')
const names = []
for (const pkg of packages) for (const name of Object.keys(await import(pkg))) names.push([pkg, name])
await withPages(async (browser, open) => {
  const key = await keys.generateKeyPairFromSeed('Ed25519', new Uint8Array(32).fill(99))
  const made = Object.fromEntries(await Promise.all(['Ed25519', 'secp256k1', 'RSA', 'ECDSA'].map(async type => [type, [...keys.privateKeyToProtobuf(await keys.generateKeyPair(type))]])))
  for (const scenario of only ?? Object.keys(scenarios)) {
    const pair = []
    for (const module of [code, null]) {
      const { nodes, args } = await peers(key)
      const page = await open()
      const input = { ...args, ...scenario === 'queries' && { addr: args.near }, names, wanted, keys: made }
      try {
        pair.push(await page.evaluate(async ([code, script, scenario, input]) => {
          const load = code => import(URL.createObjectURL(new Blob([code], { type: 'text/javascript' })))
          const api = await (code ? load(code) : import('/index.js'))
          const { scenarios } = await load(script)
          const late = new Promise((_, reject) => setTimeout(() => reject(Error('took too long')), 40000))
          return Promise.race([scenarios[scenario](api, input), late]).catch(err => ({ failed: String(err.stack ?? err).slice(0, 500) }))
        }, [module, script, scenario, input]))
      } finally {
        await page.close()
        await Promise.all(nodes.map(n => n.stop()))
      }
      pair[pair.length - 1] = JSON.parse(Object.values(args).reduce((s, addr) => s.replaceAll(addr.split('/p2p/')[0], 'ADDRESS').replaceAll(addr.split('/p2p/')[1], 'PEER'), JSON.stringify(pair.at(-1))))
    }
    const [theirs, ours] = pair
    for (const member of new Set([...Object.keys(theirs), ...Object.keys(ours)])) {
      const [a, b] = [theirs[member], ours[member]]
      const same = isDeepStrictEqual(a, b) && member !== 'failed'
      const why = reasons[member] ?? (scenario === 'exports' && b === 'undefined' ? 'not exported' : undefined)
      if (!same && !why) bad.push(member)
      console.log(browser, member, same ? 'same' : b === 'undefined' || b === undefined ? 'MISSING' : 'DIFFERS', same ? '' : why ?? 'unexplained')
      if ((!same && !why) || process.env.SHOW === member) console.log('  js   ' + JSON.stringify(a)?.slice(0, 900) + '\n  ours ' + JSON.stringify(b)?.slice(0, 900))
    }
  }
})
if (bad.length) throw Error('Unexplained: ' + bad.join(' '))
