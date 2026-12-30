// Applications written for js-libp2p, once as they are and once with their imports pointing here.
//   (cd web/test/apps && npm ci --ignore-scripts --no-fund --no-audit)
//   ROUNDS=1 APPS=pubsub,webrtc,helia PAIRS=js-js,ours-ours,ours-js,js-ours,node-node BROWSERS=chrome,firefox/chrome node web/test/apps.mjs
// ROUNDS repeats everything. TRACE=1 prints the data channels of a run that failed, seen from both pages. LATE=b lets the calling page hear of
// each change of a connection 300 ms late.
// A run that fails by one of the two faults of js-libp2p in WebKit (trace.mjs) is printed as KNOWN and repeated, five times at most.
// js: untouched. ours: every package of swap.mjs. node: only those that build the node, so the application keeps its own multiaddrs
// and peer IDs. The examples are fetched at a fixed commit (Apache-2.0 OR MIT) and checked. Nothing outside 127.0.0.1 is contacted.
import { chromium, firefox, webkit } from 'playwright'
import { build } from 'esbuild'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { parts, swap, values } from './swap.mjs'
import { faultOf, trace, watchFaults } from './trace.mjs'

const list = (name, fallback) => (process.env[name] ?? fallback).split(',')
const here = fileURLToPath(new URL('./apps/', import.meta.url))
const examples = 'https://raw.githubusercontent.com/libp2p/js-libp2p-examples/a09cbcc59444749482cfa1fd84568482dd7d9b56/examples/'
const fetched = {
  pubsub: ['js-libp2p-example-browser-pubsub', {
    'index.js': 'adf7b923c78c2d0a3b3bddedc405debe9cea01379ea2c920bcb05fbbb49c1e28',
    'relay.js': '720a78a26e7115ae14150af21978af3de27a21d155eef5b68de19c000d159917',
    'index.html': 'dda83292458bcfdba3c23ce0581f963417414579bbcdc01e35f320135f82a02f'
  }],
  webrtc: ['js-libp2p-example-webrtc-private-to-private', {
    'index.js': '5127414ac7ee4a66638d8e90e1956801cf90622dc5f415d2a0c578c101a6260a',
    'relay.js': '65c3564c606147d2b9933b77791158facf089aedaa011fd45fd57f6a516e2978',
    'index.html': '2fef453df2d8b2eeb89f3a009a08ba8a1ff268f1f10641297c64fc0985e49c64'
  }]
}
async function fetchExample (app) {
  const [name, files] = fetched[app]
  await mkdir(here + 'build/' + app, { recursive: true })
  for (const [file, sum] of Object.entries(files)) {
    const path = here + 'build/' + app + '/' + file
    const there = await readFile(path).catch(() => null)
    let data = there
    if (!data) {
      const res = await fetch(examples + name + '/' + file)
      if (!res.ok) throw Error(file + ' ' + res.status)
      data = Buffer.from(await res.arrayBuffer())
    }
    if (createHash('sha256').update(data).digest('hex') !== sum) throw Error('Changed: ' + path)
    if (!there) await writeFile(path, data)
  }
}

