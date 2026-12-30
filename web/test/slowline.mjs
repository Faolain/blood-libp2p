// Large streams over a slow line. slowline.sh runs both halves, with the caller in a network namespace of its own behind the slow link:
//   sudo bash web/test/slowline.sh 1500kbit 70ms 0.5%
// Every pairing of our page and js-libp2p's sends and fetches 5 MB. RUNS repeats that, PAIRS picks (called-caller, as in ours-js or strict-strict).
import { writeFileSync, readFileSync, existsSync } from 'node:fs'
import { withPages, withPeer } from './pages.mjs'

const [role, folder, address] = process.argv.slice(2)
const launch = { args: ['--disable-features=WebRtcHideLocalIpsWithMdns'] }
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
const names = { ours: '/index.js', js: '/reference.js', strict: '/index.js' }
// "strict" is ours with js-libp2p's rule: one late ping ends a connection, whatever still moves on it.
const rule = "if (err.name === 'TimeoutError' && (lastMoved(conn) >= start || await heardOn(conn) - await before > 2048)) return"
const prepare = async (page, name) => {
  if (name !== 'strict') return
  const code = readFileSync('web/monitor.js', 'utf8')
  if (!code.includes(rule)) throw Error('The rule is not in monitor.js')
  await page.route('**/monitor.js', route => route.fulfill({ contentType: 'text/javascript', body: code.replace(rule, '') }))
}
const make = async ([module, relay]) => {
  // Who ended what first: every state of a connection and every end of a channel.
  const from = performance.now()
  const note = (...what) => console.log('note', Math.round(performance.now() - from), ...what)
  let pcs = 0
  globalThis.RTCPeerConnection = class extends RTCPeerConnection {
    constructor (...args) {
      super(...args)
      const pc = pcs++
      for (const kind of ['connectionstatechange', 'iceconnectionstatechange']) this.addEventListener(kind, () => note('pc', pc, this.iceConnectionState, this.connectionState, this.sctp?.state))
      this.addEventListener('datachannel', ({ channel }) => this.see(pc, channel))
      this.pcNumber = pc
    }
    see (pc, dc) {
      let got = 0
      dc.addEventListener('message', ({ data }) => { got += data.byteLength })
      const end = kind => e => note('pc', pc, 'channel', dc.id, kind, e.error?.message ?? '', e.error?.sctpCauseCode ?? '', 'got', got, 'waiting', dc.bufferedAmount, this.connectionState, this.sctp?.state)
      dc.addEventListener('error', end('error'))
      dc.addEventListener('closing', end('closing'))
      dc.addEventListener('close', end('close'))
      const close = dc.close.bind(dc)
      dc.close = () => { note('pc', pc, 'channel', dc.id, 'closed here', 'got', got, 'waiting', dc.bufferedAmount); close() }
      return dc
    }
    createDataChannel (...args) { return this.see(this.pcNumber, super.createDataChannel(...args)) }
    close () { note('pc', this.pcNumber, 'closed here'); super.close() }
  }
  const api = globalThis.api = await import(module)
  const node = globalThis.node = await api.createLibp2p({
    addresses: { listen: relay ? [relay + '/p2p-circuit', '/webrtc'] : [] },
    transports: [api.webSockets(), api.circuitRelayTransport(), api.webRTC({ rtcConfiguration: { iceServers: [] } })],
    connectionEncrypters: [api.noise()], streamMuxers: [api.yamux()], connectionGater: { denyDialMultiaddr: () => false },
    services: { ping: api.ping(), identify: api.identify() }
  })
  if (!relay) return
  const SIZE = 5_000_000
  const say = (what, begin, err) => console.log(what, Math.round(performance.now() - begin), err ? err.name + ': ' + err.message : 'done')
  await node.handle('/phone/up/1', async stream => {
    const begin = performance.now()
    let got = 0
    try {
      for await (const buf of stream) got += buf.byteLength
      stream.send(new TextEncoder().encode(String(got)))
      await stream.close()
      say('up', begin)
    } catch (err) { say('up after ' + got, begin, err) }
  })
  await node.handle('/phone/down/1', async stream => {
    const begin = performance.now()
    let sent = 0
    stream.addEventListener('close', e => say(`down closed, status ${stream.status}`, begin, e.error))
    try {
      for (; sent < SIZE; sent += 50000) if (!stream.send(new Uint8Array(50000))) await stream.onDrain()
      say('down all given', begin)
      await stream.close()
      say('down write closed', begin)
    } catch (err) { say('down after ' + sent, begin, err) }
  })
  for (let i = 0; i < 200; i++) {
    const found = node.getMultiaddrs().map(String).find(a => a.includes('/webrtc/'))
    if (found) return found
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  throw Error('No address')
}
if (role === 'called') {
  await withPages((browser, open) => withPeer(['--transport', 'ws', '--do', 'relay', '--listen', `/ip4/${address}/tcp/18191/ws`, '--timeout', '3600'], async relay => {
    const at = {}
    for (const [name, module] of Object.entries(names)) {
      const page = await open()
      page.on('console', msg => console.log(new Date().toISOString().slice(14, 23), 'called', name, msg.text().slice(0, 200)))
      await prepare(page, name)
      at[name] = await page.evaluate(make, [module, relay])
    }
    writeFileSync(folder + '/addresses', JSON.stringify(at))
    while (!existsSync(folder + '/stop')) await wait(300)
  }), launch)
} else {
  while (!existsSync(folder + '/addresses')) await wait(300)
  const at = JSON.parse(readFileSync(folder + '/addresses'))
  await withPages((browser, open) => Promise.all((process.env.PAIRS ?? 'ours-ours,ours-js,js-ours,js-js').split(',').map(async pair => {
    const [called, caller] = pair.split('-')
    const page = await open()
    page.on('console', msg => console.log(new Date().toISOString().slice(14, 23), 'caller', pair, msg.text().slice(0, 220)))
    await prepare(page, caller)
    await page.evaluate(make, [names[caller]])
    for (let run = 0; run < Number(process.env.RUNS ?? 1); run++) for (const way of ['down', 'up']) {
      const result = await page.evaluate(async ([addr, way]) => {
        const SIZE = 5_000_000
        const begin = performance.now()
        const ms = () => Math.round(performance.now() - begin)
        let got = 0
        let last = begin
        let gap = 0
        try {
          const signal = AbortSignal.timeout(240000)
          const conn = await node.dial(api.multiaddr(addr), { signal })
          const stream = await conn.newStream(`/phone/${way}/1`, { signal })
          if (way === 'up') {
            for (let sent = 0; sent < SIZE; sent += 50000) if (!stream.send(new Uint8Array(50000))) await stream.onDrain({ signal })
            await stream.close({ signal })
            let text = ''
            for await (const buf of stream) text += new TextDecoder().decode(buf.subarray())
            got = Number(text)
          } else for await (const buf of stream) { got += buf.byteLength; gap = Math.max(gap, performance.now() - last); last = performance.now() }
          return { ok: got === SIZE, ms: ms(), got, gap: Math.round(gap) }
        } catch (err) { return { ok: false, ms: ms(), got, gap: Math.round(gap), error: err.name + ': ' + err.message } }
      }, [at[called], way])
      if (!result.ok) process.exitCode = 1
      console.log(new Date().toISOString().slice(14, 23), result.ok ? 'PASS' : 'FAIL', 'called', called, 'caller', caller, way, JSON.stringify(result))
    }
  })), launch)
}
