// Runs every scenario of members.js on js-libp2p and on our module, and compares member by member.
//   node web/test/members.mjs            from the workspace root. BROWSERS as usual, ONLY=name,name for some scenarios,
//                                        SHOW=Type.member for the whole of what both answered.
import { withPages } from './pages.mjs'
import { createLibp2p, generateKeyPairFromSeed, webSockets, noise, yamux, identify, ping, echo, peerIdFromPrivateKey, generateKeyPair, multiaddr } from './reference.js'
import { circuitRelayServer } from '@libp2p/circuit-relay-v2'
import { RecordEnvelope, PeerRecord } from '@libp2p/peer-record'
import { isDeepStrictEqual } from 'node:util'
import { pathToFileURL } from 'node:url'

const files = ['/members.js', '/members-node.js', '/members-app.js']
const pause = ms => new Promise(resolve => setTimeout(resolve, ms))
const text = s => new TextEncoder().encode(s)
async function server () {
  const node = await createLibp2p({
    privateKey: await generateKeyPairFromSeed('Ed25519', new Uint8Array(32).fill(99)),
    addresses: { listen: ['/ip4/127.0.0.1/tcp/0/ws'] }, transports: [webSockets()], connectionEncrypters: [noise()], streamMuxers: [yamux()], connectionMonitor: { enabled: false }, connectionManager: { inboundConnectionThreshold: 1000, maxIncomingPendingConnections: 1000 },
    services: { identify: identify(), ping: ping(), echo: echo(), relay: circuitRelayServer() }
  })
  const opts = { maxInboundStreams: 100, runOnLimitedConnection: true }
  const once = (stream, fn) => stream.addEventListener('message', fn, { once: true })
  const handlers = {
    echo: stream => { stream.addEventListener('message', evt => { if (stream.writeStatus === 'writable') stream.send(evt.data) }); stream.addEventListener('remoteCloseWrite', () => stream.close().catch(() => {})) },
    hold: stream => stream.pause(),
    silent: stream => once(stream, () => stream.close().catch(() => {})),
    late: async stream => { stream.pause(); await pause(200); stream.addEventListener('message', () => {}); stream.resume() },
    reset: stream => once(stream, () => stream.abort(Error('reset by the server'))),
    drip: stream => once(stream, async () => {
      for (const part of ['one ', 'two ', 'three']) { if (stream.status !== 'open') return; stream.send(text(part)); await pause(10) }
      await stream.close().catch(() => {})
    }),
    call: (stream, connection) => once(stream, async ({ data }) => {
      const back = await connection.newStream(new TextDecoder().decode(data.subarray()), { runOnLimitedConnection: true }).catch(err => stream.send(text(err.name)))
      if (back?.protocol) stream.send(text('opened'))
    }),
    leave: (stream, connection) => once(stream, () => connection.close()),
    cut: (stream, connection) => once(stream, () => connection.abort(Error('cut')))
  }
  for (const [name, fn] of Object.entries(handlers)) await node.handle('/t/' + name, fn, opts)
  return node
}
async function record () {
  const key = await generateKeyPair('Ed25519')
  const envelope = await RecordEnvelope.seal(new PeerRecord({ peerId: peerIdFromPrivateKey(key), multiaddrs: [multiaddr('/ip4/9.9.9.9/tcp/9')], seqNumber: 5n }), key)
  return [...envelope.marshal()]
}
// The observations of both, by member: { member: [js, ours] } for each browser
export async function observe (report = () => {}) {
  const found = []
  const signed = await record()
  await withPages(async (name, open) => {
    const parts = await Promise.all(files.map(file => import('.' + file)))
    const only = process.env.ONLY?.split(',') ?? parts.flatMap(part => Object.keys(part.scenarios))
    for (const scenario of only) {
      const pair = []
      for (const module of ['/reference.js', '/index.js']) {
        const node = await server()
        const page = await open()
        const addr = String(node.getMultiaddrs()[0])
        try {
          const found = await page.evaluate(async ([module, files, scenario, addr, record]) => {
            const [api, plugins, ...parts] = await Promise.all([module, '/plugins.js', ...files].map(file => import(file)))
            const scenarios = Object.assign({}, ...parts.map(part => part.scenarios))
            const { show } = parts[0]
            try {
              return await Promise.race([
                scenarios[scenario](api, { addr, plugins, record: Uint8Array.from(record), ours: module === '/index.js' }),
                new Promise((_, reject) => setTimeout(() => reject(Error('took too long at ' + globalThis.at)), 45000))
              ])
            } catch (err) { return { failed: [show(err), String(err.stack).slice(0, 600)] } }
          }, [module, files, scenario, addr, signed])
          pair.push(JSON.parse(JSON.stringify(found).replaceAll(addr, 'SERVER').replaceAll(addr.split('/p2p/')[0], 'SERVER BARE').replaceAll(String(node.peerId), 'PEER')))
        } finally { await page.close(); await node.stop() }
      }
      found.push([name, scenario, pair])
      report(name, scenario, pair)
    }
  })
  return found
}
// Why we don't do what js-libp2p does. Each difference that is left ends with one of these letters.
export const classes = {
  b: 'js-libp2p is at fault or ignores its own option, and we follow the documentation or the spec',
  c: 'only seen in private fields, in parts that js-libp2p does not export, or with keys too short to be safe',
  d: 'a page cannot do it, or it would cost far more than it gives'
}
export const same = ([js, ours], member) => js.failed === undefined && ours.failed === undefined && member in js && isDeepStrictEqual(js[member], ours[member])

