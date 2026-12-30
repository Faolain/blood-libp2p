import { chromium, firefox, webkit } from 'playwright'
import { build } from 'esbuild'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'

const root = fileURLToPath(new URL('../..', import.meta.url))
export function bundle (entry, code) {
  return build({ ...(code ? { stdin: { contents: code, resolveDir: root + 'web' } } : { entryPoints: [entry] }), bundle: true, format: 'esm', platform: 'browser',
    write: false, minify: true, absWorkingDir: root }).then(result => result.outputFiles[0].contents)
}
// The page may be done with a connection sooner than the server, whose tests then look for it.
export async function met (peer) {
  for (let i = 0; i < 200 && !peer.getPeers().length; i++) await new Promise(resolve => setTimeout(resolve, 5))
}
export async function withPages (test, launch = {}) {
  const reference = await bundle('web/test/reference.js')
  let plugins
  const server = createServer(async (req, res) => {
    if (req.url === '/') return res.end('<!doctype html><title>test</title>')
    try {
      if (!/^\/[\w.-]+\.(?:js|wasm)$/.test(req.url)) throw Error()
      const data = req.url === '/plugins.js' ? await (plugins ??= bundle('web/test/plugins.js')) : req.url === '/reference.js' ? reference : req.url.startsWith('/members') ? await readFile(new URL('.' + req.url, import.meta.url)) : await readFile(new URL('..' + req.url, import.meta.url))
      res.setHeader('Content-Type', req.url.endsWith('.js') ? 'text/javascript' : 'application/wasm')
      res.end(data)
    } catch { res.writeHead(404).end() }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    for (const name of (process.env.BROWSERS ?? 'chrome').split(',')) {
      const start = which => ({ chrome: chromium, firefox, webkit })[which].launch(which === 'chrome' ? { channel: 'chrome', ...launch } : which === 'firefox' ? { firefoxUserPrefs: { 'media.peerconnection.ice.loopback': true } } : {})
      const browser = await start(name)
      const active = new Map([[name, browser]])
      try {
        const page = async (which = name, first) => {
          if (!active.has(which)) active.set(which, await start(which))
          const p = await active.get(which).newPage()
          if (first) await p.addInitScript(first)
          p.on('pageerror', err => console.error('page', err))
          if (process.env.VERBOSE) p.on('console', msg => console.log(msg.text()))
          await p.goto('http://127.0.0.1:' + server.address().port)
          return p
        }
        await test(name, page, browser.version())
      } finally { await Promise.all([...active.values()].map(b => b.close())) }
    }
  } finally { server.close() }
}
export async function withPeer (args, test, peerType = 'blood') {
  const peer = spawn('./interop/peers/' + peerType + '/peer.sh', ['--timeout', '180', ...args], { stdio: ['ignore', 'pipe', 'inherit'] })
  try {
    const lines = createInterface({ input: peer.stdout })
    const { addr } = await new Promise((resolve, reject) => {
      lines.on('line', line => {
        const event = JSON.parse(line)
        if (event.addr) resolve(event)
        if (event.event === 'error') reject(Error(event.message))
      })
      peer.on('exit', () => reject(Error('Listener exited')))
      peer.on('error', reject)
    })
    if (!addr) throw Error('No address')
    await test(addr, lines)
  } finally { peer.kill() }
}
