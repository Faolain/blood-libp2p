import { withPages, withPeer } from './pages.mjs'

// A caller on a network that lets no call through gives up again and again. Once it is on a better one, its call has to get through.
const start = ([module, relay, listen]) => import(module).then(async api => {
  globalThis.api = api
  const node = globalThis.node = await api.createLibp2p({
    addresses: { listen: listen ? [relay + '/p2p-circuit', '/webrtc'] : [] },
    transports: [api.webSockets(), api.circuitRelayTransport(), api.webRTC({ rtcConfiguration: { iceServers: [] } })],
    connectionEncrypters: [api.noise()], streamMuxers: [api.yamux()], connectionGater: { denyDialMultiaddr: () => false },
    services: { ping: api.ping(), identify: api.identify() }
  })
  for (let i = 0; listen && i < 200; i++) {
    const address = node.getMultiaddrs().map(String).find(a => a.includes('/webrtc/'))
    if (address) return address
    await new Promise(resolve => setTimeout(resolve, 50))
  }
})
const times = Number(process.env.TIMES ?? 12)
const limit = Number(process.env.LIMIT ?? 4000)
await withPages(async (browser, open) => {
  await Promise.all([['/index.js', '/index.js'], ['/index.js', '/reference.js'], ['/reference.js', '/index.js'], ['/reference.js', '/reference.js']].map(([caller, called]) => withPeer(['--transport', 'ws', '--do', 'relay'], async relay => {
    const [a, b] = [await open(), await open()]
    // Without candidates neither side can reach the other.
    await a.evaluate(() => {
      const add = RTCPeerConnection.prototype.addIceCandidate
      RTCPeerConnection.prototype.addIceCandidate = function (...args) { return globalThis.cut ? Promise.resolve() : add.apply(this, args) }
      const set = RTCPeerConnection.prototype.setRemoteDescription
      RTCPeerConnection.prototype.setRemoteDescription = function (d) { return set.call(this, globalThis.cut ? { type: d.type, sdp: d.sdp.replace(/a=ice-pwd:.*/g, 'a=ice-pwd:' + 'x'.repeat(24)) } : d) }
    })
    const addr = await b.evaluate(start, [called, relay, true])
    await a.evaluate(start, [caller, relay, false])
    const dial = ms => a.evaluate(async ([addr, ms]) => {
      const begin = performance.now()
      try {
        const conn = await node.dial(api.multiaddr(addr), { signal: AbortSignal.timeout(ms) })
        await node.services.ping.ping(conn.remotePeer, { signal: AbortSignal.timeout(3000) })
        return 'ok ' + Math.round(performance.now() - begin)
      } catch (err) { return err.name + ' ' + Math.round(performance.now() - begin) }
    }, [addr, ms])
    await a.evaluate(() => { globalThis.cut = true })
    const lost = []
    for (let i = 0; i < times; i++) lost.push(await dial(limit))
    await a.evaluate(() => { globalThis.cut = false })
    const then = [await dial(10000)]
    if (!then[0].startsWith('ok')) then.push(await dial(10000))
    const ok = then[0].startsWith('ok')
    if (!ok) process.exitCode = 1
    console.log(ok ? 'PASS' : 'FAIL', browser, caller, '->', called, '| given up:', lost.join(', '), '| then:', then.join(', '))
  })))
})