// What is meant to differ, and why. Anything else that differs is a failure.
const idle = 'Unset it reads Infinity, as nothing ends the stream then. js-libp2p reports 120000 and enforces no value. Ours enforces one that was set, see DEVIATIONS (b)'
const ignored = 'Honoured as documented, js-libp2p ignores it (b)'
export const reasons = {
  'Stream.inactivityTimeout': idle,
  'MessageStream.inactivityTimeout': idle,
  'StreamOptions.inactivityTimeout': idle,
  'CreateStreamOptions.inactivityTimeout': ignored,
  'CreateStreamOptions.maxReadBufferLength': ignored,
  'CreateStreamOptions.maxWriteBufferLength': ignored,
  'CreateStreamOptions.signal': ignored,
  'StreamMuxerOptions.maxMessageSize': ignored,
  'AddressManagerInit.noAnnounce': ignored,
  'PeerQuery.limit': ignored,
  'PeerQuery.offset': ignored
}

// Where two observations part: [path, js, ours]
export function parting (a, b, path = '') {
  if (a && b && typeof a === 'object' && typeof b === 'object') {
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) if (!isDeepStrictEqual(a[k], b[k])) return parting(a[k], b[k], path + '/' + k)
  }
  return [path, JSON.stringify(a), JSON.stringify(b)]
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  await observe((name, scenario, pair) => {
    const members = Object.keys({ ...pair[0], ...pair[1] })
    if (pair[0].failed || pair[1].failed) { process.exitCode = 1; return console.log(name, scenario, 'FAILED\n  js  ', pair[0].failed, '\n  ours', pair[1].failed) }
    if (process.env.SHOW) for (const side of pair) console.log(JSON.stringify(side[process.env.SHOW]))
    const differ = members.filter(m => !same(pair, m))
    console.log(name, scenario, members.length - differ.length + ' of ' + members.length + ' the same')
    const groups = new Map()
    for (const m of differ) {
      const text = parting(pair[0][m], pair[1][m]).map(x => String(x).slice(0, 500)).join('\n    ') + (reasons[m] ? '\n    meant: ' + reasons[m] : '')
      groups.set(text, [...groups.get(text) ?? [], m])
    }
    for (const [text, names] of groups) console.log('  ' + names.join(' ') + '\n    ' + text)
    if (differ.some(m => !reasons[m])) process.exitCode = 1
  })
}
