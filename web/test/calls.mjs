// Our page calls js-libp2p in Node, native Blood and another page of ours over /webrtc, and is called by them. Each call echoes 2 MB on one stream,
// which is more than the 256 KiB that the first credit allows. js knows no credit and may neither get any nor be waited for; the other two
// have to use it in both directions. PEERS picks from js,blood,page.
import { withPages } from './pages.mjs'
import { watchChannels } from './channels.mjs'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { createInterface } from 'node:readline'

const size = 2_000_000
const commands = { blood: ['./interop/peers/blood/peer.sh', '--private', '1'], js: [process.execPath, 'interop/webrtc/js/peer.js'] }
function run (impl, seed, args) {
  const [file, ...first] = commands[impl]
  const child = spawn(file, [...first, '--timeout', '60', '--seed', seed.repeat(32), ...args], { stdio: ['ignore', 'pipe', 'inherit'] })
  const events = []
  const waiting = new Set()
  createInterface({ input: child.stdout }).on('line', line => { events.push(JSON.parse(line)); for (const check of waiting) check() })
  const ended = once(child, 'close')
  return {
    ended: ended.then(() => events),
    // The first event that fits
    find: fits => new Promise((resolve, reject) => {
      const check = () => { const found = events.find(fits); if (found) { waiting.delete(check); resolve(found) } }
      waiting.add(check)
      check()
      ended.then(() => reject(Error('It ended: ' + JSON.stringify(events.at(-1)))))
    }),
    async stop () { child.kill(); await ended }
  }
}
async function freePort () {
  const server = createServer().listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address()
  server.close()
  await once(server, 'close')
  return port
}
// js in Node comes over TCP, and pages over WebSocket.
async function startRelay () {
  const [tcp, ws] = [`/ip4/127.0.0.1/tcp/${await freePort()}`, `/ip4/127.0.0.1/tcp/${await freePort()}/ws`]
  const relay = run('blood', 'aa', ['--transport', 'tcp', '--do', 'relay', '--listen', tcp + ',' + ws])
  const { peer } = await relay.find(e => e.event === 'listening' && e.addr.includes(ws))
  return { ...relay, tcp: `${tcp}/p2p/${peer}`, ws: `${ws}/p2p/${peer}` }
}

// In the page. With `relay` it listens there and answers its address.
async function open (relay) {
  const { createLibp2p, webSockets, circuitRelayTransport, webRTC, noise, yamux, identify } = await import('/index.js')
  const node = globalThis.node = await createLibp2p({
    addresses: { listen: relay ? [relay + '/p2p-circuit', '/webrtc'] : [] },
    transports: [webSockets(), circuitRelayTransport(), webRTC({ rtcConfiguration: { iceServers: [] } })],
    connectionEncrypters: [noise()], streamMuxers: [yamux()], connectionGater: { denyDialMultiaddr: () => false }, services: { identify: identify() }
  })
  globalThis.all = async stream => {
    const parts = []
    for await (const part of stream) parts.push(part.subarray())
    return new Uint8Array(await new Blob(parts).arrayBuffer())
  }
  globalThis.give = async (stream, data) => {
    for (let i = 0; i < data.length; i += 65536) if (!stream.send(data.subarray(i, i + 65536))) await stream.onDrain()
    await stream.close()
  }
  await node.handle('/interop/echo/1.0.0', async stream => give(stream, await all(stream)))
  for (let i = 0; relay && i < 200; i++) {
    const address = node.getMultiaddrs().map(String).find(a => a.includes('/webrtc/'))
    if (address) return address
    await new Promise(resolve => setTimeout(resolve, 50))
  }
}
async function echo ([address, size]) {
  const { multiaddr } = await import('/index.js')
  const signal = AbortSignal.timeout(20000)
  const late = new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(Error('Too late'))))
  const conn = await node.dial(multiaddr(address), { signal })
  const stream = await conn.newStream('/interop/echo/1.0.0', { signal })
  const data = Uint8Array.from({ length: size }, (_, i) => i * 7 >> 3)
  const back = await Promise.race([Promise.all([all(stream), give(stream, data)]), late])
  return conn.direct && back[0].length === size && back[0].every((b, i) => b === data[i])
}

const from = (relay, address) => address.replace(/^.*?(?=\/p2p-circuit)/, relay)
const scenarios = {
  async called ({ impl, relay, page }) {
    const peer = run(impl, '11', ['--mode', 'listen', '--transport', 'webrtc', '--do', 'echo', '--relay', impl === 'js' ? relay.tcp : relay.ws])
    try {
      const { addr } = await peer.find(e => e.event === 'listening' && e.addr.includes('/webrtc/'))
      await page.evaluate(open)
      return await page.evaluate(echo, [from(relay.ws, addr), size])
    } finally { await peer.stop() }
  },
  async calls ({ impl, relay, page }) {
    const address = await page.evaluate(open, relay.ws)
    const peer = run(impl, '22', ['--mode', 'dial', '--transport', 'webrtc', '--do', 'echo', '--count', '1', '--bytes', String(size), '--timeout', '20', '--peer', from(impl === 'js' ? relay.tcp : relay.ws, address)])
    const events = await peer.ended
    if (!events.some(e => e.event === 'echo' && e.bytes === size)) throw Error(JSON.stringify(events.at(-1)))
    return true
  },
  async page ({ relay, page, other }) {
    const address = await other.evaluate(open, relay.ws)
    await page.evaluate(open)
    return page.evaluate(echo, [from(relay.ws, address), size])
  }
}

let failed = 0
await withPages(async (browser, newPage) => {
  for (const impl of (process.env.PEERS ?? 'js,blood,page').split(',')) for (const way of impl === 'page' ? ['page'] : ['called', 'calls']) {
    const relay = await startRelay()
    const pages = [await newPage(browser, watchChannels), ...impl === 'page' ? [await newPage(browser, watchChannels)] : []]
    let seen, error
    try {
      seen = await scenarios[way]({ impl, relay, page: pages[0], other: pages[1] })
    } catch (err) { error = err.message.split('\n')[0] }
    // Whether the peer raised our credit, and we the peer's
    const credit = await Promise.all(pages.map(p => p.evaluate(() => credits())))
    const wanted = impl !== 'js'
    const ok = seen === true && credit.flat().every(x => x === wanted)
    if (!ok) failed++
    console.log(ok ? 'PASS' : 'FAIL', browser, impl, way === 'page' ? '' : way, 'credit', JSON.stringify(credit), error ?? '')
    await Promise.all([...pages.map(p => p.close()), relay.stop()])
  }
})
assert.equal(failed, 0)
