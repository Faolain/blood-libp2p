import { withPages, withPeer } from './pages.mjs'
import assert from 'node:assert/strict'
import { once } from 'node:events'

await withPages(async (name, open) => {
  const page = await open()
  for (const task of ['fetch', 'gossipsub', 'kad']) {
    await withPeer(['--transport', 'ws', '--do', task, '--key', '/interop/item', '--value', 'response', '--message', 'hello'], async (addr, lines) => {
      const received = task === 'gossipsub' && new Promise(resolve => {
        lines.on('line', line => {
          const msg = JSON.parse(line)
          if (msg.event === 'message') resolve(msg.data)
        })
      })
      const result = await page.evaluate(async ([addr, task]) => {
        const api = await import('/index.js')
        const node = await api.createLibp2p({
          connectionGater: { denyDialMultiaddr: () => false },
          transports: [api.webSockets()],
          services: { identify: api.identify(), ping: api.ping(), fetch: api.fetch(), pubsub: api.gossipsub(),
            dht: api.kadDHT({ protocol: '/interop/kad/1.0.0', allowPrivateAddresses: true }) }
        })
        const opts = { signal: AbortSignal.timeout(12000) }
        const enc = value => new TextEncoder().encode(value)
        const dec = value => new TextDecoder().decode(value)
        try {
          const c = await node.dial(api.multiaddr(addr), opts)
          await node.services.identify.identify(c, opts)
          const { pubsub, fetch } = node.services
          if (task === 'fetch') {
            const found = await fetch.fetch(c.remotePeer, enc('/interop/item'), opts)
            const missing = await fetch.fetch(c.remotePeer, enc('/interop/other'), opts)
            return dec(found) === 'response' && missing == null
          }
          if (task === 'gossipsub') {
            const incoming = new Promise((resolve, reject) => {
              opts.signal.addEventListener('abort', () => reject(opts.signal.reason))
              pubsub.addEventListener('message', ({ detail }) => resolve(detail))
            })
            pubsub.subscribe('interop')
            const msg = await incoming
            const result = await pubsub.publish('interop', enc('world'))
            await new Promise(resolve => setTimeout(resolve, 200))
            return msg.topic === 'interop' && dec(msg.data) === 'hello' && msg.from.equals(c.remotePeer) && result.recipients.some(p => p.equals(c.remotePeer))
          }
          const key = node.peerId.toMultihash().bytes
          let final = false
          for await (const event of node.services.dht.getClosestPeers(key, opts)) {
            if (event.name === 'FINAL_PEER' && event.peer.id.equals(c.remotePeer)) final = true
          }
          if (!final) throw Error('No final DHT event')
          for await (const p of node.peerRouting.getClosestPeers(node.peerId.toMultihash().bytes, opts)) {
            if (p.id.equals(c.remotePeer)) return true
          }
          return false
        } finally { await node.stop() }
      }, [addr, task])
      assert.equal(result, true, task)
      if (received) assert.equal(await Promise.race([received, once(AbortSignal.timeout(3000), 'abort')]), 'world')
      console.log(name, task, 'PASS')
    }, 'js')
  }
})
