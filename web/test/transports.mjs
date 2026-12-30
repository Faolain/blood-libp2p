// The options of the transports, yamux and Noise: the same page with js-libp2p and with ours, against js-libp2p servers and, for
// WebRTC Direct, our own node. ONLY picks scenarios by name, SHOW prints what was seen.
import { withPages, withPeer } from './pages.mjs'
import * as js from './reference.js'
import { circuitRelayServer } from '@libp2p/circuit-relay-v2'
import assert from 'node:assert/strict'
import { networkInterfaces } from 'node:os'
import { isDeepStrictEqual } from 'node:util'

const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
const loose = { runOnLimitedConnection: true, maxInboundStreams: 100, maxOutboundStreams: 100 }

async function server ({ muxer = {}, security = {}, transports = [], listen = ['/ip4/127.0.0.1/tcp/0/ws'], services = {} } = {}) {
  const node = await js.createLibp2p({
    addresses: { listen }, transports: [js.webSockets(), ...transports], connectionEncrypters: [js.noise(security)], streamMuxers: [js.yamux(muxer)],
    connectionManager: { reconnectRetries: 0 }, connectionGater: { denyDialMultiaddr: () => false }, services: { identify: js.identify(), ...services }
  })
  await node.handle('/echo/1', async stream => { for await (const part of stream) if (!stream.send(part)) await stream.onDrain(); await stream.close() }, loose)
  await node.handle('/count/1', async stream => { let n = 0; for await (const part of stream) n += part.byteLength; stream.send(new TextEncoder().encode(String(n))); await stream.close() }, loose)
  await node.handle('/hold/1', () => {}, loose)
  await node.handle('/flood/1', async stream => { for (let i = 0; i < 128; i++) if (!stream.send(new Uint8Array(65536))) await stream.onDrain() }, loose)
  return node
}

async function open ([module, options, watch = []]) {
  if (watch.includes('ice')) {
    // The browser gets an empty list instead of what is recorded, so that nothing here asks a public server.
    const configs = globalThis.configs = []
    globalThis.RTCPeerConnection = class extends RTCPeerConnection { constructor (config) { configs.push(JSON.stringify(config)); super({ ...config, iceServers: [] }) } }
  }
  const api = globalThis.api = await import(module)
  const seen = globalThis.seen = { most: 0, frames: 0, largest: 0, configs: [], received: 0, asked: 0 }
  if (watch.includes('socket')) {
    const { send } = WebSocket.prototype
    WebSocket.prototype.send = function (data) { send.call(this, data); seen.frames++; seen.most = Math.max(seen.most, this.bufferedAmount) }
    globalThis.WebSocket = class extends WebSocket { constructor (...args) { super(...args); this.addEventListener('message', ({ data }) => { seen.received += data.byteLength }) } }
  }
  if (watch.includes('rtc')) {
    const { send } = RTCDataChannel.prototype
    RTCDataChannel.prototype.send = function (data) { send.call(this, data); seen.largest = Math.max(seen.largest, data.byteLength); seen.most = Math.max(seen.most, this.bufferedAmount) }
    globalThis.RTCPeerConnection = class extends RTCPeerConnection { constructor (config) { super(config); seen.configs.push([config?.iceServers?.length, config?.iceTransportPolicy]) } }
  }
  const { direct, relay, muxer, security, crypto, listen = [], services = [] } = options
  if (direct?.fetched) {
    const { fetched, ...rest } = direct
    options.direct = { ...rest, rtcConfiguration: async () => { seen.asked++; await new Promise(resolve => setTimeout(resolve, 200)); return fetched } }
  }
  if (relay?.filter) {
    const { filter, ...rest } = relay
    const met = new Set()
    seen.filter = []
    options.relay = { ...rest, discoveryFilter: Object.fromEntries(['has', 'add', 'remove'].map(k => [k, id => {
      seen.filter.push(k + ' ' + typeof id.toMultihash)
      return k === 'has' ? filter === 'refuses' || met.has(String(id)) : met[k === 'add' ? 'add' : 'delete'](String(id))
    }])) }
  }
  if (options.ended) options.sockets = { signal: AbortSignal.abort() }
  if (crypto) security.crypto = (await import('/plugins.js')).pureJsCrypto
  globalThis.node = await api.createLibp2p({
    addresses: { listen }, connectionGater: { denyDialMultiaddr: () => false }, connectionManager: { reconnectRetries: 0 },
    transports: [api.webSockets(options.sockets), api.webRTCDirect(options.direct), api.circuitRelayTransport(options.relay)],
    connectionEncrypters: [api.noise(security)], streamMuxers: [api.yamux(muxer)], services: { identify: api.identify() }
  })
  globalThis.soon = () => ({ signal: AbortSignal.timeout(8000), runOnLimitedConnection: true })
  globalThis.fails = f => Promise.resolve().then(f).then(() => 'fine', e => e.name)
  globalThis.say = async (conn, protocol, size) => {
    const stream = await conn.newStream(protocol, soon())
    let got = 0
    const read = (async () => { let last; for await (const part of stream) { got += part.byteLength; last = part.subarray() } return last })()
    for (let at = 0; at < size; at += 65536) if (!stream.send(new Uint8Array(Math.min(65536, size - at)))) await stream.onDrain(soon())
    await stream.close(soon())
    const last = await read
    return protocol === '/count/1' ? Number(new TextDecoder().decode(last)) : got
  }
}

