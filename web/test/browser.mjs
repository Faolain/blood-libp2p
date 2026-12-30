import { chromium, firefox, webkit } from 'playwright'
import { spawn } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import assert from 'node:assert/strict'

const server = createServer(async (req, res) => {
  if (req.url === '/') return res.end('<!doctype html><title>interop</title>')
  try {
    if (!/^\/[\w.-]+\.(?:js|wasm)$/.test(req.url)) throw Error()
    const data = await readFile(new URL('..' + req.url, import.meta.url))
    res.setHeader('Content-Type', req.url.endsWith('.js') ? 'text/javascript' : 'application/wasm')
    res.end(data)
  } catch { res.writeHead(404).end() }
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
async function run (page, impl) {
  const transport = process.env.TRANSPORT || 'ws'
  const goWT = transport === 'webtransport' && impl === 'go'
  const direct = transport === 'webrtc-direct' && ['go', 'rust'].includes(impl)
  const jsRTC = transport === 'webrtc-direct' && impl === 'js'
  const bind = process.env.RTC_IP && transport === 'webrtc-direct' ? ['--listen', '/ip4/' + process.env.RTC_IP + '/udp/0/webrtc-direct'] : []
  const peer = spawn(jsRTC ? process.execPath : direct ? './interop/webrtc/' + (impl === 'go' ? 'go/peer' : 'rust/target/release/peer') : goWT ? './interop/peers/go/bin/webtransport' : './interop/peers/' + impl + '/peer.sh',
    jsRTC ? ['interop/webrtc/js/peer.js', ...bind] : direct ? bind : goWT ? ['listen', '127.0.0.1', '0', '30'] : ['--transport', transport, ...bind], {
    env: { PATH: process.env.PATH, NODE_ENV: 'production' }, stdio: ['ignore', 'pipe', 'inherit']
  })
  try {
    const lines = createInterface({ input: peer.stdout })
    const { addr, peer: expected } = await new Promise((resolve, reject) => {
      lines.on('line', line => {
        if (!goWT) return resolve(JSON.parse(line))
        if (line.startsWith('listening ') && line.includes('/webtransport/')) resolve({ addr: line.split(' ')[1], peer: line.split('/').at(-1) })
      })
      peer.on('exit', () => reject(Error('Listener exited')))
      peer.on('error', reject)
    })
    const result = await page.evaluate(async ([addr, checkIdentify, version]) => {
      const { createLibp2p, webSockets, webTransport, webRTCDirect, identify, ping, multiaddr } = await import('/index.js')
      const tracked = []
      const restore = []
      for (const name of ['WebSocket', 'WebTransport', 'RTCPeerConnection']) {
        const Native = globalThis[name]
        if (!Native) continue
        globalThis[name] = new Proxy(Native, {
          construct (type, args) {
            const object = new type(...args)
            tracked.push([name, object])
            return object
          }
        })
        restore.push(() => { globalThis[name] = Native })
      }
      const node = await createLibp2p({ connectionGater: { denyDialMultiaddr: () => false }, transports: [webSockets(), webTransport(), webRTCDirect({ dialerVersion: version })], services: { identify: identify(), ping: ping() } })
      const opts = { signal: AbortSignal.timeout(10000) }
      try {
        const conn = await node.dial(multiaddr(addr), opts)
        const ms = await node.services.ping.ping(conn.remotePeer, opts)
        const info = checkIdentify && await node.services.identify.identify(conn, opts)
        if (info && !info.protocols.includes('/ipfs/ping/1.0.0')) throw Error('Missing ping')
        const stream = await node.dialProtocol(conn.remotePeer, '/ipfs/ping/1.0.0', opts)
        const data = crypto.getRandomValues(new Uint8Array(32))
        stream.pause()
        stream.send(data)
        for (let i = 0; i < 60 && !stream.readBufferLength; i++) await new Promise(resolve => setTimeout(resolve, 50))
        if (stream.readStatus !== 'paused' || stream.readBufferLength !== data.length) throw Error('Paused stream did not buffer ping')
        stream.resume()
        const got = await Promise.race([stream[Symbol.asyncIterator]().next(), new Promise((_, reject) => {
          opts.signal.addEventListener('abort', () => reject(opts.signal.reason), { once: true })
        })])
        if (String(got.value) !== String(data)) throw Error('Ping payload mismatch')
        await stream.close(opts)
        return { connected: String(conn.remotePeer), ns: ms * 1e6, agent: info.agentVersion }
      } finally {
        for (const reset of restore) reset()
        await node.stop()
        if (!tracked.length) throw Error('No browser transport created')
        for (const [name, object] of tracked) {
          if (name === 'WebTransport') {
            await Promise.race([object.closed.catch(() => {}), new Promise((_, reject) => setTimeout(() => reject(Error('WebTransport still open')), 2000))])
          } else if (name === 'RTCPeerConnection') {
            if (object.signalingState !== 'closed') throw Error('RTC still open')
          } else {
            for (let i = 0; i < 100 && object.readyState !== 3; i++) await new Promise(resolve => setTimeout(resolve, 20))
            if (object.readyState !== 3) throw Error('WebSocket still open')
          }
        }
      }
    }, [addr, !(direct && impl === "rust"), impl === "rust" ? 1 : 2])
    assert.equal(result.connected, expected)
    assert.ok(result.ns >= 0)
    console.log(impl, result)
  } finally { peer.kill() }
}
try {
  for (const name of (process.env.BROWSERS || 'chrome').split(',')) {
    const b = await ({ chrome: chromium, firefox, webkit })[name].launch(name === 'chrome' ? { channel: 'chrome' } : name === 'firefox' ? { firefoxUserPrefs: { 'media.peerconnection.ice.loopback': true } } : {})
    try {
      console.log(name, b.version())
      const page = await b.newPage()
      page.on('console', msg => console.log(msg.text()))
      await page.goto('http://127.0.0.1:' + server.address().port)
      if (process.env.TRANSPORT === 'webrtc-direct' && !await page.evaluate(() => !!globalThis.RTCPeerConnection)) {
        console.log('WebRTC unavailable')
        continue
      }
      if (process.env.TRANSPORT === 'webtransport' && !await page.evaluate(() => !!globalThis.WebTransport)) {
        console.log('WebTransport unavailable')
        continue
      }
      for (const impl of (process.env.PEERS || 'js,go').split(',')) {
        try { await run(page, impl) } catch (err) { console.error(impl, err); process.exitCode = 1 }
      }
    } finally { await b.close() }
  }
} finally { server.close() }
