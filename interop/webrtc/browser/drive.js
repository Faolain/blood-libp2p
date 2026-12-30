// node drive.js BROWSER MODE LISTENER_ADDR TASK [count bytes every version]: one trial in a headless browser.
// `wait` as TASK waits for calls instead, for `count` seconds, and LISTENER_ADDR is the relay. STUN=IP:PORT names a server,
// and TURN=USER:PASSWORD@IP:PORT one that relays; see page.js for more. FIREFOX_PROFILE=DIR has the authorities that Firefox trusts.
// MODE is `plain`, or for Chromium `nomangle`, which turns on the field trial against SDP munging.
import { cpSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import * as playwright from 'playwright'

const [browser, mode, peer, task, count = '3', bytes = '100000', every = '0', version = '0'] = process.argv.slice(2)
const files = { '/': ['text/html', '<!doctype html><meta charset=utf-8><script type=module src=/bundle.js></script>'], '/bundle.js': ['text/javascript', readFileSync(new URL('./bundle.js', import.meta.url))] }
const server = createServer((q, r) => {
  const f = files[q.url]
  r.writeHead(f ? 200 : 404, { 'content-type': f ? f[0] : 'text/plain' }).end(f ? f[1] : '')
}).listen(0, '127.0.0.1')
await new Promise(resolve => server.once('listening', resolve))
const args = []
if (mode === 'nomangle') args.push('--force-fieldtrials=WebRTC-NoSdpMangleUfrag/Enabled/')
if (process.env.LOG && browser !== 'firefox') args.push('--enable-logging=stderr', '--v=0')
const options = { headless: true, args: browser === 'chromium' || browser === 'chrome' ? args : [] }
if (browser === 'chrome') options.channel = 'chrome'
const engine = playwright[browser === 'chrome' ? 'chromium' : browser]
const profile = browser === 'firefox' && process.env.FIREFOX_PROFILE
// Two at once can't share a profile.
const own = profile && mkdtempSync(tmpdir() + '/firefox-')
if (own) cpSync(profile, own, { recursive: true })
const b = await (own ? engine.launchPersistentContext(own, options) : engine.launch(options))
let result
try {
  const page = await b.newPage()
  if (process.env.LOG) page.on('console', m => console.error(m.text()))
  await page.goto(`http://127.0.0.1:${server.address().port}/`)
  await page.waitForFunction(() => window.run != null)
  if (task === 'wait') {
    const addr = await page.evaluate(o => window.wait(o), { relay: peer, stun: process.env.STUN, turn: process.env.TURN })
    console.log(JSON.stringify({ event: 'listening', impl: browser, addr }))
    await new Promise(resolve => { setTimeout(resolve, Number(count) * 1000); process.on('SIGTERM', resolve) })
    result = { ok: true }
  } else result = await Promise.race([
    page.evaluate(o => window.run(o), { peer, task, count: Number(count), bytes: Number(bytes), every: Number(every), version: Number(version), stun: process.env.STUN, turn: process.env.TURN }),
    new Promise(resolve => setTimeout(() => resolve({ ok: false, error: 'no result in time' }), 60000 + Number(every) * Number(count)))
  ])
} catch (e) { result = { ok: false, error: e.message } }
console.log(JSON.stringify({ browser: `${browser} ${b.version?.() ?? ''}`, mode, task, version, ...result }))
await b.close()
if (own) rmSync(own, { recursive: true, force: true })
server.close()
process.exit(result.ok ? 0 : 1)
