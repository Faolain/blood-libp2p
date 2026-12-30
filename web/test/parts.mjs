// A node without some service has no code for it. Nothing a peer does may lead there.
import './env.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile, spawnSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { promisify } from 'node:util'
import { createLibp2p as js } from 'libp2p'
import * as theirs from './reference.js'
import { multiaddrConnectionPair } from './plugins.js'
import { PeerRecord, RecordEnvelope } from '@libp2p/peer-record'
import * as ours from '../index.js'

const known = globalThis.fetch
const loaded = []
let held
globalThis.fetch = async (url, ...rest) => { loaded.push(String(url).split('/').pop()); await held; return known(url, ...rest) }

const start = services => ours.createLibp2p({
  transports: [ours.webSockets()], connectionEncrypters: [ours.noise()], streamMuxers: [ours.yamux()],
  connectionGater: { denyDialMultiaddr: () => false }, services: { identify: ours.identify(), ping: ours.ping(), ...services }
})
const protocols = ['/meshsub/1.1.0', '/meshsub/1.2.0', '/floodsub/1.0.0', '/ipfs/kad/1.0.0', '/ipfs/lan/kad/1.0.0',
  '/libp2p/circuit/relay/0.2.0/hop', '/libp2p/circuit/relay/0.2.0/stop', '/libp2p/autonat/1.0.0', '/libp2p/autonat/2/dial-request',
  '/libp2p/autonat/2/dial-back', '/libp2p/dcutr', '/http/1.1', '/rendezvous/1.0.0', '/libp2p/fetch/0.0.1', '/webrtc-signaling/0.0.1', '/perf/1.0.0']

test('a peer with every service, and one that asks for each, leave a small node alone', async () => {
  const peer = await js({
    addresses: { listen: ['/ip4/127.0.0.1/tcp/0/ws'] }, transports: [theirs.webSockets()],
    connectionEncrypters: [theirs.noise()], streamMuxers: [theirs.yamux()],
    services: { identify: theirs.identify(), ping: theirs.ping(), autoNAT: theirs.autoNAT(), fetch: theirs.fetch(),
      pubsub: theirs.gossipsub(), dht: theirs.kadDHT({ clientMode: false, protocol: '/ipfs/kad/1.0.0' }) }
  })
  const node = await start()
  try {
    peer.services.pubsub.subscribe('news')
    const opened = new Promise(resolve => peer.addEventListener('connection:open', evt => resolve(evt.detail), { once: true }))
    const conn = await node.dial(ours.multiaddr(peer.getMultiaddrs()[0].toString()))
    const back = await opened
    for (const name of protocols) {
      await assert.rejects(back.newStream(name, { signal: AbortSignal.timeout(3000) }), /UnsupportedProtocol|protocol/i, name)
      assert.ok(await node.services.ping.ping(conn.remotePeer) >= 0, name)
    }
    await new Promise(resolve => setTimeout(resolve, 2500))
    assert.ok(await node.services.ping.ping(conn.remotePeer) >= 0)
    assert.equal(node.status, 'started')
    assert.deepEqual(loaded, [])
  } finally {
    await node.stop()
    await peer.stop()
  }
})

test('a service brings its module once', async () => {
  const both = { pubsub: ours.gossipsub(), dht: ours.kadDHT(), autoNAT: ours.autoNAT() }
  for (const services of [{ pubsub: ours.gossipsub() }, both, both]) {
    const node = await start(services)
    if (services.dht) assert.equal(node.services.pubsub.getTopics().length, 0)
    await node.stop()
  }
  assert.deepEqual(loaded.sort(), ['autonat', 'ed25519', 'gossipsub', 'kad-dht', 'transports'].map(name => `libp2p-${name}.wasm`))
})

