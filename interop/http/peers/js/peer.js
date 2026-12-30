// A peer that serves or asks over HTTP with @libp2p/http, on streams and as a plain web server, with the options and output of our
// own peer's `--do http` (interop/http/README.md). `--via agent` asks with node's own HTTP client over a stream instead of @libp2p/http's.
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import { setTimeout as sleep } from 'node:timers/promises'
import { generateKeyPair } from '@libp2p/crypto/keys'
import { http as httpService, authenticatedRoute } from '@libp2p/http'
import { peerIdAuth } from '@libp2p/http/middleware'
import { nodeServer } from '@libp2p/http-server'
import { canHandle } from '@libp2p/http-server/node'
import { identify } from '@libp2p/identify'
import { noise } from '@libp2p/noise'
import { tcp } from '@libp2p/tcp'
import { yamux } from '@libp2p/yamux'
import { multiaddr } from '@multiformats/multiaddr'
import { createLibp2p } from 'libp2p'

const a = { mode: 'listen', listen: '/ip4/127.0.0.1/tcp/0', peer: '', method: 'GET', target: '/interop/http/1.0.0/hello', body: 'none', bytes: '1048576', host: '', login: '0', names: '', token: '3600', count: '1', pause: '0', timeout: '30', via: 'fetch', 'tls-cert': '', 'tls-key': '' }
for (let i = 2; i < process.argv.length; i += 2) a[process.argv[i].slice(2)] = process.argv[i + 1]
const say = (event, fields = {}) => console.log(JSON.stringify({ event, impl: 'js', ...fields }))
const sha256 = d => createHash('sha256').update(d).digest('hex')
const filler = (from, to) => Uint8Array.from({ length: to - from }, (_, i) => (from + i) % 251)
const OPEN = '/interop/http/1.0.0'
const CLOSED = '/interop/private/1.0.0'
setTimeout(() => { if (a.mode === 'dial') say('error', { message: 'timeout' }); process.exit(a.mode === 'dial' ? 1 : 0) }, a.timeout * 1000)

async function serve (req, res) {
  const path = new URL(req.url, 'http://x').pathname.replace(OPEN, '')
  say('asked', { method: req.method, path, host: req.headers.host ?? '' })
  res.setHeader('content-type', 'text/plain')
  if (path === '/hello') return res.end('hello from js')
  if (path === '/fail') { res.statusCode = 500; return res.end('it failed') }
  if (path === '/echo') return req.pipe(res)
  if (path === '/count') {
    const all = []
    for await (const d of req) all.push(d)
    const d = Buffer.concat(all)
    return res.end(`${d.length} ${sha256(d)}`)
  }
  if (path === '/slow') {
    for (let i = 0; i < 3; i++) { res.write(`piece ${i}\n`); await sleep(300) }
    return res.end()
  }
  if (path === '/abort') {
    res.setHeader('content-length', '100')
    res.write('short')
    await sleep(100)
    return res.destroy()
  }
  if (path.startsWith('/bytes/')) {
    const n = Number(path.slice(7))
    res.setHeader('content-length', n)
    for (let i = 0; i < n; i += 65536) if (!res.write(filler(i, Math.min(n, i + 65536)))) await new Promise(resolve => res.once('drain', resolve))
    return res.end()
  }
  res.statusCode = 404
  res.end()
}

const key = await generateKeyPair('Ed25519')
if (a.login === 'wrong') {
  const other = await generateKeyPair('Ed25519')
  key.sign = (d, o) => other.sign(d, o)
}
// The service keeps the logins, so there is one for all requests.
const inner = http.createServer((req, res) => { serve(req, res).catch(() => res.destroy()) })
const node = await createLibp2p({
  // Noise signs with the key as well, so a liar has another one there.
  privateKey: a.login === 'wrong' ? await generateKeyPair('Ed25519') : key,
  addresses: { listen: a.mode === 'listen' ? a.listen.split(',').filter(x => !x.includes('/http')) : [] },
  transports: [tcp()],
  connectionEncrypters: [noise()],
  streamMuxers: [yamux()],
  connectionManager: { inboundConnectionThreshold: 1e9 },
  services: { identify: identify(), http: httpService({ server: nodeServer(inner) }) }
})

