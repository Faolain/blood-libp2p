// Each gate of a page on each transport, in both directions: one that says no, fails or never answers lets no connection through, and leaves none
// behind. guard.mjs asks the same without a browser, for WebSocket and relays.
import { networkInterfaces } from 'node:os'
import assert from 'node:assert/strict'
import { withPages, withPeer } from './pages.mjs'

const outbound = ['denyDialPeer', 'denyDialMultiaddr', 'denyOutboundConnection', 'denyOutboundEncryptedConnection', 'denyOutboundUpgradedConnection']
const inbound = ['denyInboundConnection', 'denyInboundEncryptedConnection', 'denyInboundUpgradedConnection']
const hows = ['yes', 'rejects', 'never']

async function start (relay) {
  const a = globalThis.api = await import('/index.js')
  globalThis.asked = []
  globalThis.made = { sockets: [], sessions: [], calls: [] }
  for (const [name, list] of [['WebSocket', made.sockets], ['WebTransport', made.sessions], ['RTCPeerConnection', made.calls]]) {
    if (globalThis[name]) globalThis[name] = new Proxy(globalThis[name], { construct (type, args) { const it = new type(...args); list.push(it); it.closed?.then?.(() => { it.over = true }, () => { it.over = true }); return it } })
  }
  globalThis.left = () => [made.sockets.filter(s => s.readyState < 2).length, made.sessions.filter(s => !s.over).length, made.calls.filter(c => c.signalingState !== 'closed').length]
  // Only what has to do with `about` is refused: a call also needs a connection through a relay.
  globalThis.rule = undefined
  const gate = name => async (...args) => {
    const conn = args.at(-1)
    const about = String(conn?.remoteAddr ?? conn)
    if (!rule || !rule.about.some(text => about.endsWith(text))) return false
    asked.push([name, conn?.direction, conn?.remoteAddr && args.length > 1 ? String(args[0]) : undefined])
    if (rule.name !== name) return false
    if (rule.how === 'rejects') throw Error('gater')
    return rule.how === 'yes' || new Promise(() => {})
  }
  const names = ['denyDialPeer', 'denyDialMultiaddr', 'denyOutboundConnection', 'denyOutboundEncryptedConnection', 'denyOutboundUpgradedConnection', 'denyInboundConnection', 'denyInboundEncryptedConnection', 'denyInboundUpgradedConnection']
  globalThis.node = await a.createLibp2p({
    addresses: { listen: relay ? [relay + '/p2p-circuit', '/webrtc'] : [] },
    transports: [a.webSockets(), a.webTransport(), a.webRTCDirect(), a.circuitRelayTransport(), a.webRTC({ rtcConfiguration: { iceServers: [] } })],
    connectionEncrypters: [a.noise()], streamMuxers: [a.yamux()], connectionGater: Object.fromEntries(names.map(name => [name, gate(name)])),
    connectionManager: { inboundUpgradeTimeout: 1500, inboundConnectionThreshold: 1000 }, services: { ping: a.ping(), identify: a.identify() },
    // A browser takes long to notice that the other side of a call has gone.
    connectionMonitor: { pingInterval: 500, pingTimeout: { minTimeout: 500, maxTimeout: 500 } }
  })
  globalThis.opened = []
  node.addEventListener('connection:open', ({ detail }) => opened.push(String(detail.remoteAddr)))
  globalThis.go = async (addr, ms) => {
    asked.length = 0
    try {
      const conn = await node.dial(a.multiaddr(addr), { signal: AbortSignal.timeout(ms) })
      const rtt = await node.services.ping.ping(conn.remotePeer, { signal: AbortSignal.timeout(8000) })
      return { rtt, asked: [...asked], addr: String(conn.remoteAddr) }
    } catch (err) { return { failed: err.name, asked: [...asked] } }
  }
  globalThis.part = async () => { await Promise.all(node.getConnections().map(c => c.close().catch(() => {}))) }
  for (let i = 0; relay && i < 200; i++) {
    const address = node.getMultiaddrs().map(String).find(x => x.includes('/webrtc/'))
    if (address) return address
    await new Promise(resolve => setTimeout(resolve, 50))
  }
}
const until = async (page, fn, arg, what) => { await page.waitForFunction(fn, arg, { timeout: 12000 }).catch(() => { throw Error(what) }) }

