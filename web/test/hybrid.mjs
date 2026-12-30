// Noise with ML-KEM-768: every way in which the page can offer it, against every peer, over WebSocket and through a relay, carried by the swarm and by
// the page. Who prefers it falls back to `/noise`, and who has nothing else can't be brought to it, by a man in the middle either.
import './env.mjs'
import assert from 'node:assert/strict'
import { WebSocketServer, WebSocket } from 'ws'
import { circuitRelayServer } from '@libp2p/circuit-relay-v2'
import * as ours from '../index.js'
import { withPages, withPeer } from './pages.mjs'
import { multiaddrConnectionPair } from './plugins.js'
import { checkVectors, kemVectors } from './kem.mjs'
import * as js from './reference.js'

const hybrid = '/noise-mlkem768-hfs/0.1.0'
const plain = '/noise'
assert.equal(ours.NOISE_HFS_PROTOCOL_ID, hybrid)
const flip = (data, at) => data.map((b, i) => i === at ? b ^ 1 : b)
const between = 2 + 32
// Which byte of which message of the handshake somebody changes on the way, with the length of the frame before it
const changes = { 'X25519 key': [0, 2 + 5], 'ML-KEM key': [0, between + 500], 'end of the ML-KEM key': [0, between + 1183], 'ML-KEM key, sent as a coefficient too large': [0, between, 255, 255, 255],
  'X25519 answer': [1, 2 + 5], 'ML-KEM ciphertext': [1, between + 700], 'tag of the ciphertext': [1, between + 1088 + 3], 'static key': [1, between + 1104 + 3], 'last message': [2, 2 + 40] }

// The factories by themselves, in Blood's channel and in the page's own code (plain-noise.js), as either side
{
  const names = []
  const metrics = { registerCounter: name => { names.push(name); return { increment () {} } } }
  const key = await ours.generateKeyPair('Ed25519')
  const make = async (kind, factory = ours.noiseHFS) => {
    const privateKey = await ours.generateKeyPair(kind === 'rsa' ? 'RSA' : 'Ed25519')
    return factory(kind === 'page' ? { crypto: { ...ours.pureJsCrypto } } : {})({ privateKey, peerId: ours.peerIdFromPrivateKey(privateKey), logger: js.defaultLogger(), upgrader: { getStreamMuxers: () => new Map([['/yamux/1.0.0', {}]]) } })
  }
  const shake = async (one, two, change) => {
    const [there, here] = multiaddrConnectionPair({ outbound: { remoteAddr: js.multiaddr('/memory/x') }, inbound: { remoteAddr: js.multiaddr('/memory/y') } })
    // Who hears no more from the other waits for that long. Unlike AbortSignal.timeout this keeps Node running.
    const late = new AbortController()
    const { signal } = late
    const timer = setTimeout(() => late.abort(Error('late')), change ? 300 : 5000)
    let sent = 0
    for (const [conn, turns] of [[there, [0, 2]], [here, [1]]]) {
      const { send } = conn
      let turn = 0
      conn.send = data => {
        const all = data.subarray()
        sent += all.length
        if (!change || turns[turn++] !== change[0]) return send.call(conn, data)
        const [, at, ...bytes] = change
        const copy = flip(all, at)
        copy.set(bytes, at)
        return send.call(conn, copy)
      }
    }
    const results = await Promise.allSettled([one.secureOutbound(there, { signal }), two.secureInbound(here, { signal })])
    clearTimeout(timer)
    if (results.every(r => r.status === 'fulfilled')) {
      const [a, b] = results.map(r => r.value)
      assert.deepEqual([a.streamMuxer, b.streamMuxer], [{}, {}])
      const text = Buffer.alloc(100000, 'all of it ')
      const got = []
      a.connection.send(text)
      for await (const data of b.connection) { got.push(...data.subarray()); if (got.length >= text.length) break }
      assert.deepEqual(Buffer.from(got), text)
    }
    return { sent, passed: results.map(r => r.status === 'fulfilled'), reasons: results.map(r => r.reason?.message) }
  }
  // Without the file with ML-KEM there is an error that names it, and the next try asks for it again.
  const { fetch } = globalThis
  let asked = 0
  globalThis.fetch = async (url, ...rest) => String(url).endsWith('libp2p-mlkem.wasm') ? (asked++, new Response('', { status: 404 })) : fetch(url, ...rest)
  for (const kind of ['blood', 'page']) {
    const { passed, reasons } = await shake(await make(kind), await make(kind, ours.noise))
    assert.deepEqual(passed, [false, false])
    assert.match(reasons[0], /Cannot load .*libp2p-mlkem\.wasm/)
  }
  assert.equal(asked, 2)
  globalThis.fetch = fetch

  for (const kind of ['blood', 'page', 'rsa']) for (const other of ['blood', 'page', 'rsa']) {
    const [a, b] = [await make(kind), await make(other)]
    assert.deepEqual([a.protocol, a[Symbol.toStringTag]], [hybrid, '@libp2p/noise-hfs'])
    assert.deepEqual((await shake(a, b)).passed, [true, true], kind + other)
    if (kind === 'rsa' || other === 'rsa') continue
    for (const [name, change] of Object.entries(changes)) {
      const { passed } = await shake(a, b, change)
      // Who sends the last message is done before the other side can object, and learns it from the connection.
      assert.deepEqual(passed, [change[0] === 2, false], `${kind} to ${other}, ${name}`)
    }
    // Both kinds of Noise at once can't go well, whoever is wrong.
    const classic = await make(other, ours.noise)
    assert.equal(classic.protocol, plain)
    for (const pair of [[a, classic], [classic, a]]) assert.deepEqual((await shake(...pair)).passed, [false, false])
  }
  ours.noiseHFS()({ privateKey: key, metrics })
  assert.deepEqual(names, ['xxhandshake_successes', 'xxhandshake_error', 'encrypted_packets', 'decrypted_packets', 'decrypt_errors'].map(name => `libp2p_noise_hfs_${name}_total`))
  assert.throws(() => ours.noiseHFS({ kem: {} }), err => err.name === 'InvalidParametersError' && /noiseHFS\.kem/.test(err.message))

  // No random numbers, no key. Nothing takes their place.
  const { getRandomValues } = crypto
  const [a, b] = [await make('page'), await make('blood')]
  crypto.getRandomValues = undefined
  try {
    for (const pair of [[a, b], [b, a]]) {
      const { passed, reasons } = await shake(...pair)
      assert.deepEqual(passed, [false, false])
      assert.ok(reasons.some(r => /getRandomValues/.test(r)), reasons.join())
    }
  } finally { crypto.getRandomValues = getRandomValues }
  console.log('The factories by themselves, in Blood and in the page, and', Object.keys(changes).length, 'changes on the way')
}