if (a.mode === 'listen') {
  const names = a.names.split(',')
  const verifyHostname = at => { const host = at.split(':')[0]; return names.includes(host) || host === node.peerId.toCID().toString() || host === own }
  const own = (await import('multiformats/bases/base36')).base36.encode(node.peerId.toCID().bytes)
  node.services.http.handle(OPEN, { method: ['GET'], handler: async () => new Response('hello from js') })
  node.services.http.handle(CLOSED, authenticatedRoute({
    path: `${CLOSED}/who`,
    method: ['GET', 'POST'],
    tokenTTL: a.token * 1000,
    verifyHostname,
    handler: async (req, peer) => new Response(peer.toString(), { headers: { 'content-type': 'text/plain' } })
  }))
  for (const at of node.getMultiaddrs()) say('listening', { peer: node.peerId.toString(), addr: at.toString() })
  for (const at of a.listen.split(',').filter(x => x.includes('/http'))) {
    const [, , host, , port] = at.split('/')
    const web = https.createServer({ cert: readFileSync(a['tls-cert']), key: readFileSync(a['tls-key']) }, (req, res) => { if (!canHandle(node)(req, res)) serve(req, res).catch(() => res.destroy()) })
    web.listen(Number(port), host, () => say('listening', { peer: node.peerId.toString(), addr: `/ip4/${host}/tcp/${web.address().port}/https/p2p/${node.peerId}` }))
  }
} else {
  const web = a.peer.startsWith('https:')
  const auth = peerIdAuth()({ privateKey: key, logger: node.logger, http: node.services.http })
  const agent = web ? undefined : node.services.http.agent(multiaddr(a.peer), { keepAlive: true })
  for (let i = 0; i < Number(a.count); i++) {
    if (i > 0) await sleep(Number(a.pause))
    try { await ask(web, auth, agent) } catch (err) {
      say('error', { message: `${err.name}: ${err.message}${err.cause ? `: ${err.cause.message}` : ''}` })
      process.exit(1)
    }
  }
  say('done')
  process.exit(0)
}

async function ask (web, auth, agent) {
  const n = Number(a.bytes)
  const start = Date.now()
  let first = 0
  const parts = []
  const take = async body => { for await (const d of body ?? []) { if (first === 0) first = Date.now(); parts.push(d) } }
  let status, headers
  if (a.via === 'agent') {
    const res = await new Promise((resolve, reject) => {
      const req = http.request({ agent, method: a.method, path: a.target, headers: { host: a.host || 'interop', ...(a.body === 'whole' || a.body === 'sized' ? { 'content-length': n } : {}) } }, resolve)
      req.on('error', reject)
      if (a.body !== 'none') for (let i = 0; i < n; i += 65536) req.write(filler(i, Math.min(n, i + 65536)))
      req.end()
    })
    status = res.statusCode
    headers = new Headers(res.headers)
    await take(res)
  } else {
    const init = { method: a.method, headers: new Headers(a.host ? { host: a.host } : {}) }
    if (a.body === 'whole' || a.body === 'sized') init.body = filler(0, n)
    if (a.body === 'pieces') {
      let at = 0
      init.duplex = 'half'
      init.body = new ReadableStream({ pull (c) { if (at === n) return c.close(); const to = Math.min(n, at + 65536); c.enqueue(filler(at, to)); at = to } })
    }
    if (a.login !== '0') init.middleware = [() => auth]
    const to = web ? new URL(a.target, a.peer) : multiaddr(`${a.peer}/http-path/${encodeURIComponent(a.target.slice(1))}`)
    const res = await node.services.http.fetch(to, init)
    status = res.status
    headers = res.headers
    await take(res.body)
  }
  const d = Buffer.concat(parts)
  const now = Date.now()
  say('http', { status, server: headers.get('x-libp2p-peer-id') ?? '', type: headers.get('content-type') ?? '', location: headers.get('location') ?? '', bytes: d.length, sha256: sha256(d), ...(d.length <= 300 ? { text: d.toString() } : {}), first_ms: (first || now) - start, all_ms: now - start })
}
