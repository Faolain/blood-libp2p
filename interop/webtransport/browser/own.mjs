// WebTransport trials in a browser that a person opens, such as Safari on a Mac. Runs in the VM, from the repository's root, after
// web/build.sh; tunnel.py brings the browser to it. The page checks bare WebTransport first, then our module and js-libp2p, each
// against a Blood and a go peer.
//   node interop/webtransport/browser/own.mjs          prints the address to open, and waits ten minutes
//   CHROME=1 node interop/webtransport/browser/own.mjs the same page in headless Chrome
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { createInterface } from 'node:readline'
import { bundle } from '../../../web/test/pages.mjs'

const [web, blood, go] = [8790, 47001, 47002]
async function start (file, args, find) {
  const peer = spawn(file, args, { stdio: ['ignore', 'pipe', 'inherit'] })
  process.on('exit', () => peer.kill())
  for await (const line of createInterface({ input: peer.stdout })) {
    const addr = find(line)
    if (addr) { peer.stdout.resume(); return addr }
  }
  throw Error(file + ' did not start')
}
const at = '/ip4/127.0.0.1/udp/' + blood + '/quic-v1/webtransport'
const peers = {
  blood: { echo: '/interop/echo/1.0.0', addr: await start('./interop/peers/blood/peer.sh', ['--transport', 'webtransport', '--do', 'echo', '--listen', at, '--timeout', '900'], line => JSON.parse(line).addr) },
  go: { echo: '/wt/echo/1.0.0', addr: await start('./interop/peers/go/bin/webtransport', ['listen', '127.0.0.1', String(go), '900'], line => line.startsWith('listening ') && line.includes('/webtransport/') && line.split(' ')[1]) }
}

async function page (peers) {
  const out = document.querySelector('pre')
  const post = (path, x) => fetch(path, { method: 'POST', body: JSON.stringify(x) })
  const trial = async (name, run) => {
    const from = performance.now()
    let result
    try {
      const told = await Promise.race([run(), new Promise((resolve, reject) => setTimeout(() => reject(Error('no result in 40 s')), 40000))])
      result = { name, ok: true, told }
    } catch (err) { result = { name, ok: false, told: `${err?.name}: ${err?.message} ${err?.cause ?? ''}` } }
    result.ms = Math.round(performance.now() - from)
    out.textContent += (result.ok ? 'ok    ' : 'FAIL  ') + name + '  ' + (result.told ?? '') + '\n'
    await post('/result', result)
  }
  await post('/about', { agent: navigator.userAgent, secure: isSecureContext, WebTransport: typeof WebTransport })
  const hashes = addr => [...addr.matchAll(/\/certhash\/u([\w-]+)/g)].map(m => Uint8Array.from(atob(m[1].replaceAll('-', '+').replaceAll('_', '/')), c => c.charCodeAt(0)).slice(2))
  const bare = async (addr, change) => {
    const port = addr.split('/')[4]
    const wt = new WebTransport(`https://127.0.0.1:${port}/.well-known/libp2p-webtransport?type=noise`, { serverCertificateHashes: hashes(addr).map(value => ({ algorithm: 'sha-256', value: change ? value.map(b => b ^ 1) : value })) })
    wt.closed.catch(() => {})
    await wt.ready
    const stream = await wt.createBidirectionalStream()
    await stream.writable.getWriter().ready
    wt.close()
  }
  for (const [peer, { addr }] of Object.entries(peers)) {
    await trial(`bare, ${peer}: the right certificate hash`, () => bare(addr))
    await trial(`bare, ${peer}: a wrong hash is refused`, () => bare(addr, true).then(() => { throw Error('it was accepted') }, err => String(err)))
  }
  const pattern = size => Uint8Array.from({ length: size }, (_, i) => (i * 7 + Math.floor(i / 251)) & 255)
  for (const [lib, module] of [['Blood module', '/index.js'], ['js-libp2p', '/reference.js']]) {
    for (const [peer, { addr, echo }] of Object.entries(peers)) {
      let node, conn
      const once = async size => {
        const stream = await conn.newStream(echo)
        const sent = pattern(size)
        const got = []
        let n = 0
        const all = (async () => { for await (const b of stream) { const x = b.subarray().slice(); got.push(x); n += x.length; if (n >= size) break } })()
        for (let i = 0; i < size; i += 16384) if (!stream.send(sent.subarray(i, i + 16384))) await stream.onDrain()
        const closed = stream.close().catch(() => {})
        await all
        await closed
        let i = 0
        for (const x of got) for (const b of x) if (b !== sent[i++]) throw Error('wrong byte at ' + (i - 1))
        if (i !== size) throw Error(`got ${i} of ${size} bytes`)
      }
      await trial(`${lib}, ${peer}: connect`, async () => {
        const api = await import(module)
        node = await api.createLibp2p({
          transports: [api.webTransport()], connectionEncrypters: [api.noise()], streamMuxers: [api.yamux()], services: { ping: api.ping() },
          connectionGater: { denyDialMultiaddr: () => false }
        })
        conn = await node.dial(api.multiaddr(addr))
      })
      if (!conn) { await node?.stop(); continue }
      await trial(`${lib}, ${peer}: 5 pings`, async () => {
        const times = []
        for (let i = 0; i < 5; i++) times.push(Math.round(await node.services.ping.ping(conn.remotePeer)))
        return times.join(', ') + ' ms'
      })
      await trial(`${lib}, ${peer}: 5 echoes of 100 kB`, async () => { for (let i = 0; i < 5; i++) await once(100000) })
      await trial(`${lib}, ${peer}: 2 echoes of 2 MB`, async () => { for (let i = 0; i < 2; i++) await once(2000000) })
      await trial(`${lib}, ${peer}: 8 echoes of 200 kB at once`, () => Promise.all(Array.from({ length: 8 }, () => once(200000))).then(() => {}))
      await trial(`${lib}, ${peer}: still connected after 12 s, then stops`, async () => {
        await new Promise(resolve => setTimeout(resolve, 12000))
        if (conn.status !== 'open') throw Error('the connection is ' + conn.status)
        await node.services.ping.ping(conn.remotePeer)
        await node.stop()
      })
    }
  }
  out.textContent += 'done\n'
  await post('/done', {})
}

