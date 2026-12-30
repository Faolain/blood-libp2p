import { withPages, withPeer } from './pages.mjs'
import assert from 'node:assert/strict'

await withPages(async (browser, page) => {
  const p = await page()
  await withPeer(['--transport', 'ws', '--do', 'echo'], async addr => {
    const state = await p.evaluate(async addr => {
      const cancel = new AbortController()
      const sockets = new Set()
      const Native = WebSocket
      globalThis.WebSocket = class extends Native {
        constructor (...args) {
          super(...args)
          sockets.add(this)
          if (!cancel.signal.aborted) queueMicrotask(() => cancel.abort())
          this.addEventListener('close', () => sockets.delete(this))
        }
      }
      const { createLibp2p, webSockets, ping, multiaddr } = await import('/index.js')
      const node = await createLibp2p({ connectionGater: { denyDialMultiaddr: () => false }, transports: [webSockets()], services: { ping: ping() } })
      const opts = { signal: AbortSignal.timeout(10000) }
      const target = multiaddr(addr)
      const cancelled = await node.dial(target, { signal: cancel.signal }).then(() => false, err => err.name === 'AbortError')
      if (!cancelled || node.getDialQueue().length) throw Error('Dial not cancelled')
      const conn = await node.dial(target, opts)
      const proto = '/interop/echo/1.0.0'
      await node.handle(proto, () => {}, { maxOutboundStreams: 1 })
      const opening = conn.newStream(proto, opts)
      const denied = await conn.newStream(proto, opts).then(() => false, err => err.name === 'TooManyOutboundProtocolStreamsError')
      if (!denied) throw Error('Parallel protocol limit not enforced')
      ;(await opening).abort(Error('cancelled'))
      for (let i = 0; i < 12; i++) {
        const stream = await conn.newStream('/interop/echo/1.0.0', opts)
        if (i % 2) stream.send(new Uint8Array(196608))
        stream.abort(Error('cancelled'))
      }
      const idle = await conn.newStream(proto, opts)
      const ended = new Promise(resolve => idle.addEventListener('close', e => resolve(e.error?.name)))
      idle.inactivityTimeout = 80
      const result = await Promise.race([ended, new Promise(resolve => setTimeout(resolve, 2000))])
      if (result !== 'InactivityTimeoutError' || idle.status !== 'aborted') throw Error('Idle stream not aborted')
      const pinged = await node.services.ping.ping(conn.remotePeer, opts)
      const last = await conn.newStream('/interop/echo/1.0.0', opts)
      last.send(new Uint8Array(1048576))
      const drained = last.onDrain(opts).then(() => false, () => true)
      await node.stop()
      let refused = 0
      for (const run of [() => node.dial(target, opts), () => conn.newStream('/p', opts), () => last.send(new Uint8Array(1))]) {
        try { await run() } catch { refused++ }
      }
      for (let i = 0; sockets.size && i < 100; i++) await new Promise(resolve => setTimeout(resolve, 20))
      return [pinged >= 0, refused, await drained, sockets.size, node.getConnections().length, node.getDialQueue().length]
    }, addr)
    assert.deepEqual(state, [true, 3, true, 0, 0, 0])
    console.log(browser, 'stop PASS')
  })
})
