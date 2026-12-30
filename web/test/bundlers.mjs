// The wasm files through a bundler: esbuild with the files beside the bundle, Vite which finds them itself.
// assigned: class fields become assignments, as in Next.js 14.
import { chromium } from 'playwright'
import { build } from 'esbuild'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { cp, mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { extname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { alias, parts, swap } from './swap.mjs'

const web = fileURLToPath(new URL('..', import.meta.url))
const { build: vite } = await import(pathToFileURL(createRequire(web + 'test/apps/package.json').resolve('vite')))
const wasm = (await readdir(web)).filter(name => name.endsWith('.wasm'))
const page = '<!doctype html><title>test</title><script type="module" src="./node.js"></script>'
async function beside (dir, options) {
  await build({ entryPoints: [web + 'test/apps/node.js'], outfile: dir + '/dist/node.js', bundle: true, format: 'esm', target: 'es2022', plugins: [swap(parts)], ...options })
  await writeFile(dir + '/dist/index.html', page)
  for (const name of wasm) await cp(web + name, dir + '/dist/' + name)
}
const bundlers = {
  esbuild: beside,
  assigned: dir => beside(dir, { loader: { '.js': 'ts' }, tsconfigRaw: { compilerOptions: { useDefineForClassFields: false } } }),
  async vite (dir) {
    await cp(web + 'test/apps/node.js', dir + '/node.js')
    await writeFile(dir + '/index.html', page)
    await vite({ root: dir, configFile: false, logLevel: 'error', resolve: { alias: [alias(parts)] }, build: { target: 'es2022' } })
  }
}
const types = { '.html': 'text/html', '.js': 'text/javascript', '.wasm': 'application/wasm' }
const browser = await chromium.launch({ channel: 'chrome' })
try {
  for (const [name, bundle] of Object.entries(bundlers)) {
    const dir = await mkdtemp(tmpdir() + '/bundle-')
    await mkdir(dir + '/dist')
    await bundle(dir)
    const asked = []
    const server = createServer(async ({ url }, res) => {
      const path = url === '/' ? '/index.html' : url
      const data = await readFile(dir + '/dist' + path).catch(() => null)
      if (path.endsWith('.wasm')) asked.push([path.replace(/.*\/|-[\w-]{8}(?=\.wasm)/g, ''), data != null])
      res.writeHead(data ? 200 : 404, { 'content-type': types[extname(path)] ?? 'application/octet-stream' }).end(data)
    }).listen(0, '127.0.0.1')
    await once(server, 'listening')
    try {
      const tab = await browser.newPage()
      tab.on('pageerror', err => console.error(name, err))
      await tab.goto(`http://127.0.0.1:${server.address().port}/`)
      await tab.waitForFunction(() => globalThis.start)
      const small = await tab.evaluate(() => start(false))
      const first = asked.splice(0)
      const whole = await tab.evaluate(() => start(true))
      console.log(name, JSON.stringify([small, first, whole, asked]))
      assert.deepEqual([small.status, whole], ['started', { status: 'started', topics: ['topic'] }])
      assert.ok(first.length && first.every(([file, found]) => file === 'libp2p.wasm' && found))
      assert.deepEqual(asked.sort(), [['libp2p-ed25519.wasm', true], ['libp2p-gossipsub.wasm', true], ['libp2p-kad-dht.wasm', true]])
    } finally { server.close() }
  }
} finally { await browser.close() }
