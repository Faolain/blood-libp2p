// WebRTC test peer: ping, and an echo that relies on half-closing. `--transport webrtc` meets the other peer
// over a relay on TCP.
import { writeSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { parseArgs } from 'node:util'
import { generateKeyPairFromSeed } from '@libp2p/crypto/keys'
import { ping } from '@libp2p/ping'
import { identify } from '@libp2p/identify'
import { circuitRelayTransport } from '@libp2p/circuit-relay-v2'
import { noise } from '@libp2p/noise'
import { tcp } from '@libp2p/tcp'
import { webRTC, webRTCDirect } from '@libp2p/webrtc'
import { yamux } from '@libp2p/yamux'
import { multiaddr } from '@multiformats/multiaddr'
import { createLibp2p } from 'libp2p'
import { runPerf, servePerf } from './perf.js'

const emit = (event, fields = {}) => writeSync(1, JSON.stringify({ event, impl: 'js', ...fields }) + '\n')
const fail = (stage, err) => {
  emit('error', { stage, message: [err?.message ?? String(err), ...(err?.errors ?? []).map(e => e.message)].join('; ') })
  process.exit(1)
}
const string = d => ({ type: 'string', default: d })
const { values: a } = parseArgs({
  options: {
    mode: string('listen'), do: string('ping'), transport: string('webrtc-direct'), seed: string('00'.repeat(32)),
    listen: string('/ip4/127.0.0.1/udp/0/webrtc-direct'), peer: string(''), count: string('3'), bytes: string('100000'),
    timeout: string('30'), version: string(''), every: string('0'),
    relay: string(''), stun: string(''), turn: string(''),
    bench: string('upload'), streams: string('1'), security: string('noise'), private: string('')
  }
})
const dialing = a.mode === 'dial'
const relayed = a.transport === 'webrtc'
setTimeout(() => dialing ? fail('timeout', `${a.do} did not finish`) : process.exit(0), Number(a.timeout) * 1000)
process.on('SIGTERM', () => process.exit(0))
process.on('unhandledRejection', e => fail('unhandled', e))
// Nobody by default, where js would ask public STUN servers. `--turn` is USER:PASSWORD@IP:PORT.
const account = /^([^:]*):(.*)@([^@]*)$/.exec(a.turn)
const iceServers = [
  ...(a.stun === '' ? [] : [{ urls: `stun:${a.stun}` }]),
  ...(account == null ? [] : [{ urls: `turn:${account[3]}`, username: account[1], credential: account[2] }])
]
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

const readAll = async s => {
  const parts = []
  for await (const b of s) parts.push(b.subarray())
  return Buffer.concat(parts)
}
const sendAll = async (s, data) => {
  for (let i = 0; i < data.length; i += 16000) {
    if (!s.send(data.subarray(i, i + 16000))) await new Promise(resolve => s.addEventListener('drain', resolve, { once: true }))
  }
}
const pingOn = async conn => {
  const s = await conn.newStream('/ipfs/ping/1.0.0')
  const data = randomBytes(32)
  const start = performance.now()
  const reading = readAll(s)
  await sendAll(s, data)
  await s.close()
  if (!(await reading).equals(data)) throw new Error('wrong answer')
  return performance.now() - start
}
const echo = wait => async s => {
  try {
    const b = await readAll(s)
    await sleep(wait)
    await sendAll(s, b)
    await s.close()
  } catch (e) { emit('echo-fault', { message: e.message }) }
}

const node = await createLibp2p({
  start: false,
  privateKey: await generateKeyPairFromSeed('Ed25519', Buffer.from(a.seed, 'hex')),
  addresses: { listen: dialing ? [] : relayed ? [`${a.relay}/p2p-circuit`, '/webrtc'] : [a.listen] },
  ...(relayed
    ? {
        transports: [tcp(), circuitRelayTransport(), webRTC({ rtcConfiguration: { iceServers } })],
        connectionEncrypters: [noise()],
        streamMuxers: [yamux()]
      }
    : { transports: [webRTCDirect(a.version === '' ? {} : { dialerVersion: Number(a.version) })] }),
  // More than a few new connections a second, for `--do perf`
  ...(a.do === 'perf' ? { connectionManager: { inboundConnectionThreshold: 1e9 } } : {}),
  connectionGater: { denyDialMultiaddr: () => false },
  services: { ping: ping(), identify: identify() }
}).catch(e => fail('start', e))
node.addEventListener('connection:open', ({ detail: c }) => emit('connected', { peer: c.remotePeer.toString(), direction: c.direction, addr: c.remoteAddr.toString() }))
node.addEventListener('connection:close', ({ detail: c }) => emit('closed', { peer: c.remotePeer.toString() }))
await node.handle('/interop/echo/1.0.0', echo(0))
await node.handle('/interop/slow-echo/1.0.0', echo(2500))
await servePerf(node)
await node.start()
const own = () => node.getMultiaddrs().filter(m => !relayed || m.toString().includes('/webrtc/'))
if (!dialing) {
  while (own().length === 0) await sleep(50)
  for (const m of own()) emit('listening', { peer: node.peerId.toString(), addr: m.toString() })
} else {
  const conn = await node.dial(multiaddr(a.peer)).catch(e => fail('dial', e))
  if (a.do === 'perf') await runPerf(node, conn, multiaddr(a.peer), { bench: a.bench, count: Number(a.count), size: Number(a.bytes), emit }).catch(e => fail('perf', e))
  else for (let i = 0; i < Number(a.count); i++) {
    if (a.do === 'ping') {
      if (i > 0) await sleep(Number(a.every))
      // The ping service would pick a connection by itself, and there is the relayed one too.
      const rtt = await (relayed ? pingOn(conn) : node.services.ping.ping(conn.remotePeer)).catch(e => fail('ping', e))
      emit('ping', { peer: conn.remotePeer.toString(), rtt_us: Math.round(rtt * 1000) })
      continue
    }
    try {
      const s = await conn.newStream(`/interop/${a.do}/1.0.0`)
      const data = randomBytes(Number(a.bytes))
      const reading = readAll(s)
      await sendAll(s, data)
      await s.close()
      const got = await reading
      if (!got.equals(data)) fail('compare', `got ${got.length} of ${data.length} bytes`)
      emit('echo', { bytes: got.length })
    } catch (e) { fail('echo', e) }
  }
  emit('done')
  await node.stop()
  process.exit(0)
}
