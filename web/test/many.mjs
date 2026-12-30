import { networkInterfaces } from 'node:os'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { withPages } from './pages.mjs'

// Five connections of a page to one peer have to live on while both sides ping them all. A js peer pings after 10 s, and a side that finds
// a connection dead takes 5 s for it.
async function scenario ([module, addr, dialerVersion]) {
  const api = await import(module)
  const node = await api.createLibp2p({
    transports: [api.webRTCDirect(dialerVersion ? { dialerVersion } : {})], connectionEncrypters: [api.noise()], streamMuxers: [api.yamux()],
    connectionGater: { denyDialMultiaddr: () => false }, connectionMonitor: { pingInterval: 3000 }, services: { ping: api.ping() }
  })
  const ends = []
  try {
    const conns = []
    for (let i = 0; i < 5; i++) {
      const conn = await node.dial(api.multiaddr(addr), { force: true, signal: AbortSignal.timeout(10000) })
      conn.addEventListener('close', e => ends.push([i, conn.status, e.error?.name]))
      conns.push(conn)
      // js-libp2p takes five a second from one address.
      await new Promise(resolve => setTimeout(resolve, 250))
    }
    await new Promise(resolve => setTimeout(resolve, 20000))
    const ended = ends.slice()
    const echoed = await Promise.all(conns.map(async (conn, i) => {
      const opts = { signal: AbortSignal.timeout(5000) }
      const stream = await conn.newStream('/interop/echo/1.0.0', opts)
      stream.send(Uint8Array.of(i))
      await stream.close(opts)
      const got = []
      for await (const buf of stream) got.push(...buf.subarray())
      return String(got) === String(i)
    }).map(done => done.catch(() => false)))
    return { connections: new Set(conns.map(c => c.id)).size, ended, echoed }
  } catch (err) { return { error: err.name, message: err.message, ends } } finally { await node.stop() }
}

const ip = Object.values(networkInterfaces()).flat().find(a => a.family === 'IPv4' && !a.internal).address
const peers = {
  go: ['./interop/webrtc/go/peer'], rust: ['./interop/webrtc/rust/target/release/peer'], js: [process.execPath, 'interop/webrtc/js/peer.js'],
  blood: ['./interop/peers/blood/peer.sh', '--private', '1', '--do', 'echo']
}
// js-libp2p in the page takes our refusal for a dead connection, as it does go's, which is why it isn't tried with that.
const cases = [['go', '/index.js', 2], ['rust', '/index.js', 1], ['js', '/index.js', 2], ['blood', '/index.js', 2], ['blood', '/reference.js']]
await withPages((browser, open) => Promise.all(cases.map(async ([kind, module, version]) => {
  const [file, ...args] = peers[kind]
  const peer = spawn(file, [...args, '--listen', '/ip4/' + ip + '/udp/0/webrtc-direct', '--timeout', '90'], { stdio: ['ignore', 'pipe', 'inherit'] })
  try {
    const [line] = await once(createInterface({ input: peer.stdout }), 'line')
    const page = await open()
    const result = await page.evaluate(scenario, [module, JSON.parse(line).addr, version])
    // In Firefox rust sometimes doesn't answer on a channel with the number of a closed one, and never to js-libp2p there.
    const ok = result.connections === 5 && !result.ended.length && (kind === 'rust' || result.echoed.every(Boolean))
    console.log(ok ? 'PASS' : 'FAIL', browser, kind, module, JSON.stringify(result))
    if (!ok) process.exitCode = 1
  } finally { peer.kill() }
})))