const reference = await bundle('web/test/reference.js')
const results = []
const root = new URL('../../../web/', import.meta.url)
let browser
const end = async () => {
  await browser?.close()
  console.log(results.filter(r => r.ok).length + ' of ' + results.length)
  process.exit(results.length && results.every(r => r.ok) ? 0 : 1)
}
const server = createServer(async (req, res) => {
  if (req.method === 'POST') {
    let text = ''
    for await (const part of req) text += part
    res.end('{}')
    const got = JSON.parse(text)
    if (req.url === '/about') { console.log(JSON.stringify(got)); clearTimeout(late); setTimeout(end, 400000) }
    if (req.url === '/result') { results.push(got); console.log(got.ok ? 'ok   ' : 'FAIL ', got.ms + ' ms', got.name, got.told ?? '') }
    if (req.url === '/done') end()
    return
  }
  try {
    if (req.url === '/') return res.setHeader('content-type', 'text/html').end(`<!doctype html><meta charset=utf-8><title>Blood WebTransport trials</title><h1>Blood WebTransport trials</h1><pre></pre><script type=module>(${page})(${JSON.stringify(peers)})</script>`)
    if (!/^\/[\w.-]+\.(?:js|wasm)$/.test(req.url)) throw Error()
    const data = req.url === '/reference.js' ? reference : await readFile(new URL('.' + req.url, root))
    res.setHeader('content-type', req.url.endsWith('.js') ? 'text/javascript' : 'application/wasm').end(data)
  } catch { res.writeHead(404).end() }
})
const late = setTimeout(end, 600000)
server.listen(web, '127.0.0.1')
await once(server, 'listening')
console.log('open http://127.0.0.1:' + web + '/')
if (process.env.CHROME) {
  const { chromium } = createRequire(new URL('test/', root))('playwright')
  browser = await chromium.launch({ channel: 'chrome' })
  const tab = await browser.newPage()
  tab.on('pageerror', err => console.log('page', String(err)))
  await tab.goto('http://127.0.0.1:' + web + '/')
}