const orders = { only: ['noiseHFS'], first: ['noiseHFS', 'noise'], last: ['noise', 'noiseHFS'], without: ['noise'] }
async function visit ([order, carrier, relays = []]) {
  const [a, theirs] = [await import('/index.js'), await import('/reference.js')]
  const options = carrier === 'crypto' ? { crypto: { ...a.pureJsCrypto } } : {}
  globalThis.node = await a.createLibp2p({
    addresses: { listen: relays.map(r => r + '/p2p-circuit') }, transports: [a.webSockets(), a.circuitRelayTransport()], connectionManager: { reconnectRetries: 0 },
    connectionGater: { denyDialMultiaddr: () => false }, connectionEncrypters: order.map(name => a[name](options)), streamMuxers: [(carrier === 'muxer' ? theirs : a).yamux()],
    services: { identify: a.identify(), ping: a.ping() }
  })
  await node.handle('/again', stream => { stream.addEventListener('message', ({ data }) => stream.send(data)) }, { runOnLimitedConnection: true })
  globalThis.meet = async (addr, ms = 6000) => {
    const from = performance.now()
    try {
      const opts = { signal: AbortSignal.timeout(ms), runOnLimitedConnection: true }
      const conn = await node.dial(a.multiaddr(addr), opts)
      const after = performance.now() - from
      const stream = await conn.newStream(['/again', '/echo/1.0.0', '/ipfs/ping/1.0.0'], opts)
      const sent = crypto.getRandomValues(new Uint8Array(32))
      stream.send(sent)
      const { value } = await stream[Symbol.asyncIterator]().next()
      await stream.close(opts)
      if (String(value.subarray()) !== String(sent)) throw Error('Not what was sent')
      return { with: conn.encryption, muxer: conn.multiplexer, limited: conn.limits != null, after }
    } catch (err) { return { failed: err.name, why: err.message, open: node.getConnections().filter(c => addr.endsWith(c.remotePeer)).length } }
  }
  return node.getConnections().map(c => c.encryption)
}
/** Whether two sides agree on something, and on what: the dialer chooses. */
const agreed = (dialer, listener) => dialer.map(name => ({ noiseHFS: hybrid, noise: plain })[name]).find(p => listener.includes(p === hybrid ? 'noiseHFS' : 'noise'))
const check = (got, want, what) => {
  if (want) assert.deepEqual([got.with, got.muxer], [want, '/yamux/1.0.0'], what + JSON.stringify(got))
  else assert.ok(got.failed && !got.open, what + JSON.stringify(got))
}
const natives = { 'noise-hybrid': orders.only, 'noise-any': orders.first, noise: orders.without }
const known = { [hybrid]: 'X25519MLKEM768', [plain]: 'X25519' }

