// The browser's Ed25519 and ours: the same verdicts, keys, handshakes and records, what a page loads when, and what it does when
// ours can't be loaded. TIMES=n only prints that many dial times.
import './env.mjs'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { convert, bring } from '../values.js'
import { vectors } from './ed25519-vectors.mjs'
import { withPages, withPeer } from './pages.mjs'
const times = +(process.env.TIMES ?? 1)
const own = 'libp2p-ed25519.wasm'

const without = () => { SubtleCrypto.prototype.generateKey = () => Promise.reject(new DOMException('', 'NotSupportedError')) }
const judge = async all => {
  const { generateKeyPairFromSeed, publicKeyFromRaw } = await import('/index.js')
  const seed = Uint8Array.from({ length: 32 }, (_, i) => i)
  const key = await generateKeyPairFromSeed('Ed25519', seed)
  const signature = await key.sign(seed)
  return {
    raw: [...key.raw], id: String(key.publicKey), signature: [...signature],
    short: await Promise.all([0, 63, 65].map(n => key.publicKey.verify(seed, new Uint8Array(n)))),
    promises: [key.sign(seed), key.publicKey.verify(seed, signature)].map(x => x instanceof Promise),
    verdicts: await Promise.all(all.map(v => publicKeyFromRaw(Uint8Array.from(v.key)).verify(Uint8Array.from(v.message), Uint8Array.from(v.signature)).catch(err => err.name)))
  }
}
// Private keys in every layout, and one whose halves don't belong together
const layouts = async () => {
  const { createLibp2p, generateKeyPair, privateKeyFromProtobuf, privateKeyToProtobuf, webSockets } = await import('/index.js')
  const key = await generateKeyPair('Ed25519')
  const other = await generateKeyPair('Ed25519')
  const data = Uint8Array.of(1, 2, 3)
  const [seed, pub] = [key.raw.slice(0, 32), key.raw.slice(32)]
  const results = []
  for (const proto of [privateKeyToProtobuf(key), Uint8Array.of(8, 1, 18, 96, ...seed, ...pub, ...pub), Uint8Array.of(8, 1, 18, 96, ...seed, ...pub, ...seed), Uint8Array.of(18, 64, ...key.raw, 8, 1),
    Uint8Array.of(8, 129, 0, 18, 64, ...key.raw), Uint8Array.of(8, 1, 18, 32, ...seed), Uint8Array.of(8, 1)]) {
    try {
      const k = privateKeyFromProtobuf(proto)
      results.push(await k.publicKey.verify(data, await k.sign(data)) && await key.publicKey.verify(data, await k.sign(data)) && !await other.publicKey.verify(data, await k.sign(data)))
    } catch (err) { results.push(err.name) }
  }
  const privateKey = privateKeyFromProtobuf(Uint8Array.of(8, 1, 18, 64, ...seed, ...other.raw.slice(32)))
  results.push(await createLibp2p({ privateKey, transports: [webSockets()] }).then(node => node.status, err => err.name))
  return results
}
const visit = async ([addr, mode]) => {
  const { subtle } = crypto
  const verify = subtle.verify
  if (mode === 'refuses') subtle.verify = async () => false
  if (mode === 'throws') subtle.verify = async () => { throw Error('broken') }
  if (mode === 'never') subtle.verify = () => new Promise(() => {})
  if (mode === 'slow') subtle.verify = async (...args) => { await new Promise(resolve => setTimeout(resolve, 400)); return verify.apply(subtle, args) }
  if (mode === 'no signing') subtle.sign = async () => { throw Error('broken') }
  const { createLibp2p, webSockets, noise, yamux, identify, ping, multiaddr } = await import('/index.js')
  const node = await createLibp2p({ connectionGater: { denyDialMultiaddr: () => false }, transports: [webSockets()], connectionEncrypters: [noise()], streamMuxers: [yamux()], services: { identify: identify(), ping: ping() } })
  const signal = () => AbortSignal.timeout(9000)
  const t = performance.now()
  try {
    const conn = await node.dial(multiaddr(addr), { signal: signal() })
    const dial = performance.now() - t
    await node.services.ping.ping(conn.remotePeer, { signal: signal() })
    const { agentVersion, signedPeerRecord } = await node.services.identify.identify(conn, { signal: signal() })
    return { dial, agent: agentVersion, record: signedPeerRecord != null }
  } catch (err) { return { failed: err.name, status: node.status, after: performance.now() - t, open: node.getConnections().length } } finally { await node.stop() }
}

