// A peer that sends each kind of input that needs a part of the wasm which this page has not loaded: keys and signatures of every
// type in Noise and Identify, records, addresses, and streams for each protocol. The node lives on, and nothing of it is believed.
import './env.mjs'
import assert from 'node:assert/strict'
import * as ours from '../index.js'
import { circuitRelayServer } from '@libp2p/circuit-relay-v2'
import { PeerRecord, RecordEnvelope } from '@libp2p/peer-record'
import { multiaddr } from '@multiformats/multiaddr'
import { lpStream } from '@libp2p/utils'
import { vectors } from './ed25519-vectors.mjs'
import { withPages } from './pages.mjs'
import * as js from './reference.js'

const make = (services = {}, key) => js.createLibp2p({
  addresses: { listen: ['/ip4/127.0.0.1/tcp/0/ws'] }, transports: [js.webSockets()], streamMuxers: [js.yamux()], services,
  // js-libp2p takes five connections a second from one address unless told otherwise.
  connectionManager: { inboundConnectionThreshold: 1000 },
  connectionEncrypters: [c => js.noise()(key ? { logger: c.logger, privateKey: key, get upgrader () { return c.upgrader } } : c)]
})
const field = (n, data) => [n << 3 | 2, ...data.length < 128 ? [data.length] : [data.length & 127 | 128, data.length >> 7], ...data]
const types = { Ed25519: [], secp256k1: [], RSA: [2048], ECDSA: ['P-256'] }
// js-libp2p writes ECDSA keys and signatures in forms of its own, which nobody else reads.
const create = type => (type === 'ECDSA' ? ours : js).generateKeyPair(type, ...types[type])
const keys = Object.fromEntries(await Promise.all(Object.keys(types).map(async type => [type, await create(type)])))
const odd = vectors()
const strange = ['small key 4/8, order 2', 'small key 0/8, neutral', 'second encoding of the key: neutral, y + p', 'key not on the curve', 'mixed key, cancelled 1/8, order 8']
  .map(name => [name, Uint8Array.from(odd.find(v => v.name === name).key)])

// What stands for a key of theirs in Noise and in records: [name, key, whether a node may believe it]
const lying = (type, raw, sign) => ({ type, publicKey: { type, raw }, sign })
const claims = []
for (const [type, key] of Object.entries(keys)) {
  const { raw } = key.publicKey
  claims.push([type, key, true])
  claims.push([type + ', signed by another', lying(type, raw, async data => (await create(type)).sign(data)), false])
  for (const n of [0, 1, 63, 64, 65, 256, 5000]) claims.push([`${type}, signature of ${n} bytes`, lying(type, raw, async () => new Uint8Array(n).fill(48)), false])
  for (const n of [0, 1, 32, 33, 64, 91, 4000]) claims.push([`${type}, key of ${n} bytes`, lying(type, new Uint8Array(n).fill(48), async () => new Uint8Array(64)), false])
}
for (const [name, raw] of strange) claims.push([name, lying('Ed25519', raw, async () => new Uint8Array(64).fill(1, 0, 1)), false])

async function record (key, domain, tamper, ip = '1.2.3.4', seqNumber = 5n) {
  const { publicKey: peerId } = key.publicKey.toMultihash ? key : keys.Ed25519
  const rec = new PeerRecord({ peerId, multiaddrs: [multiaddr(`/ip4/${ip}/tcp/443/wss`)], seqNumber })
  if (domain) rec.domain = domain
  const sealed = await RecordEnvelope.seal(rec, key)
  if (tamper) sealed.signature = sealed.signature.map((b, i) => i === 5 ? b ^ 1 : b)
  return sealed.marshal()
}
const relay = '/ip4/127.0.0.1/tcp/1/ws/p2p/' + js.peerIdFromPrivateKey(keys.secp256k1)
const addresses = [relay + '/p2p-circuit', relay + '/p2p-circuit/webrtc', '/ip4/127.0.0.1/udp/9/webrtc-direct/certhash/uEiDDq4_xNyDorZBH3TlGazyJdOWSwvo4PUo5YHFMrvDE8g',
  '/ip4/127.0.0.1/udp/9/quic-v1/webtransport/certhash/uEiDDq4_xNyDorZBH3TlGazyJdOWSwvo4PUo5YHFMrvDE8g', '/ip4/127.0.0.1/tcp/9/tls/ws', '/webrtc'].map(a => multiaddr(a).bytes)