/** Both sides of a handshake in one page, by turns with and without ML-KEM: milliseconds from its start until both are done, from ten in a
 * row, as a page's clock is coarse */
async function measure (rounds) {
  const [a, js, { multiaddrConnectionPair }] = await Promise.all(['/index.js', '/reference.js', '/plugins.js'].map(file => import(file)))
  const make = async factory => {
    const privateKey = await a.generateKeyPair('Ed25519')
    return factory()({ privateKey, logger: js.defaultLogger() })
  }
  const kinds = await Promise.all([a.noiseHFS, a.noise].map(factory => Promise.all([make(factory), make(factory)])))
  const times = [[], []]
  for (let i = -5; i < rounds; i++) for (const k of i % 2 ? [0, 1] : [1, 0]) {
    const from = performance.now()
    for (let n = 0; n < 10; n++) {
      const [there, here] = multiaddrConnectionPair({ outbound: { remoteAddr: js.multiaddr('/memory/x') }, inbound: { remoteAddr: js.multiaddr('/memory/y') } })
      const signal = AbortSignal.timeout(5000)
      const ends = await Promise.all([kinds[k][0].secureOutbound(there, { signal }), kinds[k][1].secureInbound(here, { signal })])
      // Blood has room for a thousand at a time.
      for (const { connection } of ends) connection.abort(Error('done'))
    }
    if (i >= 0) times[k].push((performance.now() - from) / 10)
  }
  return times
}

/** Stands between a page and a peer. `strip` answers the proposal of the hybrid handshake itself, as if the peer didn't have it. Else a byte of the
 * first message to the peer or from it changes. */
async function middle (target, how, test) {
  const seen = { stripped: 0, changed: 0, noise: 0 }
  const line = text => Buffer.from([text.length + 1, ...Buffer.from(text + '\n')])
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  server.on('connection', page => {
    const peer = new WebSocket(target)
    const waiting = []
    let refuse = false
    const both = [{ to: data => peer.readyState === 1 ? peer.send(data) : waiting.push(data), all: Buffer.alloc(0) }, { to: data => page.send(data), all: Buffer.alloc(0) }]
    peer.on('open', () => { for (const data of waiting) peer.send(data) })
    const pass = (k, data) => {
      const side = both[k]
      const before = side.all.length
      side.all = Buffer.concat([side.all, data])
      if (side.all.includes(line(plain))) seen.noise++
      if (how === 'strip' && k === 0 && side.all.includes(line(hybrid))) {
        side.all = Buffer.concat(side.all.toString('latin1').split(line(hybrid).toString('latin1')).map(part => Buffer.from(part, 'latin1')))
        data = side.all.subarray(before)
        seen.stripped++
        refuse = true
      }
      const start = side.all.indexOf(line(hybrid))
      if (how !== 'strip' && k === how[0] && start >= 0) {
        const at = start + line(hybrid).length + how[1] - before
        if (at >= 0 && at < data.length) { data = flip(Buffer.from(data), at); seen.changed++ }
      }
      if (data.length) side.to(data)
      // After the peer's greeting, which it is no part of
      if (refuse && both[1].all.length) { refuse = false; page.send(line('na')) }
    }
    page.on('message', data => pass(0, data))
    peer.on('message', data => pass(1, data))
    page.on('close', () => peer.close())
    peer.on('close', () => page.close())
    for (const ws of [page, peer]) ws.on('error', () => {})
  })
  await new Promise(resolve => server.on('listening', resolve))
  try { await test(server.address().port, seen) } finally { for (const c of server.clients) c.terminate(); server.close() }
}