/** Takes a peer that never stops sending, while the browser never says whether its signature is good. */
const flooded = async ([addr, good]) => {
  const { subtle } = crypto
  const verify = subtle.verify
  const memories = []
  WebAssembly.Instance = new Proxy(WebAssembly.Instance, { construct (type, args) { const it = new type(...args); if (it.exports.memory) memories.push(it.exports.memory); return it } })
  const { createLibp2p, webSockets, noise, yamux, ping, multiaddr } = await import('/index.js')
  const node = await createLibp2p({ connectionGater: { denyDialMultiaddr: () => false }, transports: [webSockets()], connectionEncrypters: [noise()], streamMuxers: [yamux()], services: { ping: ping() } })
  const size = () => memories.reduce((n, m) => n + m.buffer.byteLength, 0)
  const reach = async addr => { const conn = await node.dial(multiaddr(addr), { signal: AbortSignal.timeout(9000) }); return node.services.ping.ping(conn.remotePeer) }
  await reach(good)
  const before = size()
  subtle.verify = () => new Promise(() => {})
  const t = performance.now()
  const failed = await node.dial(multiaddr(addr), { signal: AbortSignal.timeout(9000) }).then(() => '', err => err.name)
  subtle.verify = verify
  const after = performance.now() - t
  await node.hangUp(multiaddr(good))
  // Under Playwright, and only there, Firefox takes seconds for the next WebSocket after a flood, without any libp2p too: see flood-page.
  let again
  for (let i = 0; i < 4 && again === undefined; i++) again = await reach(good).catch(() => {})
  return { failed, after, grown: size() - before, again: again >= 0, status: node.status }
}

/** What a node of a kind fetches, and the outcome. `then` adds addresses to it later on. */
const start = async ([kind, count = 1]) => {
  const a = await import('/index.js')
  const plain = { transports: [a.webSockets()], connectionEncrypters: [a.noise()], streamMuxers: [a.yamux()] }
  const kinds = {
    small: { services: { identify: a.identify(), ping: a.ping() } },
    secp256k1: { privateKey: await a.generateKeyPair('secp256k1') },
    fetch: { services: { identify: a.identify(), fetch: a.fetch() } },
    dht: { services: { identify: a.identify(), ping: a.ping(), dht: a.kadDHT() } },
    autoNAT: { services: { identify: a.identify(), autoNAT: a.autoNAT() } },
    gossipsub: { services: { identify: a.identify(), pubsub: a.gossipsub() } },
    announce: { addresses: { announce: ['/dns4/example.org/tcp/443/wss'] } },
    relay: { transports: [a.webSockets(), a.circuitRelayTransport()], services: { identify: a.identify() } },
    webRTC: { transports: [a.webSockets(), a.webRTC({ rtcConfiguration: { iceServers: [] } }), a.circuitRelayTransport()], services: { identify: a.identify() } },
    webTransport: { transports: [a.webTransport()] },
    'WebRTC Direct': { transports: [a.webRTCDirect()] },
    keys: {}
  }
  if (kind === 'keys') {
    const key = await a.generateKeyPair('Ed25519')
    return String(await key.publicKey.verify(Uint8Array.of(1), await key.sign(Uint8Array.of(1))))
  }
  const begun = performance.now()
  const all = await Promise.allSettled(Array.from({ length: count }, () => a.createLibp2p({ ...plain, ...kinds[kind] })))
  for (const { value } of all) await value?.stop()
  const { reason } = all[0]
  return reason ? { name: reason.name, message: reason.message, cause: String(reason.cause), after: performance.now() - begun } : 'started'
}
// The part is only asked for once the node has an address, and its peer hears of it either way.
const later = async addr => {
  const a = await import('/index.js')
  const node = await a.createLibp2p({ connectionGater: { denyDialMultiaddr: () => false }, transports: [a.webSockets()], connectionEncrypters: [a.noise()], streamMuxers: [a.yamux()], services: { identify: a.identify(), ping: a.ping(), push: a.identifyPush(), inside: c => { globalThis.manager = c.addressManager; return {} } } })
  const signal = AbortSignal.timeout(8000)
  const conn = await node.dial(a.multiaddr(addr), { signal })
  manager.addObservedAddr(a.multiaddr('/ip4/8.8.8.8/tcp/80/ws'))
  manager.confirmObservedAddr(a.multiaddr('/ip4/8.8.8.8/tcp/80/ws'))
  await new Promise(resolve => setTimeout(resolve, 1500))
  await node.services.ping.ping(conn.remotePeer, { signal })
  const { status } = node
  globalThis.node = node
  return [status, String(node.peerId), node.getMultiaddrs().map(String)]
}

