// The parts that a page only loads once it needs them: what fetches them, what waits meanwhile and for how long, and what happens if they are
// slow, missing, damaged, from another build or refused.
import './env.mjs'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import * as ours from '../index.js'
import { withPages, withPeer } from './pages.mjs'
import { PeerRecord, RecordEnvelope } from '@libp2p/peer-record'
import * as js from './reference.js'

const file = name => `libp2p-${name}.wasm`
const read = name => readFile(new URL('../' + file(name), import.meta.url))
const wasm = body => route => route.fulfill({ contentType: 'application/wasm', body })
async function faultsOf (name) {
  const part = await read(name)
  const other = Buffer.from(part)
  const at = other.indexOf('$', other.indexOf('memory') + 1)
  other[at + 1] = other[at + 1] === 48 ? 49 : 48
  return {
    missing: route => route.fulfill({ status: 404 }), unreachable: route => route.abort(), cut: wasm(part.subarray(0, part.length >> 1)), empty: wasm(Buffer.alloc(0)),
    'another build': wasm(other), 'another part': wasm(await read('kad-dht')), stuck: () => {}, refused: undefined
  }
}

const listen = (services = {}, init = {}) => js.createLibp2p({
  addresses: { listen: ['/ip4/127.0.0.1/tcp/0/ws'] }, transports: [js.webSockets()], connectionEncrypters: [js.noise()], streamMuxers: [js.yamux()], services: { ping: js.ping(), ...services },
  connectionManager: { inboundConnectionThreshold: Infinity, maxIncomingPendingConnections: 1000 }, ...init
})
const at = node => String(node.getMultiaddrs()[0])

/** Starts a node that stays: `meet` dials and pings, and says how that went. */
async function visit (kind = 'small') {
  const a = await import('/index.js')
  let components
  const extra = {
    small: {}, sessions: { transports: [a.webTransport(), a.webRTCDirect()] }, pubsub: { services: { pubsub: a.gossipsub() } },
    relay: { transports: [a.circuitRelayTransport()] }, webRTC: { transports: [a.webRTC({ rtcConfiguration: { iceServers: [] } }), a.circuitRelayTransport()] },
    dht: { services: { dht: a.kadDHT() } }, autoNAT: { services: { autoNAT: a.autoNAT() } }, own: kind === 'own' && { privateKey: await a.generateKeyPair('RSA') },
    hybrid: { connectionEncrypters: [a.noiseHFS(), a.noise()] }, 'only hybrid': { connectionEncrypters: [a.noiseHFS()] }
  }[kind]
  // A node that is stopping only logs what goes wrong.
  globalThis.stopping = []
  const log = name => Object.assign(() => {}, { enabled: false, trace () {}, error: text => { if (/stopping/.test(text)) stopping.push(text) }, newScope: log })
  globalThis.node = await a.createLibp2p({
    logger: { forComponent: log },
    connectionGater: { denyDialMultiaddr: () => false }, connectionManager: { reconnectRetries: 0 }, connectionEncrypters: extra.connectionEncrypters ?? [a.noise()], streamMuxers: [a.yamux()],
    transports: [a.webSockets(), ...extra.transports ?? []], ...extra.privateKey && { privateKey: extra.privateKey }, services: { identify: a.identify(), ping: a.ping(), inside: c => { components = c; return {} }, ...extra.services }
  })
  globalThis.engine = components.engine
  globalThis.meet = async (addr, ms = 9000) => {
    const from = performance.now()
    const signal = AbortSignal.timeout(ms)
    const after = () => Math.round(performance.now() - from)
    try {
      const conn = await node.dial(a.multiaddr(addr), { signal })
      await node.services.ping.ping(conn.remotePeer, { signal })
      return { type: conn.remotePeer.type, after: after() }
    } catch (err) { return { failed: err.name, after: after(), open: node.getConnections().filter(c => addr.endsWith(c.remotePeer)).length } }
  }
  return node.status
}
const kinds = { RSA: await ours.generateKeyPair('RSA'), ECDSA: await ours.generateKeyPair('ECDSA') }
const identity = type => ['--identity', Buffer.from(ours.privateKeyToProtobuf(kinds[type])).toString('hex')]
const transports = { chrome: ['ws', 'webtransport', 'webrtc-direct'], firefox: ['ws', 'webtransport'], webkit: ['ws', 'webrtc-direct'] }