test('a peer can\'t have the page ask for a missing file all the time, and the page itself can', async () => {
  const { fetch } = globalThis
  let asked = 0
  globalThis.fetch = async (url, ...rest) => String(url).endsWith('keys.wasm') ? (asked++, new Response('', { status: 404 })) : fetch(url, ...rest)
  const rsa = await theirs.generateKeyPair('RSA', 2048)
  const record = (await RecordEnvelope.seal(new PeerRecord({ peerId: theirs.peerIdFromPrivateKey(rsa), multiaddrs: [], seqNumber: 5n }), rsa)).marshal()
  const peer = await js({
    addresses: { listen: ['/ip4/127.0.0.1/tcp/0/ws'] }, transports: [theirs.webSockets()], connectionEncrypters: [theirs.noise()], streamMuxers: [theirs.yamux()]
  })
  // With a muxer from elsewhere the page itself reads what Identify says.
  const node = await ours.createLibp2p({
    transports: [ours.webSockets()], connectionEncrypters: [ours.noise()], streamMuxers: [theirs.yamux()],
    connectionGater: { denyDialMultiaddr: () => false }, services: { push: ours.identifyPush() }
  })
  try {
    const opened = new Promise(resolve => peer.addEventListener('connection:open', evt => resolve(evt.detail), { once: true }))
    await node.dial(ours.multiaddr(peer.getMultiaddrs()[0].toString()))
    const back = await opened
    for (let i = 0; i < 5; i++) {
      const stream = await back.newStream('/ipfs/id/push/1.0.0')
      const said = Buffer.concat([Uint8Array.of(66, record.length & 127 | 128, record.length >> 7), record])
      stream.send(Buffer.concat([Uint8Array.of(said.length & 127 | 128, said.length >> 7), said]))
      await stream.close()
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    assert.equal(asked, 1)
    for (let i = 2; i < 4; i++) {
      await assert.rejects(node.peerStore.consumePeerRecord(record), /Cannot load .*libp2p-keys/)
      assert.equal(asked, i)
    }
    const other = theirs.noise()({ privateKey: rsa, peerId: theirs.peerIdFromPrivateKey(rsa), logger: theirs.defaultLogger(), upgrader: { getStreamMuxers: () => new Map() } })
    for (const crypto of [undefined, { ...ours.pureJsCrypto }]) {
      const mine = ours.noise({ crypto })({ privateKey: await ours.generateKeyPair('Ed25519'), logger: theirs.defaultLogger() })
      const [there, here] = multiaddrConnectionPair({ outbound: { remoteAddr: theirs.multiaddr('/memory/x') }, inbound: { remoteAddr: theirs.multiaddr('/memory/y') } })
      const options = { signal: AbortSignal.timeout(5000), skipStreamMuxerNegotiation: true }
      other.secureOutbound(there, options).catch(() => {})
      await assert.rejects(mine.secureInbound(here, options), /Cannot load .*libp2p-keys/)
      assert.equal(asked, 3)
    }
  } finally {
    globalThis.fetch = fetch
    await node.stop()
    await peer.stop()
  }
  // Then a peer can have it again, as in the next test.
  await new Promise(resolve => setTimeout(resolve, 5000))
})

test('what a peer has said before it ends its side is read, though its key had to wait', async () => {
  const make = async (api, type) => {
    const privateKey = await api.generateKeyPair(type)
    return api.noise()({ privateKey, peerId: api.peerIdFromPrivateKey(privateKey), logger: theirs.defaultLogger(), upgrader: { getStreamMuxers: () => new Map() } })
  }
  const [mine, other] = [await make(ours, 'Ed25519'), await make(theirs, 'RSA')]
  const [there, here] = multiaddrConnectionPair({ outbound: { remoteAddr: theirs.multiaddr('/memory/x') }, inbound: { remoteAddr: theirs.multiaddr('/memory/y') } })
  const options = { signal: AbortSignal.timeout(5000), skipStreamMuxerNegotiation: true }
  let release
  const secured = mine.secureInbound(here, options)
  await new Promise(resolve => setTimeout(resolve, 200))
  held = new Promise(resolve => { release = resolve })
  const { connection } = await other.secureOutbound(there, options)
  connection.send(Uint8Array.of(4, 2))
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.equal(loaded.at(-1), 'libp2p-keys.wasm')
  here.dispatchEvent(new Event('remoteCloseWrite'))
  release()
  const got = []
  const { connection: ends } = await secured
  for await (const data of ends) got.push(...data.subarray())
  assert.deepEqual(got, [4, 2])
})

// The program of the last build, with a slip in it. As LLVM's text, since building it again takes minutes.
const run = promisify(execFile)
const program = readFile('build/link/graph.ll', 'utf8')
const define = (text, name) => text.match(new RegExp(`^define [^@]*(@"blood\\$(?:[^"]*[._])?${name.replaceAll('.', '\\.')}(?:_[0-9a-f]+)?\\$[^"]*")\\((.*)\\{$`, 'm')) ?? assert.fail(name)
/** Changes the code of the function `caller`. */
function change (text, caller, how) {
  const at = define(text, caller).index
  const end = text.indexOf('\n}\n', at)
  const from = text.indexOf('\n', at) + 1
  const old = text.slice(from, end)
  const changed = how(old)
  assert.notEqual(changed, old, caller)
  return text.slice(0, from) + changed + text.slice(end)
}
/** A call of `callee` that could stand anywhere. */
function call (text, callee, result) {
  const [, symbol, rest] = define(text, callee)
  const [, type] = text.match(new RegExp(`call (.*)${symbol.replaceAll('$', '\\$')}\\(`)) ?? [, 'fastcc void ']
  let depth = 0
  const params = [['']]
  for (const c of rest) {
    if ('([{<'.includes(c)) depth++
    else if (')]}>'.includes(c) && --depth < 0) break
    if (c === ',' && !depth) params.push(['']); else params.at(-1)[0] += c
  }
  const types = params.map(([p]) => p.trim().match(/^(?:\{.*?\}|\[.*?\]|<.*?>|\S+)/)?.[0]).filter(Boolean)
  return `  ${type.trim().endsWith('void') ? '' : `%${result} = `}call ${type}${symbol}(${types.map(t => t + ' poison').join(', ')})\n`
}
const slips = {
  'another call before the check': (text, caller, callee) => change(text, caller, code => code.replace(/^.*\n/, label => label + call(text, callee, 'slip'))),
  // The compiler makes one of them.
  'the same call in both branches of an if': (text, caller, callee) => change(text, caller, code => {
    const [, first] = code.match(/^(\S+):/)
    const [one, two] = ['slip1', 'slip2'].map(name => `${name}:\n${call(text, callee, name + '.r')}  br label %after\n`)
    return code.replace(/^.*\n/, label => `${label}  %coin = load volatile i8, ptr @coin\n  %side = icmp eq i8 %coin, 0\n  br i1 %side, label %slip1, label %slip2\n${one}${two}after:\n`)
      .replaceAll(`%${first} ]`, '%after ]')
  }) + '\n@coin = global i8 0\n',
  'a call that has lost its check': (text, caller, callee, check) => change(text, caller, code => code.replace(new RegExp(`(%\\S+) = (?:tail )?call [^@]*@"[^"]*[._]${check}\\$[^\\n]*`, 'g'), '$1 = or i1 true, true')),
  'a call moved out of its check': (text, caller, callee) => {
    const [, symbol] = define(text, callee)
    return change(text, caller, code => code.replaceAll(symbol, '@elsewhere').replace(/^.*\n/, label => label + call(text, callee, 'slip'))) + '\ndeclare void @elsewhere()\n'
  }
}
async function guard (text, ...only) {
  const file = await mkdtemp(tmpdir() + '/guard-') + '/graph.ll'
  await writeFile(file, text)
  return run('node', ['web/link/guard.mjs', file, 'build/link/lists.json', ...only]).then(() => '', err => err.stderr).finally(() => rm(file))
}

test('the program as it is passes', async () => { assert.equal(await guard(await program), '') })

const ways = [
  ['ed25519', 'p2p.peer.PublicKey.verify', 'std.crypto.ed25519_verify_bytes', 'has_ed25519'],
  ['ed25519', 'p2p.peer.Keypair.sign', 'std.crypto.ed25519_sign_slice', 'has_ed25519'],
  ['keys', 'p2p.peer.PublicKey.verify', 'p2p.peer.rsa_verify', 'has_rare_keys'],
  ['keys', 'p2p.peer.Keypair.sign', 'p2p.peer.ecdsa_sign', 'has_rare_keys'],
  ['tools', 'p2p.web.noise', 'p2p.web.run_secure', 'has_tools'],
  ['mlkem', 'p2p.web.kem', 'p2p.web.run_kem', 'has_hybrid'],
  ['mlkem', 'p2p.noise.Handshake.wipe', 'p2p.noise.Handshake.wipe_kem', 'has_hybrid'],
  ['gossipsub', 'p2p.swarm.Node.poll', 'p2p.swarm.gossip_tick', 'is_gossiping'],
  ['gossipsub', 'p2p.swarm.handle', 'p2p.swarm.gossip_read', 'has_gossipsub'],
  ['kad-dht', 'p2p.web.service', 'p2p.web.dht_call', 'has_dht'],
  ['transports', 'p2p.swarm.try_address', 'p2p.swarm.dial_quic', 'has_transports'],
  ['transports', 'p2p.swarm.handle', 'p2p.swarm.stop_asked', 'has_transports'],
  ['transports', 'p2p.swarm.send', 'p2p.swarm.push', 'has_transports'],
  ['autonat', 'p2p.swarm.lose_stream', 'p2p.swarm.reach_stream_lost', 'has_autonat']
]
for (const [slip, make] of Object.entries(slips)) {
  test('the build stops at ' + slip, async () => {
    const text = await program
    for (let i = 0; i < ways.length; i += 4) {
      await Promise.all(ways.slice(i, i + 4).map(async ([part, caller, callee, check]) => {
        assert.match(await guard(make(text, caller, callee, check), part), new RegExp(`${caller} calls ${callee} of ${part} without asking has_`), `${caller} calls ${callee}`)
      }))
    }
  })
}

test('the build stops at a call from a function that had nothing to do with parts, and at a table that leads into one', async () => {
  const text = await program
  for (const [part, entry] of [['kad-dht', 'p2p.kad.Dht.tick'], ['transports', 'p2p.swarm.run_engines']]) {
    assert.match(await guard(slips['another call before the check'](text, 'p2p.swarm.tally', entry), part), new RegExp(`p2p\\.swarm\\.tally calls ${entry} of ${part}`))
    // Through a table anybody could call it.
    const [, symbol] = define(text, entry)
    assert.match(await guard(`${text}\n@"some table" = constant [1 x ptr] [ptr ${symbol}]\n`, part), new RegExp(`a global names ${entry} of`))
  }
  // Only what leads through ecdsa_sign may take that way to SHA-512.
  assert.match(await guard(slips['another call before the check'](text, 'p2p.swarm.tally', 'tls.hmac_into'), 'ed25519'), /tls\.hmac_into calls std\.crypto\.hmac_sha512_into of ed25519/)
})

test('the build stops at what no page can use, if something calls it without asking', async () => {
  const text = await readFile('build/link/small.ll', 'utf8')
  const { exports, runtime } = JSON.parse(await readFile('build/link/lists.json'))
  const dir = await mkdtemp(tmpdir() + '/unused-')
  for (const [caller, callee, check] of [['p2p.swarm.handle', 'p2p.swarm.hop_asked', 'has_relaying'], ['p2p.swarm.serve', 'p2p.proto.perf.Server.new', 'has_perf'], ['p2p.kad.finish', 'p2p.kad.searched', 'has_announcing']]) {
    await writeFile(dir + '/small.ll', slips['a call that has lost its check'](text, caller, callee, check))
    await run('opt', ['-passes=internalize,ipsccp,simplifycfg,globaldce', '-internalize-public-api-list=' + [...exports, ...runtime].join(), dir + '/small.ll', '-S', '-o', dir + '/graph.ll'])
    assert.match(await guard(await readFile(dir + '/graph.ll', 'utf8'), 'tools'), new RegExp(`${caller} calls ${callee} without asking ${check}\\(\\)`))
  }
  for (const file of ['small.ll', 'graph.ll']) await rm(`${dir}/${file}`)
})

test('parts that were cut by other rules are from another build', async () => {
  const dir = await mkdtemp(tmpdir() + '/split-')
  const link = new URL('../link/', import.meta.url)
  for (const file of ['graph.mjs', 'parts.mjs', 'split.mjs']) await writeFile(`${dir}/${file}`, await readFile(new URL(file, link)))
  const name = async (rules, lists) => {
    await writeFile(dir + '/lists.json', JSON.stringify(lists))
    const { status, stderr } = spawnSync('node', [rules, 'build/link/node.wasm', dir + '/lists.json', dir + '/out'], { encoding: 'utf8' })
    assert.equal(status, 0, stderr)
    return WebAssembly.Module.exports(await WebAssembly.compile(await readFile(dir + '/out.wasm'))).map(e => e.name).find(n => /^\$[0-9a-f]{16}$/.test(n))
  }
  const lists = JSON.parse(await readFile('build/link/lists.json'))
  const first = await name(dir + '/split.mjs', lists)
  assert.equal(await name(dir + '/split.mjs', lists), first)
  const { autonat, ...rest } = lists.parts
  assert.notEqual(await name(dir + '/split.mjs', { ...lists, parts: rest }), first)
  await writeFile(dir + '/split.mjs', '// changed\n' + await readFile(dir + '/split.mjs'))
  assert.notEqual(await name(dir + '/split.mjs', lists), first)
  // The compiler may make a table of its own, later than guard.mjs looks.
  await writeFile(dir + '/parts.mjs', (await readFile(dir + '/parts.mjs', 'utf8')).replace(/entries: \[/, 'entries: [/^/, '))
  await assert.rejects(name(dir + '/split.mjs', lists), /leads to .* of ed25519/)
})
