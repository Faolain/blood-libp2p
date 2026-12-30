import { withPages, withPeer } from './pages.mjs'
import { circuitRelayServer } from '@libp2p/circuit-relay-v2'
import { createLibp2p, noise, yamux, webSockets, identify, ping } from './reference.js'
import assert from 'node:assert/strict'

const relay = await createLibp2p({
  addresses: { listen: ['/ip4/127.0.0.1/tcp/0/ws'] },
  transports: [webSockets()], connectionEncrypters: [noise()], streamMuxers: [yamux()],
  services: { identify: identify(), ping: ping(), relay: circuitRelayServer({ reservations: { reservationTtl: 12000 } }) }
})
try {
  await withPages(async (browser, open) => {
    const page = await open()
    const advertised = new Set()
    const record = ({ detail }) => detail.protocols.forEach(p => advertised.add(p))
    relay.addEventListener('peer:identify', record)
    await withPeer(['--transport', 'ws', '--do', 'kad'], async addr => {
      const result = await page.evaluate(async ([addr, relay]) => {
        const api = await import('/index.js')
        const gates = []
        const make = async () => api.createLibp2p({
          transports: [api.webSockets(), api.circuitRelayTransport()],
          connectionGater: { denyDialMultiaddr: () => false,
            ...Object.fromEntries(['denyInboundConnection', 'denyInboundRelayedConnection', 'denyInboundEncryptedConnection', 'denyInboundUpgradedConnection'].map(k => [k, async (...args) => { gates.push([k, ...args.map(a => String(a.remoteAddr ?? a))]); return false }])) },
          services: { identify: api.identify(), ping: api.ping(), autoNAT: api.autoNAT(), dcutr: api.dcutr(), dht: api.kadDHT({ protocol: '/interop/kad/1.0.0', allowPrivateAddresses: true }) }
        })
        const opts = { signal: AbortSignal.timeout(25000) }
        const writer = await make()
        const reader = await make()
        const seed = api.multiaddr(addr)
        try {
          await writer.listen(api.multiaddr(relay + '/p2p-circuit'))
          const reserved = Date.now()
          const circuit = writer.getMultiaddrs()[0]
          for (const node of [writer, reader]) await node.services.identify.identify(await node.dial(seed, opts), opts)
          const key = new Uint8Array([...new TextEncoder().encode('/pk/'), ...writer.peerId.toMultihash().bytes])
          const value = api.publicKeyToProtobuf(writer.peerId.publicKey)
          await writer.contentRouting.put(key, value, opts)
          const answer = await reader.contentRouting.get(key, opts)
          if (String(answer) !== String(value)) throw Error('Record mismatch')
          const cid = writer.peerId.toCID()
          await writer.contentRouting.provide(cid, opts)
          let found = false
          for await (const p of reader.contentRouting.findProviders(cid, opts)) {
            if (p.id.equals(writer.peerId) && p.multiaddrs.some(a => String(a).includes('/p2p-circuit'))) found = true
          }
          if (!found) throw Error('Provider not found by second node')
          await writer.contentRouting.cancelReprovide(cid, opts)
          // An unchanged renewal doesn't emit a new listening event. Use
          // the original address after the server's first lease has expired.
          await new Promise(resolve => setTimeout(resolve, Math.max(0, reserved + 13500 - Date.now())))
          let invoked = 0
          const blocked = () => { invoked++ }
          await writer.handle('/blocked/limited', blocked)
          await writer.handle('/blocked/count', blocked, { maxInboundStreams: 0, runOnLimitedConnection: true })
          const c = await reader.dial(circuit, opts)
          const refusal = await c.newStream('/blocked/limited', opts).then(() => null, err => err.name)
          if (refusal !== 'LimitedConnectionError') throw Error('Expected limited connection refusal')
          for (const protocol of ['/blocked/count', '/blocked/limited']) {
            try {
              const stream = await c.newStream(protocol, { ...opts, runOnLimitedConnection: true })
              await Promise.race([stream[Symbol.asyncIterator]().next(), new Promise((_, reject) => {
                opts.signal.addEventListener('abort', () => reject(opts.signal.reason), { once: true })
              })])
              throw Error('Expected remote reset')
            } catch (e) { if (e.name !== 'StreamResetError') throw e }
          }
          const order = ['denyInboundRelayedConnection', 'denyInboundConnection', 'denyInboundEncryptedConnection', 'denyInboundUpgradedConnection']
          if (String(gates.map(g => g[0])) !== String(order) || gates[0][2] !== String(reader.peerId) || !relay.endsWith(gates[0][1])) throw Error(JSON.stringify(gates))
          if (invoked) throw Error('Inbound handler was invoked')
          return [answer.length, found, Date.now() - reserved, !c.direct && c.remotePeer.equals(writer.peerId)]
        } finally { await Promise.all([writer.stop(), reader.stop()]) }
      }, [addr, String(relay.getMultiaddrs()[0])])
      relay.removeEventListener('peer:identify', record)
      for (const p of ['/libp2p/autonat/2/dial-back', '/libp2p/dcutr']) assert.ok(advertised.has(p), p)
      console.log(browser, 'pk bytes, provider, lease age ms, circuit works', result)
      assert.ok(result[0] === 36 && result[1] && result[2] > 12000 && result[3])
    }, 'js')
  })
} finally { await relay.stop() }