// The same from within the page: with a route of Playwright's, Firefox has no WebTransport.
function faulty ([file, answer]) {
  const { fetch } = globalThis
  globalThis.answer = answer
  globalThis.fetch = async (url, ...rest) => {
    if (!String(url).endsWith(file)) return fetch(url, ...rest)
    if (globalThis.answer === 'slow') await new Promise(resolve => setTimeout(resolve, 700))
    if (globalThis.answer === 'stuck') await new Promise((resolve, reject) => rest[0].signal.addEventListener('abort', () => reject(rest[0].signal.reason)))
    return globalThis.answer === 'missing' ? new Response('', { status: 404 }) : fetch(url, ...rest)
  }
}

await withPages(async (browser, open) => {
  const fresh = async ({ kind, part, answer }) => {
    const page = await open()
    const [asked, state] = [[], { answer, errors: 0 }]
    page.on('pageerror', () => state.errors++)
    if (typeof answer === 'string') await page.addInitScript(faulty, [file(part), answer])
    else if (answer && part) await page.route('**/' + file(part), route => state.answer(route))
    await page.addInitScript(() => { const { timeout } = AbortSignal; AbortSignal.timeout = ms => timeout.call(AbortSignal, ms === 60000 ? 4000 : ms) })
    await page.goto(page.url())
    // A policy that allows all but this file. WebKit takes `ws:` for http as well, and Chrome keeps a page that Playwright has made up from its own computer.
    if (part && !answer) {
      await page.evaluate(([names, peers]) => {
        const files = names.map(name => new URL(name, location))
        document.head.append(Object.assign(document.createElement('meta'), { httpEquiv: 'content-security-policy', content: `connect-src ${files.join(' ')} ${peers.join(' ')}` }))
      }, [['libp2p.wasm', ...['ed25519', 'keys', 'tools', 'transports', 'gossipsub', 'kad-dht', 'autonat', 'mlkem'].filter(name => name !== part).map(file)], [good, rsa].map(node => at(node).replace(/.*tcp\/(\d+).*/, 'ws://127.0.0.1:$1'))])
    }
    page.on('request', r => { if (r.url().endsWith('.wasm')) asked.push(r.url().split('/').pop()) })
    if (kind) assert.equal(await page.evaluate(visit, kind), 'started')
    const meet = (addr, ms) => page.evaluate(([addr, ms]) => meet(addr, ms), [addr, ms])
    const well = async () => assert.deepEqual([await page.evaluate(() => node.status), state.errors], ['started', 0])
    return { page, asked, state, meet, well }
  }
  const good = await listen({ identify: js.identify() })
  const rsa = await listen({}, { privateKey: await js.generateKeyPair('RSA', 2048) })
  const home = at(good)

  // Peers with such keys, over every transport. The file comes with the first of them, once.
  for (const type of Object.keys(kinds)) {
    for (const transport of transports[browser]) {
      await withPeer(['--transport', transport, '--do', 'echo', ...identity(type)], async addr => {
        const { page, asked, meet, well } = await fresh({ kind: transport === 'ws' ? 'small' : 'sessions', part: 'keys', answer: 'slow' })
        assert.ok(!asked.includes(file('keys')))
        assert.ok((await meet(home)).type)
        assert.ok(!asked.includes(file('keys')))
        const [first, meanwhile] = await Promise.all([meet(addr), meet(home)])
        const again = await page.evaluate(async addr => { await Promise.all(node.getConnections().map(c => c.close())); return meet(addr) }, addr)
        console.log(browser, transport, type, JSON.stringify([first, meanwhile, again]))
        assert.deepEqual([first.type ?? first.failed, again.type ?? again.failed], [type, type].map(t => t === 'ECDSA' ? 'RSA' : t))
        // It waited for the file, and nobody else did.
        assert.ok(first.after >= 690 && meanwhile.type && meanwhile.after < 600 && again.after < 690)
        assert.equal(asked.filter(name => name === file('keys')).length, 1)
        await well()
        await page.close()
      })
    }
  }

  // Without the file such a connection fails and nothing else does. Once it is there, the next try works.
  await Promise.all(Object.entries(await faultsOf('keys')).map(async ([name, answer]) => {
    const { page, asked, state, meet, well } = await fresh({ kind: 'small', part: 'keys', answer })
    const all = await Promise.all([meet(at(rsa)), ...Array.from({ length: 5 }, () => meet(at(rsa))), meet(home)])
    const honest = all.pop()
    assert.ok(honest.type, name + JSON.stringify(honest))
    for (const r of all) assert.ok(r.failed && !r.open && r.after < (name === 'stuck' ? 8000 : 3500), name + JSON.stringify(r))
    // However many ask, the file is only tried again after a while.
    assert.ok(asked.filter(n => n === file('keys')).length <= 2, name)
    await well()
    if (answer && name !== 'another build') {
      state.answer = route => route.continue()
      await new Promise(resolve => setTimeout(resolve, 5500))
      const later = await meet(at(rsa))
      assert.equal(later.type, 'RSA', name + JSON.stringify(later))
    }
    await page.close()
  }))
  console.log(browser, 'without the keys: connections to such peers end, and later ones find the file')

  // The same for a session's handshake, whose messages the browser has taken already
  for (const transport of transports[browser].slice(1)) {
    await withPeer(['--transport', transport, '--do', 'echo', ...identity('RSA')], async addr => {
      for (const name of ['missing', 'stuck']) {
        const { page, meet, well } = await fresh({ kind: 'sessions', part: 'keys', answer: name })
        const r = await meet(addr)
        assert.ok(r.failed && !r.open && r.after < 9500, transport + name + JSON.stringify(r))
        assert.ok((await meet(home)).type)
        await well()
        await page.evaluate(() => { globalThis.answer = 'fine' })
        await new Promise(resolve => setTimeout(resolve, 5500))
        assert.equal((await meet(addr)).type, 'RSA', transport + name)
        await page.close()
      }
    })
  }

  // A peer that goes on sending while its key waits for the file
  {
    let sent = 0
    const flooder = await listen({}, {
      privateKey: await js.generateKeyPair('RSA', 2048),
      connectionEncrypters: [c => {
        const noise = js.noise()(c)
        return Object.assign(Object.create(noise), {
          async secureInbound (stream, options) {
            const secured = noise.secureInbound(stream, options)
            await new Promise(resolve => setTimeout(resolve, 300))
            const flood = setInterval(() => { for (let i = 0; i < 16 && stream.status === 'open' && stream.send(new Uint8Array(65536)); i++) sent += 65536 }, 5)
            return secured.finally(() => clearInterval(flood))
          }
        })
      }]
    })
    const { page, meet, well } = await fresh({ part: 'keys', answer: () => {} })
    await page.evaluate(() => {
      globalThis.memories = []
      WebAssembly.Instance = new Proxy(WebAssembly.Instance, { construct (type, args) { const it = new type(...args); if (it.exports.memory) memories.push(it.exports.memory); return it } })
    })
    await page.evaluate(visit)
    const size = () => page.evaluate(() => memories.reduce((n, m) => n + m.buffer.byteLength, 0))
    await meet(home)
    const before = await size()
    const r = await meet(at(flooder))
    const grown = await size() - before
    console.log(browser, 'a peer that goes on sending meanwhile: sent', sent, 'memory', grown, JSON.stringify(r))
    // Firefox takes that much longer to notice, and that much more in: see ed25519.mjs.
    assert.ok(r.failed && r.after < 20000 && sent > 2 ** 20 && sent < 2 ** 29 && grown <= 2 ** 20)
    assert.ok((await meet(home)).type)
    await well()
    await page.close()
    await flooder.stop()
  }

  // Noise by itself, which a page or another muxer calls, against js-libp2p's with such a key
  {
    const faults = { slow: async route => { await new Promise(resolve => setTimeout(resolve, 700)); await route.continue() }, ...await faultsOf('keys') }
    for (const [name, answer] of Object.entries(faults)) {
      const { page, asked, state } = await fresh({ part: 'keys', answer })
      const shake = (outbound, flood) => page.evaluate(async ([outbound, flood]) => {
        const [a, js, plugins] = await Promise.all(['/index.js', '/reference.js', '/plugins.js'].map(file => import(file)))
        const noise = async (api, type) => {
          const privateKey = await api.generateKeyPair(type)
          return api.noise()({ privateKey, peerId: api.peerIdFromPrivateKey(privateKey), logger: plugins.defaultLogger(), upgrader: { getStreamMuxers: () => new Map() } })
        }
        const [ours, theirs] = [await noise(a, 'Ed25519'), await noise(js, 'RSA')]
        const [one, two] = plugins.multiaddrConnectionPair({ outbound: { remoteAddr: a.multiaddr('/memory/x') }, inbound: { remoteAddr: a.multiaddr('/memory/y') } })
        const signal = AbortSignal.timeout(6000)
        const options = { signal, skipStreamMuxerNegotiation: true }
        const from = performance.now()
        const [mine, other] = outbound ? [ours.secureOutbound(one, options), theirs.secureInbound(two, options)] : [ours.secureInbound(two, options), theirs.secureOutbound(one, options)]
        other.catch(() => {})
        let sent = 0
        // By then the other side has said all of its handshake.
        if (flood) await new Promise(resolve => setTimeout(resolve, 500))
        const more = flood && setInterval(() => { const conn = outbound ? two : one; for (let i = 0; i < 8 && conn.status === 'open'; i++) { conn.send(new Uint8Array(65536)); sent += 65536 } }, 5)
        try {
          const { connection, remotePeer } = await mine
          const back = await other
          const heard = new Promise(resolve => connection.addEventListener('message', ({ data }) => resolve([...data.subarray()])))
          back.connection.send(Uint8Array.of(4, 2))
          return { type: remotePeer.type, heard: await heard, after: performance.now() - from }
        } catch (err) { return { failed: err.name, after: performance.now() - from, sent, status: (outbound ? one : two).status } } finally { clearInterval(more) }
      }, [outbound, flood])
      for (const outbound of [true, false]) {
        const r = await shake(outbound)
        if (name === 'slow') assert.deepEqual([r.type, r.heard, outbound ? r.after > 600 : r.after < 600], ['RSA', [4, 2], true])
        else assert.ok(r.failed && r.after < 7000 && r.status !== 'open', name + JSON.stringify(r))
      }
      // Two handshakes, one question: after a failure peers wait, as with a node.
      assert.ok(asked.filter(n => n === file('keys')).length <= 1, name)
      if (name === 'stuck') {
        await new Promise(resolve => setTimeout(resolve, 5500))
        const r = await shake(true, true)
        console.log(browser, 'Noise by itself, a peer that goes on sending meanwhile:', JSON.stringify(r))
        assert.ok(r.failed && r.sent >= 2 ** 22 && r.sent <= 2 ** 23)
      }
      if (name !== 'slow' && answer && name !== 'another build') {
        state.answer = route => route.continue()
        // For 'stuck', the question before may still be open as well.
        await new Promise(resolve => setTimeout(resolve, name === 'stuck' ? 9500 : 5500))
        assert.equal((await shake(true)).type, 'RSA', name)
      }
      await page.close()
    }
  }

  // A message whose author has such a key, passed on by a peer that hasn't
  {
    const pubsub = () => ({ identify: js.identify(), pubsub: js.gossipsub({ emitSelf: false, allowPublishToZeroTopicPeers: true }) })
    const hub = await listen(pubsub())
    const author = await listen(pubsub(), { privateKey: await js.generateKeyPair('RSA', 2048) })
    hub.services.pubsub.subscribe('news')
    await author.dial(hub.getMultiaddrs()[0])
    for (const [name, answer] of Object.entries({ slow: async route => { await new Promise(resolve => setTimeout(resolve, 1500)); await route.continue() }, missing: route => route.fulfill({ status: 404 }) })) {
      const { page, asked, state, meet, well } = await fresh({ kind: 'pubsub', part: 'keys', answer })
      const heard = () => page.evaluate(() => heard)
      await page.evaluate(() => {
        globalThis.heard = []
        const { pubsub } = node.services
        pubsub.addEventListener('message', ({ detail }) => heard.push(new TextDecoder().decode(detail.data)))
        pubsub.subscribe('news')
      })
      assert.ok((await meet(at(hub))).type)
      const until = async (done, ms = 8000) => { for (const end = Date.now() + ms; !await done() && Date.now() < end;) await new Promise(resolve => setTimeout(resolve, 50)) }
      const id = await page.evaluate(() => String(node.peerId))
      const known = () => hub.services.pubsub.getSubscribers('news').some(p => String(p) === id) && author.services.pubsub.getSubscribers('news').length
      await until(known)
      // The mesh takes a heartbeat.
      await new Promise(resolve => setTimeout(resolve, 1500))
      await hub.services.pubsub.publish('news', Buffer.from('first'))
      await until(async () => (await heard()).length)
      assert.deepEqual([await heard(), asked.includes(file('keys'))], [['first'], false])
      await author.services.pubsub.publish('news', Buffer.from('from RSA'))
      await new Promise(resolve => setTimeout(resolve, 100))
      await hub.services.pubsub.publish('news', Buffer.from('after'))
      if (name === 'slow') {
        await new Promise(resolve => setTimeout(resolve, 700))
        // All of that peer's messages keep their order.
        assert.deepEqual(await heard(), ['first'])
        await until(async () => (await heard()).length === 3)
        assert.deepEqual(await heard(), ['first', 'from RSA', 'after'])
        assert.equal(asked.filter(n => n === file('keys')).length, 1)
      } else {
        await until(() => page.evaluate(() => !node.getConnections().length))
        assert.deepEqual([await heard(), await page.evaluate(() => node.getConnections().length)], [['first'], 0])
        state.answer = route => route.continue()
        await new Promise(resolve => setTimeout(resolve, 5500))
        assert.ok((await meet(at(hub))).type)
        await until(known)
        await new Promise(resolve => setTimeout(resolve, 1500))
        await author.services.pubsub.publish('news', Buffer.from('again'))
        await until(async () => (await heard()).includes('again'))
        assert.ok((await heard()).includes('again'))
      }
      await well()
      await page.close()
    }
    console.log(browser, 'a message by an RSA key waits for the code, or its connection ends')
    await Promise.all([author.stop(), hub.stop()])
  }

  // What the page reads by itself: a record and a signature by such a key, and a private one that signs
  {
    const key = await js.generateKeyPair('RSA', 2048)
    const id = js.peerIdFromPrivateKey(key)
    const text = Uint8Array.of(4, 2)
    const sealed = (await RecordEnvelope.seal(new PeerRecord({ peerId: id, multiaddrs: [], seqNumber: 5n }), key)).marshal()
    const given = [sealed, js.publicKeyToProtobuf(key.publicKey), await key.sign(text), text, ours.privateKeyToProtobuf(key)].map(b => [...b])
    for (const use of ['record', 'verify', 'sign']) {
      const { page, asked, state, well } = await fresh({ kind: 'small', part: 'keys', answer: route => route.fulfill({ status: 404 }) })
      const run = () => page.evaluate(async ([use, given]) => {
        const a = await import('/index.js')
        const [record, pub, signature, text, secret] = given.map(b => Uint8Array.from(b))
        const key = a.publicKeyFromProtobuf(pub)
        const go = { record: () => node.peerStore.consumePeerRecord(record), verify: () => key.verify(text, signature), sign: async () => key.verify(text, await a.privateKeyFromProtobuf(secret).sign(text)) }
        return go[use]().catch(err => err.message)
      }, [use, given])
      assert.match(String(await run()), /Cannot load .*libp2p-keys/, use)
      state.answer = route => route.continue()
      assert.equal(await run(), true, use)
      assert.equal(asked.filter(n => n === file('keys')).length, 2, use)
      await well()
      await page.close()
    }
    console.log(browser, 'records and signatures by RSA keys wait for the code, or fail')
  }

  // What a node needs from the start: it says which file is wrong, and a small node starts all the same.
  // One that would rather have ML-KEM doesn't make do without it because of a file.
  for (const [part, kind] of [['transports', 'relay'], ['gossipsub', 'pubsub'], ['kad-dht', 'dht'], ['autonat', 'autoNAT'], ['keys', 'own'], ['mlkem', 'hybrid'], ['mlkem', 'only hybrid']]) {
    for (const [name, answer] of Object.entries(await faultsOf(part))) {
      if (part === 'kad-dht' && name === 'another part') continue
      const { page, state, meet, well } = await fresh({ part, answer })
      const failed = await page.evaluate(visit, kind).catch(err => err.message)
      assert.match(failed, name === 'another build' ? /from another build/ : new RegExp('Cannot load .*' + file(part)), name)
      if (answer && name !== 'another build') {
        state.answer = route => route.continue()
        assert.equal(await page.evaluate(visit, kind), 'started', part + name)
        if (kind === 'own') assert.equal((await meet(home)).type, 'Ed25519', name)
      } else assert.equal(await page.evaluate(visit), 'started')
      await well()
      await page.close()
    }
  }
  console.log(browser, 'a node that lacks a part says so')

  // Noise by itself and the key stretching, for a page that calls them
  for (const [name, answer] of Object.entries(await faultsOf('tools'))) {
    const { page, asked, state } = await fresh({ part: 'tools', answer })
    const stretch = () => page.evaluate(async () => {
      const { keyStretcher } = await import('/index.js')
      return keyStretcher('AES-128', 'SHA512', Uint8Array.of(1, 2)).then(({ k1 }) => k1.iv.length, err => err.message)
    })
    assert.match(String(await stretch()), /libp2p/, name)
    if (answer && name !== 'another build') {
      state.answer = route => route.continue()
      assert.deepEqual([await stretch(), await stretch()], [16, 16], name)
      assert.equal(asked.filter(n => n === file('tools')).length, 2)
    }
    await page.close()
  }

  // A small node, asked by its page or by an address for what it has no code for
  {
    const { page, asked, state, meet, well } = await fresh({ kind: 'small' })
    const relay = home + '/p2p-circuit/p2p/' + js.peerIdFromPrivateKey(await js.generateKeyPair('Ed25519'))
    const hash = '/certhash/uEiDDq4_xNyDorZBH3TlGazyJdOWSwvo4PUo5YHFMrvDE8g'
    await meet(home)
    for (const addr of [relay, relay.replace('/p2p-circuit', '/p2p-circuit/webrtc'), '/ip4/127.0.0.1/udp/9/webrtc-direct' + hash, '/ip4/127.0.0.1/udp/9/quic-v1/webtransport' + hash, '/ip4/127.0.0.1/udp/9/quic-v1', '/webrtc', '/dns4/localhost/tcp/9/ws/p2p-circuit']) {
      const failed = await meet(addr, 2000)
      assert.ok(failed.failed, addr)
      // Past the page's own checks
      await page.evaluate(addr => { engine.send(60, 9999, addr); return new Promise(resolve => setTimeout(resolve, 100)) }, addr)
      await well()
    }
    const codes = await page.evaluate(peer => [engine.send(12, 0, peer), engine.send(63, 0, peer), engine.send(31, 0)], home.split('/p2p/')[1])
    assert.ok(codes[0] < 0 && codes[2] < 0, codes.join())
    // The last connection with a peer goes, by us and by it.
    for (const close of [() => page.evaluate(() => Promise.all(node.getConnections().map(c => c.close()))), () => Promise.all(good.getConnections().map(c => c.close()))]) {
      assert.ok((await meet(home)).type)
      await close()
      await new Promise(resolve => setTimeout(resolve, 200))
      await well()
    }
    assert.ok((await meet(home)).type)
    await page.evaluate(() => node.stop())
    assert.deepEqual([await page.evaluate(() => [node.status, stopping]), state.errors], [['stopped', []], 0])
    assert.deepEqual(asked, ['libp2p.wasm'])
    await page.close()
  }
  console.log(browser, 'a small node refuses what it has no code for')
  await Promise.all([good.stop(), rsa.stop()])
})