const bundles = new Map()
async function bundle (app, kind) {
  const key = app + '-' + kind
  if (bundles.has(key)) return bundles.get(key)
  const entry = app === 'helia' ? here + 'helia.js' : here + 'build/' + app + '/index.js'
  const { outputFiles: [{ contents }] } = await build({
    entryPoints: [entry], bundle: true, minify: true, write: false, format: 'esm', platform: 'browser', target: 'es2022', logLevel: 'error',
    nodePaths: [here + 'node_modules'], plugins: { js: [], ours: [swap([...parts, ...values])], node: [swap(parts)] }[kind]
  })
  const html = app === 'helia' ? '<!doctype html><title>Helia</title><script type="module" src="./index.js"></script>' : await readFile(here + 'build/' + app + '/index.html')
  const files = { '/': ['text/html', html], '/index.js': ['text/javascript', contents] }
  for (const name of await readdir(here + '../..')) if (name.endsWith('.wasm')) files['/' + name] = ['application/wasm', await readFile(here + '../../' + name)]
  const server = createServer(({ url }, res) => {
    if (!files[url]) return res.writeHead(404).end()
    res.setHeader('content-type', files[url][0])
    res.end(files[url][1])
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  const site = { url: `http://127.0.0.1:${server.address().port}/`, bytes: contents.length, server }
  bundles.set(key, site)
  return site
}

async function startRelay (app) {
  const child = spawn('node', [here + 'build/' + (app === 'helia' ? 'pubsub' : app) + '/relay.js'], { stdio: ['ignore', 'pipe', 'inherit'] })
  const address = await new Promise((resolve, reject) => {
    let out = ''
    child.stdout.on('data', data => {
      out += data
      const found = /\/ip4\/127\.0\.0\.1\/tcp\/\d+\/ws\/p2p\/\w+/.exec(out)
      if (found) resolve(found[0])
    })
    child.on('exit', () => reject(Error('The relay ended: ' + out)))
  })
  return { address, id: address.split('/').at(-1), async stop () {
    if (child.exitCode !== null || child.signalCode !== null) return
    const gone = once(child, 'exit')
    child.kill('SIGKILL')
    await gone
  } }
}

const holds = (page, selector, text) => page.waitForFunction(([selector, text]) => document.querySelector(selector)?.innerText.includes(text), [selector, text], { polling: 50 })
// Not with the mouse: these pages redraw their lists all the time, and if that moves the button between press and release, nothing is clicked.
const press = async (page, selector) => (await page.waitForSelector(selector)).evaluate(button => button.click())
const pause = ms => new Promise(resolve => setTimeout(resolve, ms))
async function item (page, selector, ...words) {
  const found = await page.waitForFunction(([selector, words]) => [...document.querySelectorAll(selector + ' li')].map(li => li.textContent.trim()).find(text => words.every(w => text.includes(w))), [selector, words], { polling: 50 })
  return found.jsonValue()
}

const scenarios = {
  // Two pages meet through a relay, chat over WebRTC, lose the relay, and a new page joins through another one.
  async pubsub ({ open, relay, step }) {
    const dial = async (page, address) => {
      await page.fill('#dial-multiaddr-input', address)
      await press(page, '#dial-multiaddr-button')
      await holds(page, '#output', `Connected to '${address}'`)
    }
    const subscribe = async page => {
      await page.fill('#subscribe-topic-input', 'topic')
      await press(page, '#subscribe-topic-button')
    }
    const meet = async (one, two) => {
      for (const [page, other] of [[one, two], [two, one]]) await holds(page, '#topic-peers', await other.textContent('#peer-id'))
    }
    const say = async (from, to, text) => {
      await from.fill('#send-topic-message-input', text)
      await press(from, '#send-topic-message-button')
      await holds(to, '#output', '\n' + text)
    }
    const first = await relay()
    // The example hears no click before its node has started.
    const started = page => page.waitForFunction(() => document.querySelector('#peer-id').textContent)
    const [a, b] = [await open('a'), await open('b')]
    for (const page of [a, b]) await started(page)
    step('start')
    await dial(a, first.address)
    const address = await item(a, '#listening-addresses', '/webrtc')
    step('relayed address')
    await dial(b, address)
    step('webrtc')
    for (const page of [a, b]) await subscribe(page)
    await meet(a, b)
    await say(a, b, 'one')
    await say(b, a, 'two')
    step('chat')
    await first.stop()
    await pause(500)
    await say(a, b, 'three')
    await say(b, a, 'four')
    step('chat without relay')
    const second = await relay()
    await dial(a, second.address)
    const next = await item(a, '#listening-addresses', '/webrtc', second.id)
    await b.context().close()
    const c = await open('b')
    await started(c)
    await dial(c, next)
    await subscribe(c)
    await meet(a, c)
    await say(a, c, 'five')
    await say(c, a, 'six')
    step('again')
  },

  // Two pages on the same stream in both directions, a closed page noticed by the other, and a new connection.
  async webrtc ({ open, relay, step }) {
    const dial = async (page, address, text = `Connected to '${address}'`) => {
      // This one hears no click before its node has started either.
      await page.waitForFunction(() => window.connect.onclick)
      await page.fill('#peer', address)
      await press(page, '#connect')
      await holds(page, '#output', text)
    }
    const say = async (from, to, text) => {
      await from.fill('#message', text)
      await press(from, '#send')
      await holds(to, '#output', `Received message '${text}'`)
    }
    const first = await relay()
    const [a, b] = [await open('a'), await open('b')]
    await dial(a, first.address, 'Connected to relay')
    const address = await item(a, '#multiaddrs', '/webrtc')
    step('relayed address')
    await dial(b, address)
    step('webrtc')
    await first.stop()
    await a.waitForSelector('#send', { state: 'visible' })
    await say(a, b, 'one')
    await say(b, a, 'two')
    step('chat')
    for (const [from, to] of [[b, a], [a, b]]) {
      await from.fill('#message', 'x'.repeat(200_000))
      await press(from, '#send')
      await to.waitForFunction(() => [...document.querySelectorAll('#output div')].filter(e => e.textContent.startsWith('Received')).reduce((n, e) => n + e.textContent.split('x').length - 1, 0) === 200_000, null, { polling: 50 })
    }
    step('200 kB each way')
    const second = await relay()
    await b.context().close()
    await a.waitForFunction(() => !document.querySelector('#connections').textContent.includes('/webrtc'), null, { polling: 50, timeout: 60_000 })
    step('loss noticed')
    const c = await open('b')
    await dial(c, second.address, 'Connected to relay')
    await dial(a, await item(c, '#multiaddrs', '/webrtc', second.id))
    await say(c, a, 'three')
    step('again')
  },

  // Files over bitswap, both ways, then without the relay.
  async helia ({ open, relay, step }) {
    const first = await relay()
    const pages = []
    for (const side of ['a', 'b']) {
      const page = await open(side)
      await page.waitForFunction(() => globalThis.app, null, { polling: 50 })
      await page.evaluate(address => app.helia.libp2p.dial(app.multiaddr(address)).then(() => {}), first.address)
      pages.push(page)
    }
    const [a, b] = pages
    const found = await a.waitForFunction(() => app.helia.libp2p.getMultiaddrs().map(String).find(m => m.includes('/p2p-circuit/webrtc')), null, { polling: 50 })
    step('relayed address')
    await b.evaluate(address => app.helia.libp2p.dial(app.multiaddr(address)).then(() => {}), await found.jsonValue())
    step('webrtc')
    const share = async (from, to, length, factor) => {
      const cid = await from.evaluate(async ([length, factor]) => String(await app.files.addBytes(Uint8Array.from({ length }, (_, i) => i * factor >> 3))), [length, factor])
      const got = await to.evaluate(async cid => {
        const bytes = []
        for await (const part of app.files.cat(app.CID.parse(cid), { signal: AbortSignal.timeout(14_000) })) bytes.push(part)
        const whole = new Uint8Array(await new Blob(bytes).arrayBuffer())
        return [whole.length, String(await app.files.addBytes(whole))]
      }, cid)
      if (got[0] !== length || got[1] !== cid) throw Error(`Expected ${length} ${cid}, got ${got}`)
    }
    await share(a, b, 100, 3)
    await share(b, a, 5_000_000, 5)
    step('5 MB')
    await first.stop()
    await share(a, b, 1_000_000, 7)
    step('1 MB without relay')
  }
}

const engines = { chrome: () => chromium.launch({ channel: 'chrome' }), firefox: () => firefox.launch(), webkit: () => webkit.launch() }
async function run (app, pair, names, more = 5) {
  const kinds = pair.split('-')
  const cleanup = []
  const steps = []
  const errors = new Set()
  const pages = []
  const opened = []
  const shown = []
  let mark = Date.now()
  let failure
  let known
  try {
    const browsers = []
    for (const name of [names[0], names.at(-1)]) {
      const browser = await engines[name]()
      browsers.push(browser)
      cleanup.push(() => browser.close())
    }
    await scenarios[app]({
      step (name) { steps.push(`${name} ${Date.now() - mark}`); mark = Date.now() },
      async relay () {
        const relay = await startRelay(app)
        cleanup.push(() => relay.stop())
        return relay
      },
      async open (side) {
        const at = side === 'a' ? 0 : 1
        const context = await browsers[at].newContext()
        await context.route(url => url.hostname !== '127.0.0.1', route => route.abort())
        await context.addInitScript(() => {
          const Native = globalThis.RTCPeerConnection
          globalThis.RTCPeerConnection = class extends Native { constructor (config) { super({ ...config, iceServers: [] }) } }
        })
        if (process.env.LATE === side) {
          await context.addInitScript(() => {
            const Native = globalThis.RTCPeerConnection
            globalThis.RTCPeerConnection = class extends Native {
              #told = 'new'
              constructor (config) {
                super(config)
                super.addEventListener('connectionstatechange', event => {
                  const state = super.connectionState
                  if (event.late) return
                  event.stopImmediatePropagation()
                  setTimeout(() => { this.#told = state; this.dispatchEvent(Object.assign(new Event('connectionstatechange'), { late: true })) }, 300)
                })
              }

              get connectionState () { return super.connectionState === 'closed' ? 'closed' : this.#told }
            }
          })
        }
        await context.addInitScript(watchFaults)
        if (process.env.TRACE) await context.addInitScript(trace)
        const page = await context.newPage()
        page.setDefaultTimeout(20_000)
        pages.push(page)
        opened.push({ page, kind: kinds[at], name: at ? names.at(-1) : names[0] })
        page.on('pageerror', err => errors.add(side + ' ' + (err.stack ?? err).toString().slice(0, 400)))
        await page.goto((await bundle(app, kinds[at])).url)
        return page
      }
    })
  } catch (err) {
    failure = err
    for (const { page, kind, name } of opened) if (kind === 'js' && name === 'webkit') known ||= await faultOf(page, app === 'helia')
    for (const page of pages) shown.push(await page.evaluate(() => document.querySelector('#output')?.innerText.slice(-600)).catch(() => 'closed'))
    if (process.env.TRACE) for (const page of pages) shown.push(await page.evaluate(async () => [location.href, ...globalThis.trace, ...await channelStats()].join('\n')).catch(String))
  }
  for (const close of cleanup.reverse()) await close()
  console.log(failure ? known && more ? 'KNOWN' : 'FAIL' : 'PASS', app, pair, names.join('/'), '|', steps.join(', '))
  if (failure) {
    console.log('  ', failure.message.split('\n')[0], known ? '| ' + known : '')
    for (const text of shown) console.log('  ', text)
  }
  for (const err of errors) console.log('  ', err)
  return failure && known && more ? run(app, pair, names, more - 1) : !failure
}

let failed = 0
for (const app of ['pubsub', 'webrtc']) await fetchExample(app)
for (let round = Number(process.env.ROUNDS ?? 1); round > 0; round--) for (const app of list('APPS', 'pubsub,webrtc,helia')) {
  for (const names of list('BROWSERS', 'chrome')) {
    for (const pair of list('PAIRS', 'js-js,ours-ours,ours-js,js-ours,node-node')) if (!await run(app, pair, names.split('/'))) failed++
  }
}
for (const [name, { bytes, server }] of bundles) {
  console.log(name, 'script', bytes, 'bytes')
  server.close()
}
process.exitCode = failed ? 1 : 0