const protocols = ['/meshsub/1.3.0', '/meshsub/1.1.0', '/floodsub/1.0.0', '/ipfs/kad/1.0.0', '/ipfs/lan/kad/1.0.0', '/libp2p/circuit/relay/0.2.0/hop', '/libp2p/circuit/relay/0.2.0/stop',
  '/libp2p/autonat/1.0.0', '/libp2p/autonat/2/dial-request', '/libp2p/autonat/2/dial-back', '/libp2p/dcutr', '/webrtc-signaling/0.0.1', '/libp2p/fetch/0.0.1', '/rendezvous/1.0.0', '/http/1.1', '/perf/1.0.0']
const says = (...rest) => Uint8Array.from([...field(5, Buffer.from('ipfs/0.1.0')), ...field(6, Buffer.from('hostile')), ...protocols.flatMap(p => field(3, Buffer.from(p))), ...rest.flat()])

async function visit ([kind]) {
  const { sign } = SubtleCrypto.prototype
  globalThis.signed = []
  SubtleCrypto.prototype.sign = function (name, key, data) { signed.push(new TextDecoder('latin1').decode(data)); return sign.call(this, name, key, data) }
  const a = await import('/index.js')
  const services = { identify: a.identify(), ping: a.ping(), push: a.identifyPush() }
  const relayed = kind !== 'small'
  globalThis.node = await a.createLibp2p({
    connectionGater: { denyDialMultiaddr: () => false }, connectionManager: { reconnectRetries: 0 }, connectionEncrypters: [a.noise()], streamMuxers: [a.yamux()],
    transports: [a.webSockets(), ...relayed ? [a.circuitRelayTransport(), a.webRTC({ rtcConfiguration: { iceServers: [] } })] : []],
    addresses: relayed ? { listen: ['/webrtc'], appendAnnounce: ['/ip4/1.2.3.4/tcp/443'] } : {}, services: { ...services, ...relayed && { dcutr: a.dcutr() } }
  })
  const signal = () => AbortSignal.timeout(8000)
  globalThis.ping = async addr => { const conn = await node.dial(a.multiaddr(addr), { signal: signal() }); return node.services.ping.ping(conn.remotePeer, { signal: signal() }) }
  globalThis.meet = async (addr, ask) => {
    const from = performance.now()
    try {
      const conn = await node.dial(a.multiaddr(addr), { signal: signal() })
      await node.peerStore.delete(conn.remotePeer)
      if (!ask) return { peer: String(conn.remotePeer), type: conn.remotePeer.type }
      const got = await node.services.identify.identify(conn, { signal: signal() }).then(r => ({ record: r.signedPeerRecord != null, addrs: r.listenAddrs.length }), err => ({ failed: err.name }))
      await new Promise(resolve => setTimeout(resolve, 50))
      const known = await node.peerStore.get(conn.remotePeer)
      return { ...got, certified: known.addresses.some(x => x.isCertified), envelope: known.peerRecordEnvelope != null }
    } catch (err) { return { failed: err.name, after: performance.now() - from } }
  }
}

