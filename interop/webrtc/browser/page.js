// js-libp2p's browser build, bundled for a page: `run` does one dial and answers with what happened, `wait`
// takes a slot at a relay and answers with the address on which others can call this page.
import { generateKeyPairFromSeed } from '@libp2p/crypto/keys'
import { identify } from '@libp2p/identify'
import { ping } from '@libp2p/ping'
import { circuitRelayTransport } from '@libp2p/circuit-relay-v2'
import { noise } from '@libp2p/noise'
import { webRTC, webRTCDirect } from '@libp2p/webrtc'
import { webSockets } from '@libp2p/websockets'
import { yamux } from '@libp2p/yamux'
import { multiaddr } from '@multiformats/multiaddr'
import { createLibp2p } from 'libp2p'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i])
const join = parts => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  parts.reduce((at, p) => { out.set(p, at); return at + p.length }, 0)
  return out
}
const random = n => {
  const out = new Uint8Array(n)
  for (let i = 0; i < n; i += 65536) crypto.getRandomValues(out.subarray(i, i + 65536))
  return out
}

const collect = async s => {
  const parts = []
  for await (const b of s) parts.push(b.subarray().slice())
  return join(parts)
}
const send = async (s, data) => {
  for (let at = 0; at < data.length; at += 16000) {
    if (!s.send(data.subarray(at, at + 16000))) await new Promise(resolve => s.addEventListener('drain', resolve, { once: true }))
  }
}
const ask = async (conn, protocol, bytes) => {
  const s = await conn.newStream(protocol)
  const data = random(bytes)
  const reading = collect(s)
  await send(s, data)
  await s.close()
  const got = await reading
  if (!same(got, data)) throw new Error(`got ${got.length} of ${bytes} bytes`)
}
// With a relay, the peers meet there over WebSocket.
// A TURN server is USER:PASSWORD@IP:PORT, with /tcp or /tls/NAME behind it for the way there. Several have commas between.
const relay = text => {
  const [, username, credential, ip, port, way = '', name] = /^([^:]*):(.*)@([^@]*):(\d+)(\/tcp|\/tls\/(.*))?$/.exec(text)
  const urls = name != null ? `turns:${name}:${port}?transport=tcp` : `turn:${ip}:${port}${way === '/tcp' ? '?transport=tcp' : ''}`
  return { urls, username, credential }
}
const servers = (stun, turn) => [...(stun ? [{ urls: `stun:${stun}` }] : []), ...(turn ? turn.split(',').map(relay) : [])]
const over = (stun, turn) => ({
  transports: [webSockets(), circuitRelayTransport(), webRTC({ rtcConfiguration: { iceServers: servers(stun, turn) } })],
  connectionEncrypters: [noise()],
  streamMuxers: [yamux()]
})

window.wait = async ({ relay, stun, turn }) => {
  const node = window.node = await createLibp2p({
    privateKey: await generateKeyPairFromSeed('Ed25519', new Uint8Array(32).fill(0x11)),
    addresses: { listen: [`${relay}/p2p-circuit`, '/webrtc'] },
    ...over(stun, turn),
    connectionGater: { denyDialMultiaddr: () => false },
    services: { ping: ping(), identify: identify() }
  })
  for (const [task, pause] of [['echo', 0], ['slow-echo', 2500]]) {
    await node.handle(`/interop/${task}/1.0.0`, async s => {
      const got = await collect(s)
      await sleep(pause)
      await send(s, got)
      await s.close()
    })
  }
  for (;;) {
    const at = node.getMultiaddrs().map(String).find(x => x.includes('/webrtc/'))
    if (at != null) return at
    await sleep(50)
  }
}

window.run = async ({ peer, task, count, bytes, every, version, stun, turn }) => {
  const done = []
  const relayed = peer.includes('/p2p-circuit')
  const node = await createLibp2p({
    privateKey: await generateKeyPairFromSeed('Ed25519', new Uint8Array(32).fill(0x22)),
    ...(relayed ? over(stun, turn) : { transports: [webRTCDirect(version === 0 ? {} : { dialerVersion: version })] }),
    connectionGater: { denyDialMultiaddr: () => false },
    services: { ping: ping(), identify: identify() }
  })
  try {
    const start = performance.now()
    const conn = await node.dial(multiaddr(peer), { signal: AbortSignal.timeout(20000) })
    const connect_ms = Math.round(performance.now() - start)
    if (relayed && conn.limits != null) throw new Error('this is the relayed connection')
    done.push('connected')
    for (let i = 0; i < count; i++) {
      if (i > 0) await sleep(every)
      if (task === 'ping' && !relayed) await node.services.ping.ping(conn.remotePeer)
      else await ask(conn, task === 'ping' ? '/ipfs/ping/1.0.0' : `/interop/${task}/1.0.0`, task === 'ping' ? 32 : bytes)
      done.push(task)
    }
    return { ok: true, rounds: done.length - 1, connect_ms }
  } catch (e) {
    return { ok: false, after: done, error: [e.message, ...(e.errors ?? []).map(x => x.message)].join('; ') }
  } finally {
    await node.stop()
  }
}
