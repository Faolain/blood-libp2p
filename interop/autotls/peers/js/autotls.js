// js-libp2p with its auto-tls, against the broker and the authority that it is told of, and never another:
//   node autotls.js LISTEN CA,BROKER,DOMAIN SECONDS [THRESHOLD_SECONDS]
// NODE_EXTRA_CA_CERTS says who vouches for the CA and the broker.
import { autoTLS } from '@ipshipyard/libp2p-auto-tls'
import { http } from '@libp2p/http'
import { identify } from '@libp2p/identify'
import { keychain } from '@libp2p/keychain'
import { noise } from '@libp2p/noise'
import { ping } from '@libp2p/ping'
import { tcp } from '@libp2p/tcp'
import { webSockets } from '@libp2p/websockets'
import { yamux } from '@libp2p/yamux'
import { createLibp2p } from 'libp2p'

const [listen, forge, secs, threshold] = process.argv.slice(2)
const [acmeDirectory, forgeEndpoint, forgeDomain] = (forge ?? '').split(',')
if (!forgeDomain) throw new Error('name the authority, the broker and the domain')
const out = (event, o = {}) => console.log(JSON.stringify({ event, impl: 'js', ...o }))
const node = await createLibp2p({
  // Announced by hand, since js tells of a public address only once AutoNAT has confirmed it.
  addresses: { listen: listen.split(','), appendAnnounce: listen.split(',') },
  transports: [tcp(), webSockets()],
  connectionEncrypters: [noise()],
  streamMuxers: [yamux()],
  services: {
    autoTLS: autoTLS({ acmeDirectory, forgeEndpoint, forgeDomain, autoConfirmAddress: true, provisionDelay: 500, ...(threshold ? { renewThreshold: 1000 * Number(threshold) } : {}) }),
    http: http(), identify: identify(), keychain: keychain(), ping: ping()
  }
})
const all = () => ({ peer: node.peerId.toString(), addrs: node.getMultiaddrs().map(String) })
node.addEventListener('certificate:provision', e => { out('certificate', { until: e.detail.notAfter }); setTimeout(() => out('addresses', all()), 1500) })
node.addEventListener('certificate:renew', e => out('certificate_renewed', { until: e.detail.notAfter }))
out('listening', all())
setTimeout(() => process.exit(0), 1000 * Number(secs))