const all = vectors()
await bring('ed25519')
const ours = all.map(v => convert(6, Uint8Array.of(...v.key, ...v.signature), Uint8Array.from(v.message)))
await withPages(async (browser, open) => {
  const fresh = async (prepare, setup) => {
    const page = await open()
    const asked = []
    if (prepare) {
      await prepare(page)
      await page.goto(page.url())
    }
    page.on('request', r => { if (r.url().endsWith('.wasm')) asked.push(r.url().split('/').pop()) })
    if (setup) await page.evaluate(setup)
    return { page, asked, run: async (...args) => { try { return await page.evaluate(...args) } finally { await page.close() } } }
  }
  if (times === 1) {
    const [a, b] = await Promise.all([undefined, without].map(async setup => (await fresh(undefined, setup)).run(judge, all)))
    assert.deepEqual(b.verdicts, ours)
    // Nobody can sign with that R but on purpose, and browsers disagree on it.
    assert.deepEqual(all.filter((_, i) => a.verdicts[i] !== ours[i]).map(v => v.name), ['neutral R'])
    assert.ok(ours.some(x => x) && a.verdicts.some(x => x))
    // In Safari signing isn't deterministic.
    assert.deepEqual({ ...a, verdicts: 0, signature: 0 }, { ...b, verdicts: 0, signature: 0 })
    assert.deepEqual([a.short, a.promises], [[false, false, false], [true, true]])
    console.log(browser, 'the same verdict on', all.length - 1, 'signatures')

    const [c, d] = await Promise.all([undefined, without].map(async setup => (await fresh(undefined, setup)).run(layouts)))
    console.log(browser, 'private keys', c.join(' '))
    assert.deepEqual(c, d)
    assert.deepEqual([c[0], c[1], c.at(-1)], [true, true, 'InvalidPrivateKeyError'])

    const sessions = ['ed25519', 'transports']
    for (const [kind, parts] of Object.entries({
      small: [], secp256k1: [], fetch: [], keys: [], dht: ['kad-dht'], autoNAT: ['autonat', 'transports'], gossipsub: ['ed25519', 'gossipsub'], announce: ['ed25519'], relay: sessions,
      ...browser !== 'webkit' && { webTransport: sessions }, webRTC: sessions, 'WebRTC Direct': sessions
    })) {
      for (const setup of [undefined, without]) {
        const { asked, run } = await fresh(undefined, setup)
        assert.equal(await run(start, [kind, kind === 'keys' ? 1 : 3]), kind === 'keys' ? 'true' : 'started', kind)
        const needs = ['libp2p.wasm', ...new Set([...parts, ...setup ? ['ed25519'] : []].map(name => `libp2p-${name}.wasm`))]
        assert.deepEqual(asked.sort(), needs.sort(), kind)
      }
    }
    console.log(browser, 'loads each file once, and only what a node needs')

    const part = await readFile(new URL('../' + own, import.meta.url))
    const swapped = await readFile(new URL('../libp2p-kad-dht.wasm', import.meta.url))
    const other = Buffer.from(part)
    const at = other.indexOf('$', other.indexOf('memory') + 1)
    other[at + 1] = other[at + 1] === 48 ? 49 : 48
    const wasm = body => route => route.fulfill({ contentType: 'application/wasm', body })
    const faults = {
      missing: [route => route.fulfill({ status: 404 }), /404/], unreachable: [route => route.abort(), /TypeError/], cut: [wasm(part.subarray(0, part.length / 2)), /CompileError/],
      empty: [wasm(Buffer.alloc(0)), /CompileError/], page: [route => route.fulfill({ body: '<!doctype html>' }), /CompileError/], 'another build': [wasm(other), /LinkError/], 'another part': [wasm(swapped), /something else/], stuck: [() => {}, /TimeoutError/]
    }
    for (const [name, [answer, cause]] of Object.entries(faults)) {
      let broken = true
      const { page } = await fresh(async page => {
        await page.route('**/' + own, route => broken ? answer(route) : route.continue())
        await page.addInitScript(() => { const { timeout } = AbortSignal; AbortSignal.timeout = ms => timeout.call(AbortSignal, ms === 60000 ? 1000 : ms) })
      })
      const failed = await page.evaluate(start, ['gossipsub'])
      assert.match(failed.message, /libp2p/, name)
      assert.match(failed.cause, cause, name)
      assert.ok(failed.after < 3000)
      // The rest goes on without, and a later try finds what is there by then.
      assert.equal(await page.evaluate(start, ['small']), 'started')
      assert.equal(await page.evaluate(start, ['keys']), 'true')
      broken = false
      if (name !== 'another build') assert.equal(await page.evaluate(start, ['gossipsub']), 'started', name)
      await page.close()
    }
    // WebKit takes `ws:` for http as well.
    const refused = await fresh(page => page.route(url => url.pathname === '/', route => route.fulfill({
      contentType: 'text/html', body: `<!doctype html><meta http-equiv="content-security-policy" content="connect-src ${page.url()}libp2p.wasm wss:"><title>test</title>`
    })))
    const failed = await refused.page.evaluate(start, ['gossipsub'])
    assert.match(failed.message, /Cannot load .*libp2p-ed25519/)
    assert.equal(await refused.run(start, ['small']), 'started')
    console.log(browser, 'without the part:', Object.keys(faults).join(', '), 'and a policy against it fail with an error')
  }
  for (const type of (process.env.PEERS ?? 'blood,go,js,rust').split(',')) {
    await withPeer(['--transport', 'ws', '--do', 'echo'], async addr => {
      const rows = {}
      const modes = times > 1 ? ['native', 'none'] : ['native', 'none', 'slow', 'refuses', 'throws', 'never', 'no signing']
      for (let i = 0; i < times; i++) {
        for (const mode of modes) {
          const { asked, run } = await fresh(undefined, mode === 'none' ? without : undefined)
          ;(rows[mode] ??= []).push({ ...await run(visit, [addr, mode]), asked: asked.sort().join() })
        }
      }
      for (const mode of ['native', 'slow', 'none']) {
        for (const r of rows[mode] ?? []) {
          assert.equal(r.failed, undefined, mode)
          assert.equal(r.asked, mode === 'none' ? own + ',libp2p.wasm' : 'libp2p.wasm')
        }
      }
      if (times === 1) assert.equal(rows.native[0].record, rows.none[0].record)
      for (const mode of modes.slice(3)) assert.ok(rows[mode].every(r => r.failed && r.status === 'started' && r.after < 8000 && !r.open), mode + JSON.stringify(rows[mode]))
      const med = mode => rows[mode].map(r => r.dial).sort((a, b) => a - b)[times >> 1].toFixed(1)
      console.log(browser, type, 'dial', 'browser', med('native'), 'ours', med('none'), rows.native[0].agent, 'record', rows.native[0].record, modes.slice(3).map(m => rows[m][0].failed).join(' '))
    }, type)
  }
  if (times === 1) {
    const js = await import('./reference.js')
    const listen = (encrypter = js.noise()) => js.createLibp2p({ addresses: { listen: ['/ip4/127.0.0.1/tcp/0/ws'] }, transports: [js.webSockets()], connectionEncrypters: [encrypter], streamMuxers: [js.yamux()], services: { ping: js.ping() } })
    let sent = 0
    const flooder = await listen(components => {
      const noise = js.noise()(components)
      return Object.assign(Object.create(noise), {
        async secureInbound (stream, options) {
          const secured = noise.secureInbound(stream, options)
          // By then its own message is out, and the page asks its browser.
          await new Promise(resolve => setTimeout(resolve, 300))
          const flood = setInterval(() => { for (let i = 0; i < 16 && stream.status === 'open' && stream.send(new Uint8Array(65536)); i++) sent += 65536 }, 5)
          return secured.finally(() => clearInterval(flood))
        }
      })
    })
    const honest = await listen()
    try {
      const seen = await (await fresh()).run(flooded, [String(flooder.getMultiaddrs()[0]), String(honest.getMultiaddrs()[0])])
      console.log(browser, 'a peer that goes on sending before its signature is judged: sent', sent, JSON.stringify(seen))
      assert.ok(seen.failed && seen.after < 20000 && seen.again && seen.status === 'started')
      // The page closes a socket with 20 MiB unread. Browsers take some more until that is through, and no page can stop that: Firefox mostly
      // 40 to 190 MiB on a fast line, and 344 on a busy machine. What the page itself keeps is `grown`.
      assert.ok(sent > 2 ** 20 && sent < 2 ** 29 && seen.grown <= 2 ** 20)
    } finally { await flooder.stop(); await honest.stop() }
    for (const lost of [false, true]) {
      const peer = await js.createLibp2p({ addresses: { listen: ['/ip4/127.0.0.1/tcp/0/ws'] }, transports: [js.webSockets()], connectionEncrypters: [js.noise()], streamMuxers: [js.yamux()], services: { identify: js.identify(), push: js.identifyPush(), ping: js.ping() } })
      const { page, asked } = await fresh(page => lost && page.route('**/' + own, route => route.fulfill({ status: 404 })))
      try {
        const [status, id, addrs] = await page.evaluate(later, String(peer.getMultiaddrs()[0]))
        await new Promise(resolve => setTimeout(resolve, 1500))
        const known = await peer.peerStore.get(js.peerIdFromString(id))
        console.log(browser, 'addresses later on,', lost ? 'without the part' : 'with it', status, addrs.length, known.addresses.map(a => String(a.multiaddr)), known.peerRecordEnvelope != null, asked.join())
        assert.equal(status, 'started')
        assert.ok(addrs.length && known.addresses.length)
        assert.equal(known.peerRecordEnvelope != null, !lost)
      } finally { await page.close(); await peer.stop() }
    }
  }
})
