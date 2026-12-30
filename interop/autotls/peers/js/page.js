// What the browser runs: js-libp2p dials an address over secure WebSocket and pings.
import { identify } from '@libp2p/identify'
import { noise } from '@libp2p/noise'
import { ping } from '@libp2p/ping'
import { webSockets } from '@libp2p/websockets'
import { yamux } from '@libp2p/yamux'
import { multiaddr } from '@multiformats/multiaddr'
import { createLibp2p } from 'libp2p'

window.run = async peer => {
  const node = await createLibp2p({
    transports: [webSockets()], connectionEncrypters: [noise()], streamMuxers: [yamux()], services: { identify: identify(), ping: ping() }
  })
  try {
    const c = await node.dial(multiaddr(peer), { signal: AbortSignal.timeout(15000) })
    return { ok: true, ms: await node.services.ping.ping(c.remotePeer), addr: c.remoteAddr.toString() }
  } catch (e) {
    return { ok: false, error: [e.message, ...(e.errors ?? []).map(x => x.message)].join('; ') }
  } finally { await node.stop() }
}