await withPages(async (browser, open) => {
  // js-libp2p ends a stream of pings after ten seconds, in the middle of one if need be.
  const good = await make({ identify: js.identify(), ping: js.ping({ timeout: 600000 }) })
  const home = String(good.getMultiaddrs()[0])
  for (const kind of ['small', 'relayed']) {
    const page = await open()
    const asked = []
    let errors = 0
    page.on('request', r => { if (r.url().endsWith('.wasm')) asked.push(r.url().split('/').pop()) })
    page.on('pageerror', () => errors++)
    await page.evaluate(visit, [kind])
    const lives = async what => {
      assert.ok(await page.evaluate(addr => ping(addr), home) >= 0, what)
      assert.deepEqual([await page.evaluate(() => node.status), errors], ['started', 0], what)
    }
    await lives('at first')
    let believed = 0
    for (const [name, key, fine] of claims) {
      const peer = await make({}, key)
      try {
        const got = await page.evaluate(addr => meet(addr), String(peer.getMultiaddrs()[0]).replace(/\/p2p\/.*/, ''))
        if (fine) assert.ok(got.peer, name + JSON.stringify(got))
        else assert.ok(got.failed && got.after < 7000, name + JSON.stringify(got))
        believed += fine
      } finally { await peer.stop() }
      await lives(name)
    }
    console.log(browser, kind, 'keys in Noise:', claims.length, 'of which good', believed)

    // Identify, asked for and pushed. The peer goes by the key of the record, or by another.
    const records = [['none', undefined, false]]
    for (const [type, key] of Object.entries(keys)) {
      records.push([type, await record(key), true, key], [type + ' in another domain', await record(key, 'elsewhere'), false, key], [type + ' tampered with', await record(key, undefined, true), false, key])
      if (type !== 'secp256k1') records.push([type + ' of another peer', await record(key), false, keys.secp256k1])
    }
    for (const [name, key] of claims) if (!key.publicKey.toMultihash) records.push([name, await record(key).catch(() => undefined), false, keys.Ed25519])
    for (let n = 0, all = await record(keys.Ed25519); n < all.length; n += 9) records.push(['cut at ' + n, all.subarray(0, n), false, keys.Ed25519])
    for (const [name, sealed, fine, key] of records) {
      const message = says(...addresses.map(a => field(2, a)), ...sealed ? [field(8, sealed)] : [])
      const peer = await make({}, key)
      const failures = []
      await peer.handle('/ipfs/id/1.0.0', async stream => { await lpStream(stream).write(message).catch(() => {}); await stream.close().catch(() => {}) })
      try {
        const got = await page.evaluate(addr => meet(addr, true), String(peer.getMultiaddrs()[0]).replace(/\/p2p\/.*/, ''))
        assert.ok(got.failed || (got.record === fine && got.certified === fine && got.envelope === fine), name + JSON.stringify(got))
        if (fine) assert.ok(!got.failed, name + got.failed)
        const [conn] = peer.getConnections()
        const push = await conn.newStream('/ipfs/id/push/1.0.0', { signal: AbortSignal.timeout(3000) })
        await lpStream(push).write(message)
        await push.close().catch(() => {})
        // Each protocol, with something to read if the node should take it
        if (name === 'none') {
          for (const protocol of protocols) {
            const stream = await conn.newStream(protocol, { signal: AbortSignal.timeout(3000) }).catch(err => { failures.push(protocol); return err })
            for (const data of [Uint8Array.of(2, 8, 1), Uint8Array.of(0), new Uint8Array(200).fill(255)]) await stream.send?.(data)
            await lives(protocol)
          }
        }
      } finally { await peer.stop() }
      if (failures.length) console.log(browser, kind, 'refuses', failures.length, 'of', protocols.length, 'protocols')
      await lives(name)
    }
    console.log(browser, kind, 'records:', records.length, 'loaded', asked.join(' '))
    assert.deepEqual(asked.sort(), ['libp2p.wasm', 'libp2p-keys.wasm', ...kind === 'small' ? [] : ['libp2p-ed25519.wasm', 'libp2p-transports.wasm']].sort())

    // The signature of a good record under other contents, both judged at the same time
    {
      const key = keys.Ed25519
      const seal = ip => RecordEnvelope.seal(new PeerRecord({ peerId: js.peerIdFromPrivateKey(key), multiaddrs: [multiaddr(`/ip4/${ip}/tcp/443/wss`)], seqNumber: 5n }), key)
      const [fine, forged] = [await seal('1.2.3.4'), await seal('6.6.6.6')]
      forged.signature = fine.signature
      const messages = [fine, forged].map(sealed => says(field(8, sealed.marshal())))
      const peer = await make({}, key)
      let certified = []
      let round = 0
      const say = async (stream, m) => { stream.send(Uint8Array.of(m.length & 127 | 128, m.length >> 7, ...m)); await stream.close().catch(() => {}) }
      await peer.handle('/ipfs/id/1.0.0', async (stream, conn) => {
        const push = await conn.newStream('/ipfs/id/push/1.0.0', { signal: AbortSignal.timeout(3000) })
        // The question of the one that comes first is still open when the other asks.
        const turns = round & 1 ? [stream, push] : [push, stream]
        const order = round++ & 2 ? [1, 0] : [0, 1]
        await Promise.all(turns.map(async (stream, n) => {
          await new Promise(resolve => setTimeout(resolve, n * 30))
          await say(stream, messages[order[n]])
        }))
      })
      try {
        const addr = String(peer.getMultiaddrs()[0]).replace(/\/p2p\/.*/, '')
        await page.evaluate(() => {
          globalThis.certified = []
          node.addEventListener('peer:identify', ({ detail }) => certified.push(...detail.signedPeerRecord?.addresses.map(String) ?? []))
          const { verify } = crypto.subtle
          globalThis.verify = verify
          crypto.subtle.verify = async (...args) => { await new Promise(resolve => setTimeout(resolve, 100)); return verify.apply(crypto.subtle, args) }
        })
        for (let i = 0; i < 8; i++) {
          await page.evaluate(() => Promise.all(node.getConnections().map(conn => conn.close())))
          assert.ok((await page.evaluate(addr => meet(addr), addr)).peer)
          await new Promise(resolve => setTimeout(resolve, 500))
        }
        certified = await page.evaluate(() => { crypto.subtle.verify = globalThis.verify; return certified })
      } finally { await peer.stop() }
      console.log(browser, kind, 'two records with one signature:', [...new Set(certified)].join(' '))
      assert.ok(round >= 8 && certified.length && !certified.some(a => a.includes('6.6.6.6')))
      await lives('one signature twice')
    }

    // Peers that send record after record and leave before anybody has looked at the signature. Others can be dialled all the while.
    if (kind === 'small') {
      await page.evaluate(() => {
        const { verify } = crypto.subtle
        globalThis.verify = verify
        crypto.subtle.verify = async (...args) => {
          if (new TextDecoder('latin1').decode(args[3]).includes('peer-record')) await new Promise(resolve => setTimeout(resolve, 200))
          return verify.apply(crypto.subtle, args)
        }
      })
      let [sent, flooding] = [0, true]
      const flooders = await Promise.all(Array.from({ length: 5 }, async () => {
        const key = await create('Ed25519')
        const sealed = await record(key)
        const peer = await make({}, key)
        peer.addEventListener('connection:open', async ({ detail: conn }) => {
          for (let i = 0; flooding && conn.status === 'open'; i++) {
            // The signature stands at the end.
            const message = says(field(8, sealed.map((b, at) => at === sealed.length - 60 ? i : at === sealed.length - 61 ? i >> 8 : b)))
            try {
              const stream = await conn.newStream('/ipfs/id/push/1.0.0', { signal: AbortSignal.timeout(3000) })
              stream.send(Uint8Array.of(message.length & 127 | 128, message.length >> 7, ...message))
              await stream.close({ signal: AbortSignal.timeout(1000) })
              await new Promise(resolve => setTimeout(resolve, 1))
              stream.abort(Error('gone'))
              sent++
            } catch { await new Promise(resolve => setTimeout(resolve, 1)) }
          }
        })
        return peer
      }))
      try {
        for (const peer of flooders) assert.ok((await page.evaluate(addr => meet(addr), String(peer.getMultiaddrs()[0]).replace(/\/p2p\/.*/, ''))).peer)
        const results = await page.evaluate(async addr => {
          const { multiaddr } = await import('/index.js')
          const results = []
          for (const end = performance.now() + 7000; performance.now() < end; await new Promise(resolve => setTimeout(resolve, 50))) {
            for (const conn of node.getConnections()) if (addr.endsWith(conn.remotePeer)) await conn.close()
            results.push(await node.dial(multiaddr(addr), { signal: AbortSignal.timeout(3000) }).then(() => 'fine', err => err.message))
          }
          crypto.subtle.verify = globalThis.verify
          return results
        }, home)
        console.log(browser, 'dials while', flooders.length, 'peers pushed', sent, 'records:', results.length, 'of which bad', results.filter(r => r !== 'fine').length)
        assert.ok(sent > 1000 && results.length > 20)
        assert.deepEqual([...new Set(results)], ['fine'])
      } finally {
        flooding = false
        await Promise.all(flooders.map(peer => peer.stop()))
      }
      await lives('records without end')
    }

    // Many at once, whose proofs all wait
    if (kind === 'small') {
      const peer = await make({}, lying('Ed25519', keys.Ed25519.publicKey.raw, async () => new Uint8Array(64)))
      try {
        const addr = String(peer.getMultiaddrs()[0]).replace(/\/p2p\/.*/, '')
        const failed = await page.evaluate(async addr => (await Promise.all(Array.from({ length: 200 }, () => meet(addr)))).filter(r => r.failed).length, addr)
        assert.equal(failed, 200)
      } finally { await peer.stop() }
      await lives('200 at once')
    }
    // Nothing that a peer sends is ever signed with our key. Any text of its own would do for that peer.
    const signed = await page.evaluate(() => signed)
    console.log(browser, kind, 'signed', signed.length, 'texts')
    assert.ok(kind !== 'small' || signed.length)
    assert.ok(signed.every(text => text.startsWith('noise-libp2p-static-key:')))
    await page.evaluate(() => node.stop())
    await page.close()
  }

  // Two nodes in one page number their connections alike. Each hears the answers to its own questions, also when the other one stops.
  {
    const page = await open()
    let errors = 0
    page.on('pageerror', () => errors++)
    const liar = await make({}, lying('Ed25519', keys.Ed25519.publicKey.raw, async () => new Uint8Array(64)))
    try {
      const got = await page.evaluate(async ([fine, bad]) => {
        const a = await import('/index.js')
        const { subtle } = crypto
        const { verify } = subtle
        const held = []
        // Those of the handshakes. Identify asks as well.
        subtle.verify = async (...args) => {
          if (new TextDecoder('latin1').decode(args[3]).startsWith('noise')) await new Promise(resolve => held.push(resolve))
          return verify.apply(subtle, args)
        }
        const until = async done => { while (!done()) await new Promise(resolve => setTimeout(resolve, 5)) }
        const answer = () => { for (const go of held.splice(0)) go() }
        const make = () => a.createLibp2p({ connectionGater: { denyDialMultiaddr: () => false }, transports: [a.webSockets()], connectionEncrypters: [a.noise()], streamMuxers: [a.yamux()], services: { ping: a.ping() } })
        const dial = (node, addr) => node.dial(a.multiaddr(addr), { signal: AbortSignal.timeout(8000) }).then(conn => String(conn.remotePeer), () => 'failed')
        const [one, two] = [await make(), await make()]
        const turns = []
        for (const addrs of [[fine, bad], [bad, fine]]) {
          const both = Promise.all([dial(one, addrs[0]), dial(two, addrs[1])])
          await until(() => held.length === 2)
          answer()
          turns.push(await both)
          await Promise.all([one, two].flatMap(node => node.getConnections().map(conn => conn.close())))
        }
        const both = Promise.all([dial(one, fine), dial(two, fine)])
        await until(() => held.length === 2)
        const t = performance.now()
        await one.stop()
        const stopped = performance.now() - t
        answer()
        turns.push(await both)
        const status = [one.status, two.status]
        await one.start()
        const again = dial(one, fine)
        await until(() => held.length)
        answer()
        const result = { turns, stopped, status, again: await again, ping: await two.services.ping.ping(two.getConnections()[0].remotePeer) }
        await Promise.all([one.stop(), two.stop()])
        return result
      }, [home, String(liar.getMultiaddrs()[0]).replace(/\/p2p\/.*/, '')])
      const id = String(good.peerId)
      console.log(browser, 'two nodes', JSON.stringify(got))
      assert.deepEqual(got.turns, [[id, 'failed'], ['failed', id], ['failed', id]])
      assert.deepEqual([got.status, got.again, errors], [['stopped', 'started'], id, 0])
      assert.ok(got.stopped < 2000 && got.ping >= 0)
    } finally { await Promise.all([page.close(), liar.stop()]) }
  }

  // What the page reads by itself: Identify over a connection of the page's making and over one of the swarm's, Noise with an extension
  // of the application's, and records that the application brings. The part with our own Ed25519 isn't there at first.
  for (const kind of ['wrapped', 'given', 'brought']) {
    const page = await open()
    const asked = new Set()
    page.on('request', r => asked.add(r.url().split('/').pop()))
    const [me, him] = [keys.Ed25519, keys.secp256k1].map(key => String(js.peerIdFromPrivateKey(key)))
    let sealed
    const peer = await make({}, keys.Ed25519)
    const liar = await make({}, lying('Ed25519', keys.Ed25519.publicKey.raw, async () => new Uint8Array(64)))
    await peer.handle('/ipfs/id/1.0.0', async stream => { await lpStream(stream).write(Uint8Array.from([...field(1, js.publicKeyToProtobuf(keys.Ed25519.publicKey)), ...says(field(8, sealed))])); await stream.close() })
    try {
      await page.evaluate(async kind => {
        const a = await import('/index.js')
        const wrap = c => { const real = a.noise()(c); return { protocol: real.protocol, secureOutbound: (...args) => real.secureOutbound(...args) } }
        const noise = { wrapped: wrap, given: a.noise(), brought: a.noise({ extensions: { webtransportCerthashes: [Uint8Array.of(1)] } }) }[kind]
        const parts = ['peerId', 'privateKey', 'peerStore', 'registrar', 'addressManager', 'events', 'logger', 'nodeInfo']
        const identify = kind === 'given' ? c => a.identify({ runOnConnectionOpen: false })({ ...Object.fromEntries(parts.map(p => [p, c[p]])), nodeInfo: { ...c.nodeInfo } }) : a.identify({ runOnConnectionOpen: false })
        globalThis.node = await a.createLibp2p({
          connectionGater: { denyDialMultiaddr: () => false }, transports: [a.webSockets()], connectionEncrypters: [noise], streamMuxers: [a.yamux()], services: { identify }
        })
        const tell = p => p.then(x => typeof x === 'boolean' ? x : x.signedPeerRecord?.addresses.map(String) ?? String(x.remotePeer), err => err.name)
        const certified = async id => [...(await node.peerStore.get(a.peerIdFromString(id)).catch(() => ({ addresses: [] }))).addresses].filter(x => x.isCertified).map(x => String(x.multiaddr))
        const signal = AbortSignal.timeout(20000)
        globalThis.told = 0
        node.addEventListener('peer:identify', () => told++)
        globalThis.reach = addr => tell(node.dial(a.multiaddr(addr), { signal }))
        globalThis.identify = async id => [await tell(node.services.identify.identify(node.getConnections()[0], { signal })), await certified(id)]
        globalThis.consume = async (id, bytes, expected) => [await tell(node.peerStore.consumePeerRecord(Uint8Array.from(bytes), expected && { expectedPeer: a.peerIdFromString(expected) })), await certified(id)]
      }, kind)
      const plain = node => String(node.getMultiaddrs()[0]).replace(/\/p2p\/.*/, '')
      const [failed, fine] = [await page.evaluate(addr => reach(addr), plain(liar)), await page.evaluate(addr => reach(addr), plain(peer))]
      assert.equal(fine, me, kind)
      assert.equal(failed, 'EncryptionFailedError', kind)
      const made = await record(keys.Ed25519)
      const addrs = ['/ip4/1.2.3.4/tcp/443/wss']
      const seen = []
      // Forged ones come before a good one is known and after it, and an older one last.
      for (const bytes of [await record(keys.Ed25519, undefined, true), made, await record(keys.Ed25519, undefined, true), await record(keys.Ed25519, undefined, false, '6.6.6.6', 4n)]) {
        sealed = bytes
        seen.push(await page.evaluate(id => identify(id), me))
      }
      assert.deepEqual(seen, [['InvalidSignatureError', []], [addrs, addrs], ['InvalidSignatureError', addrs], [addrs, addrs]], kind)
      assert.equal(await page.evaluate(() => told), 2, kind)
      const theirs = [await record(keys.secp256k1), await record(keys.secp256k1, undefined, true)].map(b => [...b])
      assert.deepEqual(await page.evaluate(([id, bytes]) => consume(id, bytes), [him, theirs[1]]), ['InvalidSignatureError', []], kind)
      assert.deepEqual(await page.evaluate(([id, bytes, me]) => consume(id, bytes, me), [him, theirs[0], me]), [false, []], kind)
      assert.deepEqual(await page.evaluate(([id, bytes]) => consume(id, bytes), [him, theirs[0]]), [true, addrs], kind)
      // Known already, and no newer
      assert.deepEqual(await page.evaluate(([id, bytes]) => consume(id, bytes), [him, theirs[0]]), [false, addrs], kind)
      assert.deepEqual(['plain.js', 'plain-noise.js'].map(name => asked.has(name)), [true, kind === 'brought'], kind)
      const mine = [...await record(keys.Ed25519, undefined, true)]
      await page.reload()
      assert.deepEqual(await page.evaluate(async bytes => {
        const a = await import('/index.js')
        const node = await a.createLibp2p({ transports: [a.webSockets()], connectionEncrypters: [a.noise()], streamMuxers: [a.yamux()] })
        const result = await node.peerStore.consumePeerRecord(Uint8Array.from(bytes)).then(String, err => err.name)
        return [result, (await node.peerStore.all()).length]
      }, mine), ['InvalidSignatureError', 0], kind)
      console.log(browser, 'what the page reads,', kind + ':', failed, JSON.stringify(seen))
    } finally { await Promise.all([page.close(), peer.stop(), liar.stop()]) }
  }

  // Behind a relay a node takes three more protocols: from the relay itself, and from whoever comes through it.
  const relayNode = await make({ identify: js.identify(), relay: circuitRelayServer() })
  const guest = await js.createLibp2p({
    addresses: { listen: [relayNode.getMultiaddrs()[0] + '/p2p-circuit'] },
    transports: [js.webSockets(), js.circuitRelayTransport()], connectionEncrypters: [js.noise()], streamMuxers: [js.yamux()], services: { identify: js.identify() }
  })
  const page = await open()
  try {
    let errors = 0
    page.on('pageerror', () => errors++)
    await page.evaluate(visit, ['relayed'])
    const at = String(relayNode.getMultiaddrs()[0])
    const id = await page.evaluate(async addr => {
      const { multiaddr } = await import('/index.js')
      await node.listen([multiaddr(addr + '/p2p-circuit')])
      while (!node.getMultiaddrs().some(a => String(a).includes('/p2p-circuit'))) await new Promise(resolve => setTimeout(resolve, 20))
      return String(node.peerId)
    }, at)
    const caller = js.peerIdFromPrivateKey(keys.RSA).toMultihash().bytes
    const someone = [...field(1, caller), ...addresses.flatMap(a => field(2, a))]
    const observed = [...addresses, multiaddr('/ip4/1.2.3.5/tcp/9').bytes].flatMap(a => field(2, a))
    const messages = {
      '/libp2p/circuit/relay/0.2.0/stop': [[8, 0, ...field(2, someone)], [8, 0, ...field(2, field(1, strange[0][1]))], [8, 0], [8, 1, 32, 100]],
      '/libp2p/dcutr': [[8, 100, ...observed], [8, 172, 2, ...observed], [8, 100, ...field(2, [255, 255])], [8, 100]],
      '/webrtc-signaling/0.0.1': [[8, 0, ...field(2, Buffer.from('v=0\r\n'))], [8, 0, ...field(2, Buffer.from('nonsense'))], [8, 1, ...field(2, Buffer.from('v=0'))], [8, 2, ...field(2, Buffer.from('{"candidate":"x"}'))], [8, 9]]
    }
    for (const list of Object.values(messages)) list.push([], [255], Array(300).fill(255), Array(5000).fill(0))
    let [taken, answered] = [0, 0]
    // A caller hears from the node, and answers as badly.
    await guest.handle('/libp2p/dcutr', async stream => { const data = messages['/libp2p/dcutr'][answered++ % 8]; await lpStream(stream).write(Uint8Array.from(data)).catch(() => {}) }, { runOnLimitedConnection: true })
    for (const [protocol, list] of Object.entries(messages)) {
      const inside = !protocol.endsWith('stop')
      // DCUtR goes to whoever has dialled.
      const reach = async () => {
        if (!protocol.endsWith('dcutr')) return guest.dial(multiaddr(`${at}/p2p-circuit/p2p/${id}`), { signal: AbortSignal.timeout(5000) })
        await page.evaluate(async addr => { await node.dial((await import('/index.js')).multiaddr(addr), { signal: AbortSignal.timeout(5000) }) }, `${at}/p2p-circuit/p2p/${guest.peerId}`)
        // The page may be done a moment before the guest is.
        const until = Date.now() + 3000
        while (!guest.getConnections(js.peerIdFromString(id)).length && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 10))
        return guest.getConnections(js.peerIdFromString(id))[0]
      }
      if (inside) for (const conn of guest.getConnections(js.peerIdFromString(id))) conn.abort(Error('again'))
      const from = inside ? guest : relayNode
      for (const data of list) {
        for (const after of [undefined, [8, 172, 2]]) {
          let [conn] = from.getConnections(js.peerIdFromString(id))
          conn ??= await reach()
          const stream = await conn.newStream(protocol, { signal: AbortSignal.timeout(3000), runOnLimitedConnection: true }).catch(() => {})
          if (!stream) continue
          taken++
          const lp = lpStream(stream)
          try {
            await lp.write(Uint8Array.from(data))
            if (after) await lp.write(Uint8Array.from(after))
          } catch {}
          await new Promise(resolve => setTimeout(resolve, 20))
          stream.abort(Error('gone'))
          assert.ok(await page.evaluate(addr => ping(addr), home) >= 0, protocol)
          assert.deepEqual([await page.evaluate(() => node.status), errors], ['started', 0], protocol)
        }
      }
      console.log(browser, protocol, 'streams taken so far', taken, 'and answers', answered)
    }
    assert.ok(taken >= 45 && answered)
    await page.evaluate(() => node.stop())
  } finally { await Promise.all([page.close(), guest.stop(), relayNode.stop()]) }
  await good.stop()
})