const relay = await js.createLibp2p({
  addresses: { listen: ['/ip4/127.0.0.1/tcp/0/ws'] }, transports: [js.webSockets()], connectionEncrypters: [js.noise()], streamMuxers: [js.yamux()],
  services: { identify: js.identify(), ping: js.ping(), relay: circuitRelayServer({ reservations: { maxReservations: 1000 } }) }, connectionManager: { inboundConnectionThreshold: 1000 }
})
const median = list => list.sort((a, b) => a - b)[list.length >> 1].toFixed(2)
const vectors = await kemVectors()
await withPages(async (browser, page) => {
  const open = async (order, carrier, relays) => {
    const p = await page()
    const asked = []
    p.on('request', r => { if (r.url().endsWith('.wasm')) asked.push(r.url().split('/').pop()) })
    const first = await p.evaluate(visit, [orders[order], carrier, relays])
    return { first, asked, page: p, meet: (addr, ms) => p.evaluate(([addr, ms]) => meet(addr, ms), [addr, ms]) }
  }
  {
    const p = await page()
    console.log(browser, 'NIST:', await p.evaluate(`(async () => {
      const { invoke, bring } = await import('/values.js')
      await bring('mlkem')
      return (${checkVectors})(invoke, ${JSON.stringify(vectors)})
    })()`))
    await p.close()
  }

  // Native Blood, which says what it had, too
  await withPeer(['--transport', 'ws', '--do', 'echo', '--security', 'noise-hybrid', '--seed', '11'.repeat(32)], async (only, onlyLines) => {
    await withPeer(['--transport', 'ws', '--do', 'echo', '--security', 'noise-any', '--seed', '22'.repeat(32)], async (any, anyLines) => {
      await withPeer(['--transport', 'ws', '--do', 'echo', '--security', 'noise', '--seed', '33'.repeat(32)], async (none, noneLines) => {
        const peers = { 'noise-hybrid': [only, onlyLines], 'noise-any': [any, anyLines], noise: [none, noneLines] }
        const said = {}
        for (const [name, [, lines]] of Object.entries(peers)) {
          said[name] = []
          lines.on('line', line => { const e = JSON.parse(line); if (e.event === 'connected') said[name].push(e) })
        }
        for (const order of Object.keys(orders)) for (const carrier of ['swarm', 'crypto', 'muxer']) {
          const { page: p, meet, asked } = await open(order, carrier)
          for (const [name, [addr]] of Object.entries(peers)) {
            const what = `${browser}: ${order}, by the ${carrier}, to ${name}: `
            const want = agreed(orders[order], natives[name])
            said[name].length = 0
            check(await meet(addr), want, what)
            assert.deepEqual(said[name].map(e => [e.security, e.key_exchange]), want ? [[want, known[want]]] : [], what)
          }
          assert.equal(asked.includes('libp2p-mlkem.wasm'), order !== 'without', order + carrier + asked)
          await p.close()
        }
        console.log(browser, 'agrees with native peers that have both, one and the other')

        // The time until a dial is done, by turns
        const pages = [await open('only'), await open('without')]
        const times = [[], []]
        for (let i = 0; i < 41; i++) for (const k of i % 2 ? [0, 1] : [1, 0]) {
          const got = await pages[k].meet(any)
          assert.equal(got.with, k ? plain : hybrid)
          if (i) times[k].push(got.after)
          await pages[k].page.evaluate(() => Promise.all(node.getConnections().map(c => c.close())))
        }
        console.log(browser, `median of 40 dials over WebSocket: ${median(times[0])} ms with ML-KEM and ${median(times[1])} ms without`)
        const alone = await pages[0].page.evaluate(measure, 30)
        console.log(browser, `median of 30 times 10 handshakes with both sides in the page: ${median(alone[0])} ms with ML-KEM and ${median(alone[1])} ms without`)
        await Promise.all(pages.map(({ page }) => page.close()))

        // In the middle. Who prefers the hybrid handshake can't see that somebody took it out, but which one he has. Who has no other fails.
        const [, port] = any.match(/tcp\/(\d+)/)
        const through = port => any.replace(/tcp\/\d+/, 'tcp/' + port)
        for (const carrier of ['swarm', 'crypto', 'muxer']) {
          await middle(`ws://127.0.0.1:${port}`, 'strip', async (at, seen) => {
            for (const [order, want] of [['first', plain], ['only', undefined]]) {
              const { page: p, meet } = await open(order, carrier)
              Object.assign(seen, { stripped: 0, noise: 0 })
              said['noise-any'].length = 0
              check(await meet(through(at)), want, `${browser} ${carrier}: ${order}, stripped: `)
              assert.deepEqual([seen.stripped > 0, seen.noise > 0, said['noise-any'].length], [true, want === plain, want ? 1 : 0])
              await p.close()
            }
          })
          for (const [name, change] of Object.entries(changes).filter(([, [turn, at, ...bytes]]) => turn < 2 && !bytes.length)) {
            await middle(`ws://127.0.0.1:${port}`, change, async (at, seen) => {
              const { page: p, meet } = await open('first', carrier)
              said['noise-any'].length = 0
              check(await meet(through(at), 1500), undefined, `${browser} ${carrier}: ${name} changed: `)
              assert.deepEqual([seen.changed, said['noise-any'].length], [1, 0], name)
              check(await meet(any), hybrid, 'afterwards ')
              await p.close()
            })
          }
        }
        console.log(browser, 'notices what is changed on the way, and never falls back if it may not')
      })
    })
  })

  // Page to page. The relay of js-libp2p has no such handshake, and the pages have it through that relay all the same.
  const pairs = [...Object.keys(orders).flatMap(a => Object.keys(orders).map(b => [a, b, 'swarm', 'swarm'])),
    ...[['crypto', 'swarm'], ['swarm', 'crypto'], ['muxer', 'swarm'], ['swarm', 'muxer'], ['crypto', 'muxer']].flatMap(([x, y]) => [['only', 'only'], ['first', 'without'], ['without', 'first'], ['only', 'without'], ['without', 'only']].map(([a, b]) => [a, b, x, y]))]
  await withPeer(['--transport', 'ws', '--do', 'relay', '--security', 'noise-any'], async native => {
    for (const [dialer, listener, by, to] of pairs) {
      const what = `${browser}: ${dialer} by the ${by} to ${listener} by the ${to}: `
      const [a, b] = await Promise.all([open(dialer, by), open(listener, to, [native, ...listener === 'only' || dialer === 'only' ? [] : [String(relay.getMultiaddrs()[0])]])])
      const withRelays = [agreed(orders[listener], orders.first), ...listener === 'only' || dialer === 'only' ? [] : [plain]]
      assert.deepEqual(b.first.sort(), withRelays.sort(), what)
      for (const addr of await b.page.evaluate(() => node.getMultiaddrs().map(String))) {
        const want = agreed(orders[dialer], orders[listener])
        const got = await a.meet(addr)
        check(got, want, what)
        const inbound = await b.page.evaluate(() => node.getConnections().filter(c => c.direction === 'inbound').map(c => c.encryption))
        assert.deepEqual(inbound, want ? [want] : [], what)
        assert.equal(got.limited ?? true, true)
        await a.page.evaluate(() => Promise.all(node.getConnections().map(c => c.close())))
        await b.page.waitForFunction(() => !node.getConnections().some(c => c.direction === 'inbound'))
      }
      await Promise.all([a.page.close(), b.page.close()])
    }
  })
  console.log(browser, 'agrees with other pages through a relay')

  // Without the browser's random numbers there is no node.
  {
    const p = await page()
    const failed = await p.evaluate(`(async () => {
      const a = await import('/index.js')
      const privateKey = await a.generateKeyPair('Ed25519')
      crypto.getRandomValues = undefined
      return a.createLibp2p({ privateKey, transports: [a.webSockets()], connectionEncrypters: [a.noiseHFS()], streamMuxers: [a.yamux()] }).then(() => 'started', err => err.message)
    })()`)
    assert.match(failed, /Failed to start Blood node/)
    await p.close()
  }
})
await relay.stop()
