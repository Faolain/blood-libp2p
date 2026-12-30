import { withPages, withPeer } from './pages.mjs'
import { trace } from './trace.mjs'
import assert from 'node:assert/strict'

async function start (page, implementation, relay) {
  return page.evaluate(async ([implementation, relay]) => {
    const api = await import('/' + implementation + '.js')
    const { createLibp2p, webSockets, circuitRelayTransport, webRTC, noise, yamux, ping, identify } = api
    const node = globalThis.node = await createLibp2p({
      addresses: { listen: relay ? [relay + '/p2p-circuit', '/webrtc'] : [] },
      transports: [webSockets(), circuitRelayTransport(), webRTC({ rtcConfiguration: { iceServers: [] } })],
      connectionEncrypters: [noise()], streamMuxers: [yamux()],
      connectionGater: { denyDialMultiaddr: () => false },
      services: { ping: ping(), identify: identify(), fetch: api.fetch() }
    })
    globalThis.identified = []
    node.addEventListener('peer:identify', e => identified.push(e.detail.connection))
    node.addEventListener('connection:open', e => console.log('open', String(e.detail.remoteAddr)))
    if (!relay) return
    node.services.fetch.registerLookupFunction('/hello/', key => new TextEncoder().encode('reply:' + new TextDecoder().decode(key)))
    for (let i = 0; i < 120; i++) {
      const address = node.getMultiaddrs().map(String).find(a => a.includes('/webrtc/'))
      if (address) return address
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    throw Error('No WebRTC address ' + node.getMultiaddrs())
  }, [implementation, relay])
}

// What WebKit does under load: the peer's first streams come before the page hears that it is connected. They must not be lost.
// The first is Identify, and without it no topology of the peer hears of us: no bitswap, no pubsub.
function late () {
  globalThis.RTCPeerConnection = class extends RTCPeerConnection {
    set onconnectionstatechange (told) { this.addEventListener('connectionstatechange', () => setTimeout(told, 300)) }
  }
}

const rounds = Number(process.env.ROUNDS ?? 1)
if (!Number.isSafeInteger(rounds) || rounds < 1) throw Error('Invalid ROUNDS')
const fetches = Number(process.env.FETCHES ?? 1)
if (!Number.isSafeInteger(fetches) || fetches < 1) throw Error('Invalid FETCHES')
const totals = new Map()
async function dump (a, b) {
  for (const [name, page] of [['caller', a], ['answerer', b]]) {
    console.error(name, await page.evaluate(() => globalThis.trace.join('\n')).catch(String))
  }
}
await withPages(async (browser, page) => {
  const peers = ['index', 'reference']
  for (let round = 1; round <= rounds; round++) for (const dest of (process.env.DESTINATIONS ?? browser).split(',')) for (const sender of [...peers, 'late']) for (const receiver of peers) {
    if (process.env.OURS_ONLY && sender === 'reference' && receiver === 'reference') continue
    if (sender === 'late' && receiver === 'reference') continue
    if (process.env.PAIR && process.env.PAIR !== sender + '-' + receiver) continue
    const id = browser + ' ' + sender + ' -> ' + dest + ' ' + receiver
    const count = totals.get(id) ?? { runs: 0, failed: 0 }
    totals.set(id, count)
    count.runs++
    const a = await page()
    const b = await page(dest)
    try {
      if (process.env.TRACE) await Promise.all([a.evaluate(trace), b.evaluate(trace)])
      if (sender === 'late') await a.evaluate(late)
      await withPeer(['--transport', 'ws', '--do', 'relay'], async relay => {
        const test = async () => {
          const addr = await start(b, receiver, relay)
          await start(a, sender === 'late' ? 'index' : sender)
          const passed = await a.evaluate(async ([addr, sender, fetches]) => {
            const { multiaddr } = await import('/' + sender + '.js')
            const opts = { signal: AbortSignal.timeout(15000) }
            const conn = await node.dial(multiaddr(addr), opts)
            if (!conn.direct) throw Error('Relayed connection')
            const stream = await conn.newStream('/ipfs/ping/1.0.0', opts)
            const ping = crypto.getRandomValues(new Uint8Array(32))
            stream.pause()
            stream.send(ping)
            await new Promise(resolve => setTimeout(resolve, 125))
            stream.resume()
            const { value } = await stream[Symbol.asyncIterator]().next()
            await stream.close(opts)
            for (let i = 0; i < fetches; i++) {
              const reply = await node.services.fetch.fetch(conn.remotePeer, new TextEncoder().encode('/hello/browser'), opts)
              if (new TextDecoder().decode(reply) !== 'reply:/hello/browser') throw Error('Fetch mismatch')
            }
            return String(value?.subarray()) === String(ping) && String(conn.remotePeer) === addr.split('/').at(-1)
          }, [addr, sender === 'late' ? 'index' : sender, fetches])
          if (sender === 'late') await b.waitForFunction(() => identified.some(c => c.direct), null, { timeout: 4000 })
          return passed
        }
        let timer
        try {
          assert.equal(await Promise.race([test(), new Promise((_, reject) => {
            timer = setTimeout(() => reject(Error('Timeout')), 24000)
          })]), true)
        } finally { clearTimeout(timer) }
      })
      if (process.env.TRACE === 'all') await dump(a, b)
      console.log('PASS', id, round)
    } catch (err) {
      count.failed++
      process.exitCode = 1
      console.error('FAIL', id, round, err.message.slice(0, 320))
      if (process.env.TRACE) await dump(a, b)
    } finally { await Promise.all([a.close(), b.close()]) }
  }
})
if (!totals.size) throw Error('No relay pairings selected')
for (const [id, { failed, runs }] of totals) console.log('SUMMARY', id, failed + '/' + runs)
