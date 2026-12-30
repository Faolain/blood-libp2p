// The js side of interop/lan: one node with two DHTs, set up as the documentation of @libp2p/kad-dht shows. Arguments, commands and
// answers are those of pkg/lanlab. Only for closed networks: it takes any record.
import { createHash } from 'node:crypto'
import { writeSync } from 'node:fs'
import { networkInterfaces } from 'node:os'
import { createInterface } from 'node:readline'
import { generateKeyPairFromSeed } from '@libp2p/crypto/keys'
import { identify } from '@libp2p/identify'
import { kadDHT, removePrivateAddressesMapper, removePublicAddressesMapper } from '@libp2p/kad-dht'
import { noise } from '@libp2p/noise'
import { peerIdFromString } from '@libp2p/peer-id'
import { ping } from '@libp2p/ping'
import { tcp } from '@libp2p/tcp'
import { yamux } from '@libp2p/yamux'
import { multiaddr } from '@multiformats/multiaddr'
import { createLibp2p } from 'libp2p'
import { CID } from 'multiformats/cid'
import * as raw from 'multiformats/codecs/raw'
import { sha256 } from 'multiformats/hashes/sha2'

const [name, prefix, role, port] = process.argv.slice(2)
const text = new TextEncoder()
const say = v => writeSync(1, JSON.stringify(v) + '\n')
const records = prefix === 'ipfs' ? {} : {
  validators: { v: async () => {} },
  selectors: { v: (_, all) => all.reduce((at, x, i) => x.length > all[at].length ? i : at, 0) }
}
// Without AutoNAT, js-libp2p tells nobody of a public address unless it's named here.
const own = role === 'open' ? Object.values(networkInterfaces()).flat().filter(i => i.address.startsWith('45.')) : []
const node = await createLibp2p({
  privateKey: await generateKeyPairFromSeed('Ed25519', createHash('sha256').update(`lan-${name}`).digest()),
  nodeInfo: { userAgent: 'lab-js' },
  addresses: { listen: [`/ip4/0.0.0.0/tcp/${port}`], appendAnnounce: own.map(i => `/ip4/${i.address}/tcp/${port}`) },
  transports: [tcp()],
  connectionEncrypters: [noise()],
  streamMuxers: [yamux()],
  connectionGater: { denyDialMultiaddr: () => false },
  services: {
    identify: identify(),
    // Both DHTs ping a new peer at once. With the usual limit of one stream, the one that comes second never takes that peer in, and
    // its queries wait for as long as its table is empty.
    ping: ping({ maxOutboundStreams: 4 }),
    wide: kadDHT({ protocol: `/${prefix}/kad/1.0.0`, clientMode: role !== 'open', peerInfoMapper: removePrivateAddressesMapper, ...records }),
    lan: kadDHT({ protocol: `/${prefix}/lan/kad/1.0.0`, clientMode: false, peerInfoMapper: removePublicAddressesMapper, logPrefix: 'libp2p:lan', datastorePrefix: '/lan', metricsPrefix: 'lan', ...records })
  }
})
const cid = async t => CID.createV1(raw.code, await sha256.digest(text.encode(t)))
const contacts = all => Object.fromEntries(all.map(p => [p.id.toString(), p.multiaddrs.map(String)]))
const run = {
  dial: async (a, to) => { await node.dial(multiaddr(to)) },
  boot: async () => { await node.services.wide.refreshRoutingTable(); await node.services.lan.refreshRoutingTable() },
  tables: async a => {
    for (const net of ['wide', 'lan']) a[net] = [...node.services[net].routingTable.kb.toIterable()].map(p => p.peerId.toString())
  },
  provide: async (a, t) => { await node.contentRouting.provide(await cid(t), { signal: AbortSignal.timeout(20000) }) },
  find: async (a, t) => {
    const all = new Map()
    // One of its DHTs may fail after the other has named somebody.
    try {
      for await (const p of node.contentRouting.findProviders(await cid(t), { signal: AbortSignal.timeout(20000) })) {
        const had = all.get(p.id.toString())?.multiaddrs ?? []
        all.set(p.id.toString(), { id: p.id, multiaddrs: [...had, ...p.multiaddrs.filter(m => !had.some(x => x.equals(m)))] })
      }
    } finally { a.peers = contacts([...all.values()]) }
  },
  peer: async (a, id) => { a.peers = contacts([await node.peerRouting.findPeer(peerIdFromString(id), { signal: AbortSignal.timeout(20000) })]) },
  put: async (a, k, v) => { await node.contentRouting.put(text.encode(`/v/${k}`), text.encode(v), { signal: AbortSignal.timeout(20000) }) },
  get: async (a, k) => { a.value = new TextDecoder().decode(await node.contentRouting.get(text.encode(`/v/${k}`), { signal: AbortSignal.timeout(20000) })) }
}
process.on('unhandledRejection', e => console.error('unhandled', e))
say({ event: 'ready', id: node.peerId.toString(), addrs: node.getMultiaddrs().map(String) })
for await (const line of createInterface({ input: process.stdin })) {
  const [cmd, ...rest] = line.trim().split(/\s+/)
  const a = { cmd, ok: true }
  try { await run[cmd](a, ...rest) } catch (e) { a.ok = false; a.why = `${e.name}: ${e.message}` }
  say(a)
}
