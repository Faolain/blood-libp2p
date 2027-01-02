// ICE restarts of calls (rtc.js, pkg/swarm/restart.blood): the path of a call that carries data breaks for real, in network namespaces that need
// sudo. Both sides keep a stream open that sends a numbered byte sequence each way; it has to go on, whole, on the same RTCPeerConnection.
//   node web/test/restart.mjs [CASE,...]     BROWSERS (chrome+firefox: one calls the other), PAIRS (caller-called of page, blood and js),
//                                            LANES as many trials at once
// Each line has the longest silence that a side heard. CHANGE=old measures the same with `iceRestart: false`: the call is lost, and the page dials anew.
import { spawn, execFileSync } from 'node:child_process'
import { createInterface } from 'node:readline'
import { withPages } from './pages.mjs'

const [first, ...more] = process.argv.slice(2)
const PROTOCOL = '/blood-libp2p/webrtc-restart/0.0.1'
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

// ---- in the page ----

const ops = {
  async start ({ module, relay, listen, restart, seed }) {
    const api = globalThis.api = await import(module)
    globalThis.pcs = []
    const from = performance.now()
    globalThis.notes = []
    globalThis.note = (...what) => notes.push([Math.round(performance.now() - from), ...what].join(' '))
    for (const type of ['online', 'offline']) addEventListener(type, () => note(type))
    globalThis.RTCPeerConnection = class extends RTCPeerConnection {
      constructor (...args) {
        super(...args)
        const id = pcs.push(this) - 1
        note('pc', id)
        for (const type of ['connectionstatechange', 'iceconnectionstatechange', 'signalingstatechange']) this.addEventListener(type, () => note('pc', id, this.connectionState, this.iceConnectionState, this.signalingState))
      }
    }
    const node = globalThis.node = await api.createLibp2p({
      privateKey: await api.generateKeyPairFromSeed('Ed25519', new Uint8Array(32).fill(seed)),
      addresses: { listen: listen ? [relay + '/p2p-circuit', '/webrtc'] : [] },
      transports: [api.webSockets(), api.circuitRelayTransport(), api.webRTC({ rtcConfiguration: { iceServers: [{ urls: 'stun:10.79.0.1:3478' }] }, ...!restart && module === '/index.js' && { iceRestart: false } })],
      connectionEncrypters: [api.noise()], streamMuxers: [api.yamux()], connectionGater: { denyDialMultiaddr: () => false },
      services: { identify: api.identify(), ping: api.ping() }
    })
    const kind = c => c.limits ? 'relayed' : String(c.remoteAddr).includes('/webrtc') ? 'call' : 'relay'
    globalThis.opened = []
    node.addEventListener('connection:open', ({ detail: c }) => { note('open', kind(c), c.id); opened.push(kind(c)) })
    node.addEventListener('connection:close', ({ detail: c }) => note('close', kind(c), c.id, c.status))
    // All that this page has heard, on whatever stream
    globalThis.all = { got: 0, longest: 0, last: undefined, flows: 0, wrong: 0, ends: [] }
    const byte = at => (at >> 8 ^ at * 7) & 255
    globalThis.flow = stream => {
      all.flows++
      const [out, back] = [{ at: 0 }, { at: 0 }]
      const timer = setInterval(() => {
        if (stream.status !== 'open') return clearInterval(timer)
        if (stream.writableNeedsDrain) return
        try { stream.send(Uint8Array.from({ length: 600 }, (_, i) => byte(out.at + i))); out.at += 600 } catch {}
      }, 30)
      ;(async () => {
        for await (const buf of stream) {
          const now = performance.now()
          if (all.last) all.longest = Math.max(all.longest, now - all.last)
          all.last = now
          for (const b of buf.subarray()) if (b !== byte(back.at++)) all.wrong++
          all.got += buf.byteLength
        }
      })().catch(err => note('flow', err.name)).then(() => { all.ends.push(back.at); note('flow over', back.at) })
    }
    await node.handle('/flow/1', stream => flow(stream), { runOnLimitedConnection: false })
    // As in pkg/proto/perf.blood: how much to send back, then the data
    await node.handle('/perf/1.0.0', async stream => {
      all.flows++
      note('perf', stream.id)
      for await (const buf of stream) {
        const now = performance.now()
        if (all.last) all.longest = Math.max(all.longest, now - all.last)
        all.last = now
        all.got += buf.byteLength
      }
      await stream.close()
    })
    for (let i = 0; listen && i < 200; i++) {
      const found = node.getMultiaddrs().map(String).find(a => a.includes('/webrtc/'))
      if (found) return found
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    return String(node.peerId)
  },
  // Dials and sends, and does so again whenever the call is lost, as an application would.
  async call ({ address, protocol }) {
    const again = async () => {
      const conn = globalThis.conn = await node.dial(api.multiaddr(address), { signal: AbortSignal.timeout(10000) })
      flow(await conn.newStream(protocol, { signal: AbortSignal.timeout(5000) }))
    }
    await again()
    ;(async () => {
      while (!globalThis.enough) {
        await new Promise(resolve => setTimeout(resolve, 50))
        if (conn.status !== 'open') await again().catch(err => note('dial', err.name, err.message))
      }
    })()
  },
  state: () => ({
    ...all, since: Math.round(performance.now() - all.last), longest: Math.round(all.longest), opened, pcs: pcs.length, notes,
    // Firefox says nothing any more of one that is closed.
    ...pcs[0]?.signalingState !== 'closed' && { name: /a=ice-ufrag:(\S+)/.exec(pcs[0]?.currentLocalDescription?.sdp)?.[1], other: /a=ice-ufrag:(\S+)/.exec(pcs[0]?.currentRemoteDescription?.sdp)?.[1], certificate: /a=fingerprint:(.*)/.exec(pcs[0]?.currentRemoteDescription?.sdp)?.[1] }
  }),
  dial: ({ address }) => node.dial(api.multiaddr(address), { signal: AbortSignal.timeout(10000) }).then(c => c.status),
  quiet () { all.longest = 0 },
  online () { dispatchEvent(new Event('online')) },
  // The page believes the call to be over, and the peer hears nothing of it.
  drop () { conn.abort(Error('dropped')) },
  // A signaling stream for a restart, as somebody who isn't in the call would open it, or the peer itself in bad faith
  async meddle ({ address, protocol, names, tries = 1, change }) {
    const relayed = api.multiaddr(address.replace('/webrtc', ''))
    const frame = data => { const out = []; let n = data.length; for (; n > 127; n >>= 7) out.push(n & 127 | 128); return Uint8Array.of(...out, n, ...data) }
    const text = s => new TextEncoder().encode(s)
    const word = (kind, s) => frame(Uint8Array.of(8, kind, 0x12, ...frame(text(s))))
    const current = pcs[0]
    names ??= [current?.currentLocalDescription, current?.currentRemoteDescription].map(d => /a=ice-ufrag:(\S+)/.exec(d.sdp)[1]).join(':')
    const ends = []
    for (let i = 0; i < tries; i++) {
      const c = node.getConnections().find(c => c.limits && String(c.remotePeer) === address.split('/').at(-1)) ?? await node.dial(relayed, { signal: AbortSignal.timeout(5000), force: true })
      try {
        const stream = await c.newStream(protocol, { signal: AbortSignal.timeout(3000), runOnLimitedConnection: true })
        let got = 0
        const over = (async () => { for await (const buf of stream) got += buf.byteLength })()
        stream.send(frame(text(names)))
        const sdp = (current ?? await (async () => { const pc = new RTCPeerConnection(); pc.createDataChannel(''); await pc.setLocalDescription(await pc.createOffer()); return pc })()).localDescription.sdp
        const other = sdp.replace(/a=ice-ufrag:.*/, 'a=ice-ufrag:made' + i).replace(/a=ice-pwd:.*/, 'a=ice-pwd:' + 'made'.repeat(7)).replace(/a=setup:.*/, 'a=setup:actpass').replace(/a=candidate:.*\r\n/g, '')
        stream.send(word(0, change === 'certificate' ? other.replace(/(a=fingerprint:sha-256 )(..)/, (_, a, b) => a + (b === 'AB' ? 'CD' : 'AB')) : other))
        const end = await Promise.race([over.then(() => 'ended', err => err.name), new Promise(resolve => setTimeout(resolve, 2000, 'open'))])
        ends.push(got ? 'answered' : end)
        if (stream.status === 'open') stream.abort(Error('done'))
      } catch (err) { ends.push(err.name) }
    }
    return ends
  }
}

// ---- a browser in a namespace ----

if (first === 'side') {
  await withPages(async (browser, open) => {
    const page = await open()
    console.log(JSON.stringify({ ready: true }))
    for await (const line of createInterface({ input: process.stdin })) {
      const { id, op, args } = JSON.parse(line)
      if (op === 'quit') break
      page.evaluate(ops[op], args).then(value => ({ value }), err => ({ error: err.message.split('\n')[0] })).then(result => console.log(JSON.stringify({ id, ...result })))
    }
  }, { args: ['--disable-features=WebRtcHideLocalIpsWithMdns'] })
  process.exit(0)
}

// ---- the network ----

const sudo = (...args) => execFileSync('sudo', ['-n', ...args], { stdio: ['ignore', 'pipe', 'pipe'] }).toString()
const user = process.env.USER ?? sudo('id', '-un', String(process.getuid())).trim()
// Two machines and one with the relay at a switch, in namespaces of their own: a new link outside would tell every browser there that the network has changed.
const nets = new Set()
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { for (const net of [...nets]) net.remove(); process.exit(1) })
class Net {
  constructor (n) { this.name = `br${process.pid}-${n}-`; this.homes = {}; nets.add(this) }
  ip (x, ...args) { return sudo('ip', '-n', this.name + x, ...args) }
  build () {
    for (const x of ['net', 'a', 'b']) {
      sudo('ip', 'netns', 'add', this.name + x)
      this.ip(x, 'link', 'set', 'lo', 'up')
    }
    this.ip('net', 'link', 'add', 'br0', 'type', 'bridge')
    this.ip('net', 'addr', 'add', '10.79.0.1/16', 'dev', 'br0')
    this.ip('net', 'link', 'set', 'br0', 'up')
    for (const [i, x] of ['a', 'b'].entries()) {
      this.ip(x, 'link', 'add', 'eth0', 'type', 'veth', 'peer', 'name', 'to-' + x, 'netns', this.name + 'net')
      this.ip('net', 'link', 'set', 'to-' + x, 'master', 'br0', 'up')
      this.ip(x, 'link', 'set', 'eth0', 'up')
      this.place(x, `10.79.${i + 1}.1`)
    }
  }
  place (x, ip) {
    this.homes[x] = ip
    this.ip(x, 'addr', 'add', ip + '/16', 'dev', 'eth0')
    this.ip(x, 'route', 'add', 'default', 'via', '10.79.0.1')
  }
  move (x) {
    this.ip(x, 'addr', 'flush', 'dev', 'eth0')
    this.place(x, this.homes[x].replace(/\d+$/, n => +n + 8))
  }
  // Takes only what it has asked for, as behind a NAT. Else a browser that has moved finds its peer again with what it knows of it.
  guard (x) {
    sudo('ip', 'netns', 'exec', this.name + x, 'nft', 'add table inet guard; add chain inet guard in { type filter hook input priority 0; }; add rule inet guard in meta iifname eth0 udp dport != 5353 ct state new drop')
  }
  // Nothing gets through any more on the ports that this machine has now, or on any. TCP goes on, and with it the relay.
  block (x, every) {
    const inside = (...args) => sudo('ip', 'netns', 'exec', this.name + x, ...args)
    const ports = every ? ['0-65535'] : [...new Set(inside('ss', '-lunH').split('\n').map(l => l.split(/\s+/)[3]?.split(':').at(-1)).filter(Number))]
    inside('nft', `add table inet cut; add chain inet cut out { type filter hook output priority 0; }; add chain inet cut in { type filter hook input priority 0; };
      add rule inet cut out meta oifname eth0 udp sport { ${ports.join()} } drop; add rule inet cut in meta iifname eth0 udp dport { ${ports.join()} } drop`)
  }
  unblock (x) { sudo('ip', 'netns', 'exec', this.name + x, 'nft', 'delete table inet cut') }
  // Without a bus every Firefox would use the D-Bus daemon that the first one starts. It goes with that one's namespace, and then they all end.
  run (x, ...cmd) {
    return spawn('sudo', ['-n', 'ip', 'netns', 'exec', this.name + x, 'sudo', '-n', '-u', user, 'env', 'DBUS_SESSION_BUS_ADDRESS=disabled:', `HOME=${process.env.HOME}`, `PATH=${process.env.PATH}`, `BLOOD_PEER=${process.env.BLOOD_PEER ?? ''}`, ...cmd], { stdio: ['pipe', 'pipe', 'inherit'] })
  }
  // With whatever still runs there
  remove () {
    for (const x of ['net', 'a', 'b']) {
      try {
        const left = sudo('ip', 'netns', 'pids', this.name + x).split('\n').filter(Boolean)
        if (left.length) sudo('kill', '-9', ...left)
      } catch {}
      try { sudo('ip', 'netns', 'del', this.name + x) } catch {}
    }
    nets.delete(this)
  }
}
class Page {
  #waiting = new Map()
  #id = 0
  constructor (net, x, browser) {
    this.child = net.run(x, `BROWSERS=${browser}`, 'node', 'web/test/restart.mjs', 'side')
    this.ready = new Promise((resolve, reject) => {
      createInterface({ input: this.child.stdout }).on('line', line => {
        const { id, ready, value, error } = JSON.parse(line)
        if (ready) return resolve()
        const [yes, no] = this.#waiting.get(id)
        error ? no(Error(error)) : yes(value)
      })
      this.ended = new Promise(resolve => this.child.on('close', () => { reject(Error('The browser ended')); resolve() }))
    })
    for (const op of Object.keys(ops)) this[op] = args => this.ask(op, args)
  }
  ask (op, args) {
    const id = ++this.#id
    this.child.stdin.write(JSON.stringify({ id, op, args }) + '\n')
    return new Promise((resolve, reject) => { this.#waiting.set(id, [resolve, reject]) })
  }
  async stop () { this.child.stdin.write('{"op":"quit"}\n'); await this.ended }
}
class Blood {
  events = []
  constructor (net, x, ...args) {
    this.child = net.run(x, './interop/peers/blood/peer.sh', '--timeout', '110', '--private', '1', ...args)
    createInterface({ input: this.child.stdout }).on('line', line => this.events.push(JSON.parse(line)))
    this.ended = new Promise(resolve => this.child.on('close', resolve))
  }
  async find (fits, ms = 15000) {
    for (const end = Date.now() + ms; Date.now() < end; await wait(20)) {
      const found = this.events.find(fits)
      if (found) return found
    }
    throw Error('Not from Blood: ' + fits + ' ' + JSON.stringify(this.events.slice(-3)))
  }
  async stop () { this.child.stdin.end(); try { sudo('pkill', '-TERM', '-P', String(this.child.pid)) } catch {} await this.ended }
}

// ---- the cases ----

const until = async (test, ms) => {
  for (const end = Date.now() + ms; Date.now() < end; await wait(100)) if (await test()) return true
  return false
}
const old = process.env.CHANGE === 'old'
/** Whether both have gone on after `began` for `ms` without a break of more than a second. */
const flowing = async (pages, ms = 1500) => {
  const before = await Promise.all(pages.map(p => p.state()))
  await wait(ms)
  const now = await Promise.all(pages.map(p => p.state()))
  return now.every((s, i) => s.got > before[i].got && s.since < 1000)
}
const fault = (label, ok) => ok ? [] : [label]
// Our native caller has a stream to try the line, and one that counts.
const kept = (t, now) => now.flatMap((s, i) => [...fault(`${i}: ${s.pcs} connections`, old || s.pcs === 1), ...fault(`${i}: ${s.wrong} wrong bytes`, !s.wrong), ...fault(`${i}: ${s.flows} streams`, old || t.native || s.flows === 1)])
const renewed = (was, now) => now.flatMap((s, i) => [...fault(`${i}: same names`, old || s.name !== was[i].name), ...fault(`${i}: another certificate`, old || s.certificate === was[i].certificate)])

const cases = {
  // The browser finds out by itself. The relay stays.
  // Our native node keeps its one socket, so it is the page's that go.
  blocked: { pairs: ['page-page', 'page-blood', 'blood-page'], run: t => broken(t, () => t.net.block(t.a ? 'a' : 'b')) },
  // Another network for one side: its way to the relay is gone too.
  moved: { guard: true, pairs: ['page-page', 'page-blood', 'blood-page'], run: t => broken(t, () => t.net.move('a')) },
  // Where the caller has a slot at the relay too, the one who moved needn't wait until the caller notices.
  callee: { guard: true, pairs: ['page-page', 'page-page:slot', 'page-blood', 'blood-page'], run: t => broken(t, () => t.net.move('b')) },
  // Nothing is wrong, but a side believes so.
  caller: { pairs: ['page-page', 'page-blood'], run: t => healthy(t, [t.a]) },
  called: { pairs: ['page-page', 'page-page:slot', 'blood-page'], run: t => healthy(t, [t.b]) },
  both: { pairs: ['page-page', 'page-page:greater', 'page-page:slot'], run: t => healthy(t, [t.a, t.b]) },
  // Nothing gets through for a while, so all restarts fail. The call ends, and the next one is a new one.
  nothing: { pairs: ['page-page', 'page-blood'], run: nothing },
  // js-libp2p doesn't know our protocol: the call ends when the browser says so, and nobody asks it for anything.
  alone: { pairs: ['page-js', 'js-page'], run: alone },
  // The page has given up a call, and the peer doesn't know yet.
  again: { pairs: ['page-page', 'page-blood'], run: again },
  // Somebody who has no call with the peer, and who then has one of its own, names the call of others.
  stranger: { stranger: true, pairs: ['page-page', 'page-blood'], run: stranger },
  // The peer itself, with another certificate and then far too often
  rude: { pairs: ['page-page', 'page-blood'], run: rude }
}
const states = t => Promise.all(t.pages.map(p => p.state()))
const calledAgain = s => s.opened.filter(kind => kind === 'call').length > 1
const lostAt = s => Number(s.notes.find(n => n.includes(' close call '))?.split(' ')[0])
async function nothing (t) {
  t.net.block('a', true)
  const start = Date.now()
  const lost = await until(async () => (await states(t)).every(s => lostAt(s)), 60000)
  const after = Date.now() - start
  t.net.unblock('a')
  const back = await until(async () => (await states(t)).every(calledAgain) && flowing(t.pages), 40000)
  return { lost: after, faults: [...fault('not lost', lost), ...fault('no new call', back)] }
}
async function alone (t) {
  t.net.block('a')
  const back = await until(async () => (await states(t)).every(calledAgain) && flowing(t.pages), 60000)
  const now = await states(t)
  const ours = now[t.ours]
  const failed = Number(ours.notes.find(n => n.includes('pc 0 failed'))?.split(' ')[0])
  const asked = ours.notes.slice(ours.notes.findIndex(n => n.includes(' open call '))).some(n => n.includes('pc 0 ') && n.includes(' have-'))
  return { silence: now.map(s => s.longest), faults: [...fault('no new call', back), ...fault('asked for a restart', !asked), ...fault(`lost at ${lostAt(ours)}, failed at ${failed}`, !(lostAt(ours) - failed > 500))] }
}
async function again (t) {
  t.net.block('a')
  await t.a.drop()
  const back = await until(async () => (await states(t)).every(calledAgain) && flowing(t.pages), 60000)
  const now = await states(t)
  await wait(4000)
  // The old one is gone at the other side too, and nothing else.
  const goes = await flowing(t.pages)
  const { notes } = (await states(t)).at(-1)
  const count = what => notes.filter(n => n.includes(what)).length
  return { silence: now.map(s => s.longest), faults: [...fault('not back', back), ...fault('stopped', goes), ...fault('slow', old || now[0].longest < 3000), ...fault('the old call is still there', count(' open call ') - count(' close call ') === 1)] }
}
async function stranger (t) {
  await Promise.all(t.pages.map(p => p.quiet()))
  const was = await states(t)
  const names = [was[0].name, was[0].other]
  const all = []
  for (const own of [false, true]) {
    if (own) await t.stranger.dial({ address: t.address })
    for (const said of [names.join(':'), names.toReversed().join(':')]) all.push(...await t.stranger.meddle({ address: t.address, protocol: PROTOCOL, names: said }))
  }
  const goes = await flowing(t.pages, 3000)
  const now = await states(t)
  return { ends: all, silence: now.map(s => s.longest), faults: [...fault('answered', !all.includes('answered')), ...fault('stopped', goes), ...fault('a break', now.every(s => s.longest < 1000)), ...now.flatMap((s, i) => fault(`${i}: other names`, s.name === was[i].name))] }
}
async function rude (t) {
  const was = await states(t)
  const forged = await t.a.meddle({ address: t.address, protocol: PROTOCOL, change: 'certificate' })
  const goes = await flowing(t.pages)
  const now = await states(t)
  const many = await t.a.meddle({ address: t.address, protocol: PROTOCOL, tries: 12 })
  const answered = many.filter(e => e === 'answered').length
  // It has ruined its own call, and gets another.
  await t.a.drop()
  const back = await until(async () => flowing(t.pages), 40000)
  return { ends: [...forged, ...many], faults: [...fault('answered with another certificate', forged[0] !== 'answered'), ...fault('stopped', goes), ...now.flatMap((s, i) => fault(`${i}: other names`, s.name === was[i].name)), ...fault(`${answered} answers`, answered >= 1 && answered <= 5), ...fault('no new call', back)] }
}
async function broken (t, breaks) {
  const was = await Promise.all(t.pages.map(p => p.state()))
  breaks()
  const start = Date.now()
  const back = await until(async () => {
    const now = await Promise.all(t.pages.map(p => p.state()))
    // A native node that has moved knows it at once, and may have its call back in less than a second.
    return now.every(s => s.longest > 500) && flowing(t.pages)
  }, 60000)
  const now = await Promise.all(t.pages.map(p => p.state()))
  return { silence: now.map(s => s.longest), after: Date.now() - start, faults: [...fault('not back', back), ...kept(t, now), ...renewed(was, now)] }
}
async function healthy (t, asking) {
  const was = await Promise.all(t.pages.map(p => p.state()))
  // The relayed connection of the call goes after some seconds without use.
  if (t.slot) await until(async () => (await states(t)).every(s => s.notes.some(n => n.includes(' close relayed '))), 20000)
  await Promise.all(asking.map(p => p.online()))
  const start = Date.now()
  const done = await until(async () => (await Promise.all(t.pages.map(p => p.state()))).every((s, i) => s.name !== was[i].name), 8000)
  const took = Date.now() - start
  const goes = await flowing(t.pages, 3000)
  const now = await Promise.all(t.pages.map(p => p.state()))
  return { took, silence: now.map(s => s.longest), faults: [...fault('no restart', done), ...fault('stopped', goes), ...fault('a break', now.every(s => s.longest < 1000)), ...kept(t, now), ...renewed(was, now)] }
}

async function trial (net, browser, name, pair) {
  const [ways, order] = pair.split(':')
  const [caller, called] = ways.split('-')
  const seeds = order === 'greater' ? { a: 0x11, b: 0x22 } : { a: 0x22, b: 0x11 }
  const hex = n => n.toString(16).repeat(32)
  const all = []
  const t = { net, browser, slot: order === 'slot' }
  const add = x => { all.push(x); return x }
  try {
    net.build()
    if (cases[name].guard) for (const x of ['a', 'b']) net.guard(x)
    // Firefox and WebKit call themselves something.local, which our native node doesn't look up. So they learn their address.
    const stun = net.run('net', 'python3', 'interop/webrtc/stun.py', '10.79.0.1', '3478')
    all.push({ stop: async () => { sudo('pkill', '-TERM', '-P', String(stun.pid)) } })
    const relay = add(new Blood(net, 'net', '--transport', 'ws', '--do', 'relay', '--listen', '/ip4/10.79.0.1/tcp/18191/ws'))
    const { addr: at } = await relay.find(e => e.addr)
    const pages = { page: '/index.js', js: '/reference.js' }
    for (const [x, who] of [['a', caller], ['b', called]]) if (pages[who]) t[x] = add(new Page(net, x, browser.split('+').at(x === 'a' ? 0 : -1)))
    await Promise.all([t.a?.ready, t.b?.ready])
    // Until IPv6 has its addresses, Chrome would see the network change.
    await wait(3000)
    const make = (x, who) => t[x].start({ module: pages[who], relay: at, listen: x === 'b' || order === 'slot', restart: !old, seed: seeds[x] })
    const native = (x, ...args) => add(new Blood(net, x, '--transport', 'webrtc', '--webrtc-restart', '1', '--seed', hex(seeds[x]), ...args))
    if (called === 'blood') {
      t.native = native('b', '--mode', 'listen', '--do', 'echo', '--relay', at)
      t.address = (await t.native.find(e => e.event === 'listening' && e.addr.includes('/webrtc/'))).addr
    } else t.address = await make('b', called)
    if (caller === 'blood') {
      sudo('tc', '-n', net.name + 'a', 'qdisc', 'add', 'dev', 'eth0', 'root', 'netem', 'rate', '4mbit', 'limit', '100')
      t.native = native('a', '--mode', 'dial', '--do', 'perf', '--bench', 'upload', '--bytes', '16000000', '--peer', t.address)
    } else {
      await make('a', caller)
      await t.a.call({ address: t.address, protocol: called === 'blood' ? '/interop/echo/1.0.0' : '/flow/1' })
    }
    t.pages = [t.a, t.b].filter(Boolean)
    t.ours = [caller, called].indexOf('page')
    if (cases[name].stranger) {
      t.stranger = add(new Page(net, 'a', browser.split('+')[0]))
      await t.stranger.ready
      await t.stranger.start({ module: pages.page, relay: at, listen: false, restart: true, seed: 0x33 })
    }
    if (!await until(async () => (await Promise.all(t.pages.map(p => p.state()))).every(s => s.got > 10000), 20000)) throw Error('No data ' + JSON.stringify(t.native?.events.slice(-3)))
    const result = await cases[name].run(t)
    if (caller === 'blood') {
      const end = await t.native.find(e => e.event === 'done' || e.event === 'error', 60000).catch(() => {})
      if (end?.event !== 'done') result.faults.push('Blood: ' + JSON.stringify(end))
    }
    if (result.faults.length || process.env.VERBOSE) result.notes = (await Promise.all(t.pages.map(p => p.state()))).map(s => s.notes)
    return result
  } catch (err) {
    return { faults: [err.message], notes: (await Promise.all([t.a, t.b].filter(Boolean).map(p => Promise.race([p.state().catch(() => {}), wait(1000)])))).map(s => s?.notes) }
  } finally {
    await Promise.all(all.map(x => Promise.race([x.stop(), wait(5000)])))
    net.remove()
  }
}

const names = first ? first.split(',') : Object.keys(cases)
const todo = (process.env.BROWSERS ?? 'chrome').split(',').flatMap(browser => names.flatMap(name => (process.env.PAIRS?.split(',') ?? cases[name].pairs).map(pair => [browser, name, pair])))
await Promise.all(Array.from({ length: Number(process.env.LANES ?? 3) }, async (_, lane) => {
  for (let n = 0; todo.length; n++) {
    const [browser, name, pair] = todo.shift()
    const { faults, notes, ...rest } = await trial(new Net(lane * 100 + n), browser, name, pair)
    if (faults.length) process.exitCode = 1
    console.log(faults.length ? 'FAIL' : 'PASS', browser, name, pair, JSON.stringify(rest), faults.join('; '))
    for (const [i, lines] of (notes ?? []).entries()) console.log(`  side ${i}\n    ` + lines?.join('\n    '))
  }
}))
