// node drive.js ADDR...: headless Chrome loads the page from loopback and dials each address. HOME has the authorities that it
// trusts, in .pki/nssdb. No switch that weakens the checks is used.
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { chromium } from 'playwright-core'

const files = { '/': ['text/html', '<!doctype html><meta charset=utf-8><script type=module src=/bundle.js></script>'], '/bundle.js': ['text/javascript', readFileSync(new URL('./bundle.js', import.meta.url))] }
const server = createServer((q, r) => {
  const f = files[q.url]
  r.writeHead(f ? 200 : 404, { 'content-type': f ? f[0] : 'text/plain' }).end(f ? f[1] : '')
}).listen(0, '127.0.0.1')
await new Promise(resolve => server.once('listening', resolve))
const b = await chromium.launch({ headless: true, channel: 'chrome' })
const page = await b.newPage()
const seen = []
page.on('console', m => seen.push(m.text()))
await page.goto(`http://127.0.0.1:${server.address().port}/`)
await page.waitForFunction(() => window.run != null)
for (const peer of process.argv.slice(2)) {
  seen.length = 0
  const r = await page.evaluate(p => window.run(p), peer)
  console.log(JSON.stringify({ event: r.ok ? 'ping' : 'error', browser: b.version(), ...r, ...(r.ok ? {} : { console: seen.join(' | ').slice(0, 400) }) }))
}
await b.close()
server.close()
