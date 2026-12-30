// js-libp2p behind a home router, with upnp-nat: prints its addresses whenever they change.
import { createLibp2p } from 'libp2p'
import { tcp } from '@libp2p/tcp'
import { noise } from '@chainsafe/libp2p-noise'
import { yamux } from '@chainsafe/libp2p-yamux'
import { identify } from '@libp2p/identify'
import { ping } from '@libp2p/ping'
import { uPnPNAT } from '@libp2p/upnp-nat'
const node = await createLibp2p({ addresses: { listen: process.argv[2].split(',') }, transports: [tcp()], connectionEncrypters: [noise()], streamMuxers: [yamux()],
  services: { identify: identify(), ping: ping(), upnpNAT: uPnPNAT({ autoConfirmAddress: true }) } })
const start = Date.now(); let said = ''
console.log('peer', node.peerId.toString())
const t = setInterval(() => { const now = node.getMultiaddrs().map(String).sort().join(' '); if (now !== said) { console.log(((Date.now() - start) / 1000).toFixed(1), now); said = now } }, 100)
process.on('SIGTERM', async () => { clearInterval(t); await node.stop(); console.log('closed'); process.exit(0) })