async function scenarios (page, module, native) {
  const out = {}
  async function run (name, options, watch, make, test) {
    if (process.env.ONLY && !name.includes(process.env.ONLY)) return
    let peers = []
    try {
      peers = make ? [await make()].flat() : []
      await page.evaluate(open, [module, options, watch])
      out[name] = await test(...peers)
    } catch (err) { out[name] = ['ERROR', err.message.split('\n')[0]] } finally {
      await page.evaluate(() => globalThis.node?.stop()).catch(() => {})
      for (const p of peers) await p.stop()
      await page.reload()
    }
  }
  const at = p => String(p.getMultiaddrs()[0])

  const mine = [{ urls: 'stun:127.0.0.1:9' }]
  for (const [name, init] of [
    ['ice default'], ['ice empty options', {}], ['ice other option', { rtcConfiguration: { iceCandidatePoolSize: 0 } }], ['ice off', { rtcConfiguration: { iceServers: [] } }],
    ['ice own', { rtcConfiguration: { iceServers: mine } }], ['ice function', { later: { iceCandidatePoolSize: 0 } }], ['ice function off', { later: { iceServers: [] } }], ['ice small messages', { rtcConfiguration: { iceServers: [] }, dataChannel: { maxMessageSize: 1024 } }], ['ice function own', { later: { iceServers: mine } }]
  ]) {
    await run(name, {}, ['ice'], () => server({ services: { relay: circuitRelayServer() } }), relay => page.evaluate(async ([relay, init]) => {
      const start = listen => api.createLibp2p({
        addresses: { listen }, connectionGater: { denyDialMultiaddr: () => false }, services: { identify: api.identify() },
        transports: [api.webSockets(), api.circuitRelayTransport(), init?.later ? api.webRTC({ rtcConfiguration: async () => ({ ...init.later }) }) : init ? api.webRTC(init) : api.webRTC()],
        connectionEncrypters: [api.noise()], streamMuxers: [api.yamux()]
      })
      const callee = await start([relay + '/p2p-circuit', '/webrtc'])
      let addr
      for (let i = 0; i < 100 && !addr; i++) {
        addr = callee.getMultiaddrs().find(a => String(a).includes('/webrtc/'))
        await new Promise(resolve => setTimeout(resolve, 50))
      }
      const caller = await start([])
      const conn = await caller.dial(addr, soon())
      const out = [conn.direct, configs]
      if (init?.dataChannel) {
        let largest = 0
        let got = 0
        const { send } = RTCDataChannel.prototype
        RTCDataChannel.prototype.send = function (data) { largest = Math.max(largest, data.byteLength); send.call(this, data) }
        await callee.handle('/count/1', stream => { stream.addEventListener('message', evt => { got += evt.data.byteLength }) })
        const stream = await conn.newStream('/count/1', soon())
        stream.send(new Uint8Array(50000))
        for (let i = 0; i < 100 && got < 50000; i++) await new Promise(resolve => setTimeout(resolve, 50))
        out.push(got, largest <= 1024, largest > 900)
      }
      await caller.stop()
      await callee.stop()
      return out
    }, [at(relay), init]))
  }

  for (const [name, init] of [['bootstrap', {}], ['bootstrap tags', { tagName: 'home', tagValue: 7, tagTTL: 60000 }]]) {
    await run(name, {}, [], () => Promise.all([server(), server()]), (a, b) => page.evaluate(async ([addrs, init]) => {
      const found = []
      const make = api.bootstrap({ list: [addrs[0], '/ip4/127.0.0.1/tcp/1/ws', addrs[1]], timeout: 300, ...init })
      let discovery
      const other = await api.createLibp2p({
        connectionGater: { denyDialMultiaddr: () => false }, transports: [api.webSockets()], connectionEncrypters: [api.noise()], streamMuxers: [api.yamux()], services: { identify: api.identify() },
        peerDiscovery: [components => {
          discovery = make(components)
          discovery.addEventListener('peer', ({ detail }) => found.push([addrs.findIndex(a => a.endsWith(String(detail.id))), detail.multiaddrs.map(a => addrs.indexOf(String(a)))]))
          return discovery
        }]
      })
      const started = [discovery.isStarted(), found.length, discovery[Symbol.toStringTag], discovery[Symbol.for('@libp2p/service-capabilities')], discovery[Symbol.for('@libp2p/peer-discovery')] === discovery]
      for (let i = 0; i < 60 && other.getPeers().length < 2; i++) await new Promise(resolve => setTimeout(resolve, 50))
      const tags = []
      for (const a of addrs) for (const [tag, { value, expiry }] of (await other.peerStore.get(api.multiaddr(a).getComponents().at(-1).value && other.getPeers().find(p => a.endsWith(String(p))))).tags) tags.push([tag, value, expiry != null])
      await other.stop()
      const empty = await fails(() => { api.bootstrap({ list: [] })({ logger: other.logger }) }) !== 'fine'
      return [started, found, tags, discovery.isStarted(), empty]
    }, [[at(a), at(b)], init]))
  }

  await run('websocket buffer', { sockets: { maxBufferedAmount: 20000, bufferedAmountPollInterval: 5, http: {}, inboundHandshakeTimeout: 5 } }, ['socket'], server, p => page.evaluate(async addr => {
    const got = await say(await node.dial(api.multiaddr(addr), soon()), '/count/1', 1000000)
    return [got, seen.most > 0, seen.most < 200000]
  }, at(p)))
  // js-libp2p takes it and never looks at it.
  await run('websocket signal', { ended: true }, [], server, p => page.evaluate(async addr => say(await node.dial(api.multiaddr(addr), soon()), '/count/1', 1000), at(p)))
  for (const [name, without] of [['no encrypter', { connectionEncrypters: [] }], ['no muxer or encrypter', { streamMuxers: [], connectionEncrypters: [] }]]) {
    await run(name, {}, [], server, p => page.evaluate(async ([addr, without]) => {
      const bare = await api.createLibp2p({ connectionGater: { denyDialMultiaddr: () => false }, transports: [api.webSockets()], connectionEncrypters: [api.noise()], streamMuxers: [api.yamux()], ...without })
      let conn
      try {
        const dialed = await fails(async () => { conn = await bare.dial(api.multiaddr(addr), soon()) })
        return [dialed, conn && [conn.multiplexer, conn.encryption, conn.status, await fails(() => conn.newStream('/count/1', soon()))]]
      } finally { await bare.stop() }
    }, [at(p), without]))
  }
  await run('few streams in', { muxer: { maxInboundStreams: 3 } }, [], server, async p => {
    await page.evaluate(async addr => { await node.handle('/in/1', () => {}, { maxInboundStreams: 100 }); await node.dial(api.multiaddr(addr), soon()) }, at(p))
    await wait(500)
    const [conn] = p.getConnections()
    const all = []
    for (let i = 0; i < 5; i++) all.push(await conn.newStream('/in/1', { ...loose, signal: AbortSignal.timeout(3000) }).then(() => 'open', () => 'refused'))
    return all
  })
  await run('few streams out', { muxer: { maxOutboundStreams: 2 } }, [], server, p => page.evaluate(async addr => {
    const conn = await node.dial(api.multiaddr(addr), soon())
    await new Promise(resolve => setTimeout(resolve, 500))
    const all = []
    for (let i = 0; i < 4; i++) all.push(await fails(() => conn.newStream('/hold/1', { ...soon(), maxOutboundStreams: 100 })) === 'fine')
    return all
  }, at(p)))
  for (const [name, muxer] of [['pings', { keepAliveInterval: 100 }], ['no pings', { enableKeepAlive: false, keepAliveInterval: 100 }]]) {
    await run(name, { muxer }, ['socket'], () => server({ muxer: { enableKeepAlive: false } }), p => page.evaluate(async addr => {
      await node.dial(api.multiaddr(addr), soon())
      await new Promise(resolve => setTimeout(resolve, 800))
      const before = seen.frames
      await new Promise(resolve => setTimeout(resolve, 1000))
      return seen.frames - before > 4
    }, at(p)))
  }
  // js-libp2p takes the larger window for itself but never tells the peer, which goes on with 256 KiB.
  for (const [name, size] of [['usual window', 262144], ...module === '/index.js' ? [['large window', 2097152]] : []]) {
    await run(name, { muxer: { streamOptions: { initialStreamWindowSize: size } } }, ['socket'], server, p => page.evaluate(async addr => {
      const conn = await node.dial(api.multiaddr(addr), soon())
      const stream = await conn.newStream('/flood/1', soon())
      stream.pause()
      await new Promise(resolve => setTimeout(resolve, 1500))
      return seen.received > 1000000
    }, at(p)))
  }
  const prologue = [1, 2, 3]
  for (const [name, theirs, extra] of [['same prologue', prologue, {}], ['other prologue', [4], {}], ['own noise key', prologue, { staticNoiseKey: Array(32).fill(7) }]]) {
    await run(name, { security: {} }, [], () => server({ security: { prologueBytes: Uint8Array.from(theirs) } }), async p => {
      await page.evaluate(async ([module, prologue, extra]) => {
        await node.stop()
        const security = { prologueBytes: Uint8Array.from(prologue), ...extra.staticNoiseKey && { staticNoiseKey: Uint8Array.from(extra.staticNoiseKey) }, extensions: { webtransportCerthashes: [] } }
        node = await api.createLibp2p({ connectionGater: { denyDialMultiaddr: () => false }, transports: [api.webSockets()], connectionEncrypters: [api.noise(security)], streamMuxers: [api.yamux()] })
      }, [module, prologue, extra])
      return page.evaluate(async addr => {
        const conn = await node.dial(api.multiaddr(addr), soon()).catch(() => null)
        return conn ? await say(conn, '/echo/1', 1000) : 'refused'
      }, at(p))
    })
  }
  await run('noise crypto', { security: {}, crypto: true }, [], server, p => page.evaluate(async addr => say(await node.dial(api.multiaddr(addr), soon()), '/echo/1', 1000), at(p)))
  // Cryptography of the application's own, and what it is asked for. The wrong one has no use for the peer.
  for (const [name, wrong] of [['noise crypto brought', false], ['noise crypto broken', true]]) {
    await run(name, {}, [], () => server({ security: { extensions: { webtransportCerthashes: [Uint8Array.of(9)] } }, services: { ping: js.ping() } }), async p => {
      const got = await page.evaluate(async ([addr, wrong]) => {
        await node.stop()
        const { pureJsCrypto } = await import('/plugins.js')
        const calls = []
        const crypto = Object.fromEntries(Object.entries(pureJsCrypto).map(([k, f]) => [k, (...args) => { calls.push(k); return wrong && k === 'getHKDF' ? f(...args).reverse() : f(...args) }]))
        node = await api.createLibp2p({
          connectionGater: { denyDialMultiaddr: () => false }, transports: [api.webSockets()], connectionEncrypters: [api.noise({ crypto, extensions: { webtransportCerthashes: [Uint8Array.of(1, 2)] } })],
          streamMuxers: [api.yamux()], services: { identify: api.identify(), ping: api.ping() }
        })
        const conn = await node.dial(api.multiaddr(addr), soon()).catch(err => err)
        const handshake = calls.slice(0, 16).filter(k => !/generateX25519KeyPair/.test(k))
        if (wrong) return [conn.name, handshake.length > 3]
        const big = await say(conn, '/echo/1', 300000)
        return [handshake, big, await node.services.ping.ping(conn.remotePeer) >= 0, conn.encryption, conn.multiplexer, new Set(calls).size]
      }, [at(p), wrong])
      return [got, wrong || String(p.getPeers()[0]) === await page.evaluate(() => String(node.peerId))]
    })
  }
  await run('refused options', {}, [], null, () => page.evaluate(async () => {
    const all = []
    for (const o of [{ keepAliveInterval: 0 }, { maxInboundStreams: -1 }, { maxOutboundStreams: -1 }, { maxMessageSize: 1000 }, { streamOptions: { initialStreamWindowSize: 1000 } },
      { streamOptions: { initialStreamWindowSize: 300000, maxStreamWindowSize: 280000 } }, { streamOptions: { maxStreamWindowSize: 2 ** 32 } }]) {
      try { const muxer = api.yamux(o)({ logger: node.logger }); await muxer.createStreamMuxer({ log: node.logger.forComponent('x'), direction: 'outbound', addEventListener () {}, send: () => true }); all.push('fine') } catch (err) { all.push([err.name, err.message]) }
    }
    return all
  }))
  for (const [name, direct] of [['rtc messages', { dataChannel: { maxMessageSize: 1024, maxBufferedAmount: 65536, finAckTimeout: 3000 }, maxEarlyStreams: 20 }], ['rtc configuration', { rtcConfiguration: { iceServers: [], iceTransportPolicy: 'all' } }], ['rtc fetched configuration', { fetched: { iceServers: [], iceTransportPolicy: 'all' } }]]) {
    await run(name, { direct }, ['rtc'], null, () => page.evaluate(async ([addr, name]) => {
      const conn = await node.dial(api.multiaddr(addr), soon())
      const got = await say(conn, '/interop/echo/1.0.0', 300000)
      return [got, seen.largest <= 1024, seen.largest > 200, name === 'rtc messages' || seen.configs, seen.asked]
    }, [native, name]))
  }
  for (const dialerVersion of [1, 2]) {
    await run('rtc version ' + dialerVersion, { direct: { dialerVersion } }, [], null, () => page.evaluate(async addr => {
      const names = []
      const { setLocalDescription } = RTCPeerConnection.prototype
      RTCPeerConnection.prototype.setLocalDescription = function (desc) { names.push(desc.sdp.match(/a=ice-ufrag:(libp2p\+webrtc\+v1\/)/)?.[1] ?? 'its own'); return setLocalDescription.call(this, desc) }
      const conn = await node.dial(api.multiaddr(addr), soon())
      return [names, await say(conn, '/interop/echo/1.0.0', 1000)]
    }, native))
  }
  const relay = () => server({ services: { relay: circuitRelayServer({ reservations: { defaultDataLimit: 1n << 30n } }) } })
  for (const [name, most] of [['relayed calls', undefined], ['one relayed call', 1]]) {
    await run(name, { relay: { maxInboundStopStreams: most, maxOutboundStopStreams: 2, reservationCompletionTimeout: 4000, reservationConcurrency: 2, maxReservationQueueLength: 5 } }, [], async () => {
      const r = await relay()
      const others = []
      for (let i = 0; i < 2; i++) others.push(await server({ listen: [], transports: [js.circuitRelayTransport()] }))
      return [r, ...others]
    }, async (r, ...others) => {
      const addr = await page.evaluate(async relay => {
        await node.components?.transportManager.listen([api.multiaddr(relay + '/p2p-circuit')]).catch(() => {})
        if (!node.getMultiaddrs().length) await (node.transportManager ?? node).listen([api.multiaddr(relay + '/p2p-circuit')])
        for (let i = 0; i < 50 && !node.getMultiaddrs().length; i++) await new Promise(resolve => setTimeout(resolve, 100))
        return String(node.getMultiaddrs()[0])
      }, at(r))
      const all = []
      for (const o of others) all.push(await o.dial(js.multiaddr(addr), { signal: AbortSignal.timeout(6000) }).then(() => 'open', () => 'refused'))
      return all
    })
  }
  // Relays that take their time over a reservation, and whom a page asks
  const search = Array(3).fill('/p2p-circuit')
  for (const [name, options, wait] of [
    ['search default', {}, 1500], ['search at once', { reservationConcurrency: 3 }, 1500], ['search impatient', { reservationCompletionTimeout: 400 }, 1200],
    ['search filter', { filter: 'admits', reservationConcurrency: 3 }, 1000], ['search filter refuses', { filter: 'refuses' }, 1000],
    ['search queue', { reservationCompletionTimeout: 300, maxReservationQueueLength: 1 }, 1500], ['search long queue', { reservationCompletionTimeout: 300 }, 1500]
  ]) {
    const now = { open: 0, most: 0, all: 0, ended: 0 }
    await run(name, { relay: options, listen: search }, [], () => Promise.all([1, 2, 3].map(async () => {
      const relay = await server()
      await relay.handle('/libp2p/circuit/relay/0.2.0/hop', stream => {
        now.all++
        now.most = Math.max(now.most, ++now.open)
        stream.addEventListener('close', () => { now.open--; now.ended++ })
      }, { maxInboundStreams: 10 })
      return relay
    })), async (...relays) => {
      await page.evaluate(async ([addrs, wait]) => {
        for (const addr of addrs) await node.dial(api.multiaddr(addr), soon())
        await new Promise(resolve => setTimeout(resolve, wait))
      }, [relays.map(at), wait])
      return [now.most, name.endsWith('queue') ? now.all : now.all > 1, now.ended > 0, await page.evaluate(() => [...new Set(seen.filter ?? [])])]
    })
  }
  for (const count of [1, 2]) {
    await run('search ' + count, { listen: search.slice(0, count) }, [], async () => [await relay(), await relay()], (...relays) => page.evaluate(async addrs => {
      for (const addr of addrs) await node.dial(api.multiaddr(addr), soon())
      await new Promise(resolve => setTimeout(resolve, 1500))
      return new Set(node.getMultiaddrs().map(a => String(a).match(/p2p\/([^/]+)/)[1])).size
    }, relays.map(at)))
  }
  return out
}

let bad = 0
await withPages(async (name, openPage) => {
  // Firefox has no ICE candidate for the loopback address.
  const { address } = Object.values(networkInterfaces()).flat().find(a => a.family === 'IPv4' && !a.internal)
  await withPeer(['--transport', 'webrtc-direct', '--do', 'echo', '--listen', `/ip4/${address}/udp/0/webrtc-direct`], async native => {
    const results = []
    for (const module of ['/reference.js', '/index.js']) {
      const page = await openPage()
      try { results.push(await scenarios(page, module, native)) } finally { await page.close() }
    }
    if (!process.env.ONLY && results[1]['large window'] !== true) bad++
    for (const key of Object.keys(results[0])) {
      const same = isDeepStrictEqual(results[0][key], results[1][key])
      if (!same) bad++
      console.log(name, key, same ? 'same' : 'DIFFERS', same && !process.env.SHOW ? '' : `\n  js   ${JSON.stringify(results[0][key])}\n  ours ${JSON.stringify(results[1][key])}`)
    }
  })
})
assert.equal(bad, 0)