const here = Object.values(networkInterfaces()).flat().find(a => a.family === 'IPv4' && !a.internal).address
await withPages(async (browser, open) => {
  const has = await (await open()).evaluate(() => ({ WebTransport: !!globalThis.WebTransport, RTC: !!globalThis.RTCPeerConnection }))
  for (const [transport, listen, there] of [['ws', '/ip4/127.0.0.1/tcp/0/ws', true], ['webtransport', '/ip4/127.0.0.1/udp/0/quic-v1/webtransport', has.WebTransport], ['webrtc-direct', `/ip4/${here}/udp/0/webrtc-direct`, has.RTC]]) {
    if (!there) { console.log(browser, 'has no', transport); continue }
    await withPeer(['--transport', transport, '--do', 'echo', '--listen', listen], async addr => {
      const page = await open()
      await page.evaluate(start)
      const id = addr.split('/p2p/')[1]
      const about = [id, addr]
      await page.evaluate(about => { rule = { about } }, about)
      const fine = await page.evaluate(addr => go(addr, 8000), addr)
      assert.ok(fine.rtt >= 0, transport + JSON.stringify(fine))
      assert.deepEqual(fine.asked.map(([name]) => name), outbound, transport)
      assert.ok(fine.asked.slice(2).every(([, direction, peer]) => direction === 'outbound' && peer === id))
      await page.evaluate(() => part())
      await until(page, () => left().every(n => !n), undefined, transport + ': something is left of a good connection')
      for (const name of outbound) {
        for (const how of hows) {
          await page.evaluate(([about, name, how]) => { rule = { about, name, how }; opened.length = 0 }, [about, name, how])
          const got = await page.evaluate(addr => go(addr, 1500), addr)
          assert.ok(got.failed, `${transport} ${name} ${how}`)
          assert.equal(got.asked.at(-1)[0], name, `${transport} ${how}`)
          await until(page, () => left().every(n => !n) && !opened.length && !node.getConnections().length, undefined, `${transport} ${name} ${how}: something is left`)
        }
      }
      await page.evaluate(() => { rule = undefined })
      assert.ok((await page.evaluate(addr => go(addr, 8000), addr)).rtt >= 0)
      await page.close()
    })
    console.log('PASS', browser, transport)
  }
  if (!has.RTC) return
  await withPeer(['--transport', 'ws', '--do', 'relay'], async relay => {
    let [a, b] = [await open(), await open()]
    const addr = await b.evaluate(start, relay)
    await a.evaluate(start)
    const [caller, called] = [await a.evaluate(() => String(node.peerId)), await b.evaluate(() => String(node.peerId))]
    const both = [['calls', a, outbound, [called, addr, '/webrtc/p2p/' + called]], ['is called', b, inbound, ['/webrtc/p2p/' + caller]]]
    for (const [, page,, about] of both) await page.evaluate(about => { rule = { about }; asked.length = 0 }, about)
    const fine = await a.evaluate(addr => go(addr, 8000), addr)
    assert.ok(fine.rtt >= 0 && fine.addr.includes('/webrtc'), JSON.stringify(fine))
    for (const [what, page, names] of both) {
      const seen = await page.evaluate(() => asked.map(([name]) => name))
      assert.deepEqual(names.filter(name => !seen.includes(name)), [], `${what}: ${seen}`)
    }
    const quiet = what => Promise.all([a, b].map(page => until(page, () => left()[2] === 0 && !node.getConnections().some(c => c.direct && String(c.remoteAddr).includes('/webrtc')), undefined, 'a call is left ' + what)))
    for (let [what, page, names, about] of both) {
      for (const name of names) {
        // The one that is called takes only so many calls from one peer that come to nothing.
        if (page === b) {
          await a.close()
          a = await open()
          await a.evaluate(start)
          about = ['/webrtc/p2p/' + await a.evaluate(() => String(node.peerId))]
        }
        for (const how of hows) {
          await a.evaluate(() => part())
          await quiet(`before ${what} ${name} ${how}`)
          for (const p of [a, b]) await p.evaluate(() => { rule = undefined; opened.length = asked.length = 0 })
          await page.evaluate(rule => { globalThis.rule = rule }, { about, name, how })
          const got = await a.evaluate(addr => go(addr, 4000), addr)
          assert.ok(got.failed, `${what} ${name} ${how} ${JSON.stringify(got)}`)
          assert.ok(await page.evaluate(name => asked.some(([n]) => n === name), name), `${what} ${name} ${how} was not asked: ${JSON.stringify(got)} ${await page.evaluate(() => JSON.stringify([asked, opened]))}`)
          await quiet(`after ${what} ${name} ${how}`)
          assert.deepEqual(await page.evaluate(() => opened.filter(x => /\/webrtc(\/p2p\/\w+)?$/.test(x))), [], `${what} ${name} ${how}`)
        }
      }
    }
    for (const p of [a, b]) await p.evaluate(() => { rule = undefined })
    await a.evaluate(() => part())
    assert.ok((await a.evaluate(addr => go(addr, 8000), addr)).rtt >= 0)
  })
  console.log('PASS', browser, 'webrtc')
})
