import { withPages, withPeer } from './pages.mjs'
import assert from 'node:assert/strict'

await withPages(async (browser, open) => {
  const page = await open()
  const client = browser === 'chrome' && await page.context().newCDPSession(page)
  await withPeer(['--transport', 'ws', '--do', 'echo'], async addr => {
    await page.evaluate(async addr => {
      const api = await import('/index.js')
      const target = api.multiaddr(addr)
      const memories = []
      let sockets = 0
      WebAssembly.Instance = new Proxy(WebAssembly.Instance, {
        construct (type, args) {
          const instance = new type(...args)
          memories.push(new WeakRef(instance.exports.memory))
          return instance
        }
      })
      globalThis.WebSocket = class extends WebSocket {
        constructor (...args) {
          super(...args)
          sockets++
          this.addEventListener('close', () => { sockets-- })
        }
      }
      const node = await api.createLibp2p({ start: false, connectionGater: { denyDialMultiaddr: () => false },
        transports: [api.webSockets()], services: { ping: api.ping() } })
      globalThis.cycles = async count => {
        for (let i = 0; i < count; i++) {
          await node.start()
          const ms = await node.services.ping.ping(target, { signal: AbortSignal.timeout(5000) })
          if (!(ms >= 0)) throw Error('No ping')
          await node.stop()
          if (node.getConnections().length || node.getDialQueue().length) throw Error('Retained connection')
        }
        for (let i = 0; sockets && i < 100; i++) await new Promise(resolve => setTimeout(resolve, 20))
        if (sockets) throw Error('Retained WebSocket')
      }
      globalThis.retained = () => memories.filter(m => m.deref()).length
      globalThis.exhaust = async () => {
        const observed = []
        node.addEventListener('error', e => observed.push(e.detail.name))
        await node.start()
        const conn = await node.dial(target, { signal: AbortSignal.timeout(5000) })
        const memory = memories.at(-1).deref()
        const stopped = new Promise(resolve => node.addEventListener('stop', resolve, { once: true }))
        const ping = node.services.ping.ping(conn.remotePeer).catch(e => e.name)
        memory.grow(4096 - memory.buffer.byteLength / 65536)
        try { memory.grow(1); throw Error('Exceeded 256 MiB') } catch (err) { if (!(err instanceof RangeError)) throw err }
        const reason = await ping
        await stopped
        await cycles(1)
        return [reason, observed, node.status]
      }
    }, addr)
    for (const n of [10, 40, 50]) {
      await page.evaluate(count => cycles(count), n)
      if (client) {
        await client.send('HeapProfiler.collectGarbage')
        const { usedSize } = await client.send('Runtime.getHeapUsage')
        const live = await page.evaluate(() => retained())
        console.log(browser, n, 'more start/ping/stop, live reactor memories', live, 'heap', usedSize)
        assert.equal(live, 0)
      }
    }
    assert.deepEqual(await page.evaluate(() => exhaust()), ['WasmMemoryError', ['WasmMemoryError'], 'stopped'])
    console.log(browser, '100 restarts, cap, error and recovery PASS')
  })
})
