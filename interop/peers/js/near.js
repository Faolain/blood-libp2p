// near.js -dial ADDR: dials one address over secure WebSocket and pings. NODE_EXTRA_CA_CERTS names the authority to trust.
// For interop/autotls.
import { identify } from '@libp2p/identify'
import { noise } from '@libp2p/noise'
import { ping } from '@libp2p/ping'
import { webSockets } from '@libp2p/websockets'
import { yamux } from '@libp2p/yamux'
import { multiaddr } from '@multiformats/multiaddr'
import { createLibp2p } from 'libp2p'

const emit = (event, fields) => console.log(JSON.stringify({ event, impl: 'js', ...fields }))
const node = await createLibp2p({
  transports: [webSockets()],
  connectionEncrypters: [noise()],
  streamMuxers: [yamux()],
  connectionGater: { denyDialMultiaddr: () => false },
  services: { identify: identify(), ping: ping() }
})
try {
  const to = multiaddr(process.argv[process.argv.indexOf('-dial') + 1])
  const ms = await node.services.ping.ping(to, { signal: AbortSignal.timeout(12000) })
  emit('ping', { rtt_us: Math.round(ms * 1000) })
  process.exit(0)
} catch (err) {
  emit('error', { message: [err.message, ...(err.errors ?? []).map(e => e.message)].join('; ') })
  process.exit(1)
}
