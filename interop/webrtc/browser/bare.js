// node bare.js BROWSER BYTES RATE: a bare RTCPeerConnection in a headless browser, which speaks the language of
// `--transport bare` of pkg/webrtc_peer on standard input and output. STUN and TURN are as for drive.js.
import { createServer } from 'node:http'
import { createInterface } from 'node:readline'
import * as playwright from 'playwright'

const [browser, bytes, rate] = process.argv.slice(2)
const [user, ...rest] = (process.env.TURN ?? '').split(',').map(t => /^([^:]*):(.*)@(.*)$/.exec(t))
const iceServers = [...(process.env.STUN ? [{ urls: `stun:${process.env.STUN}` }] : []), ...[user, ...rest].filter(x => x).map(x => ({ urls: `turn:${x[3]}`, username: x[1], credential: x[2] }))]

const inPage = ({ iceServers, bytes, rate, greater }) => {
  const began = performance.now(), ms = () => Math.round(performance.now() - began)
  const say = (event, more = {}) => window.say({ event, ms: ms(), ...more })
  const varint = n => { const out = []; for (; n > 127; n >>>= 7) out.push(n & 127 | 128); out.push(n); return out }
  const pc = window.pc = new RTCPeerConnection({ iceServers })
  // Signaling: a length, a kind and a text, as in specs/webrtc/webrtc.md
  const signal = (kind, text) => {
    const data = new TextEncoder().encode(text), body = [...(kind ? [8, kind] : []), 0x12, ...varint(data.length), ...data]
    say('signal', { hex: [...varint(body.length), ...body].map(x => x.toString(16).padStart(2, '0')).join('') })
  }
  let held = [], rx = [], over = true, restarting = false, open = false
  pc.onicecandidate = e => { if (e.candidate?.candidate && !over) signal(2, JSON.stringify(e.candidate)) }
  const path = async () => {
    const all = await pc.getStats(), t = [...all.values()].find(x => x.type === 'transport')
    const p = all.get(t?.selectedCandidatePairId) ?? [...all.values()].find(x => x.type === 'candidate-pair' && (x.selected || x.nominated && x.state === 'succeeded'))
    const name = id => { const c = all.get(id); return c ? `${c.candidateType} ${c.address ?? c.ip}:${c.port}` : '?' }
    return p ? `${name(p.localCandidateId)} -> ${name(p.remoteCandidateId)}` : ''
  }
  const number = at => (Math.floor(at / 4) >>> 8 * (3 - at % 4)) & 255
  const out = { at: 0, ended: false, from: 0 }, back = { at: 0, ended: false, last: 0, longest: 0 }
  const write = c => {
    const due = Math.min(bytes, Math.floor((performance.now() - out.from) * rate / 1000))
    while (out.at < due && c.bufferedAmount < 262144) {
      const data = Uint8Array.from({ length: Math.min(due - out.at, 4000) }, (_, i) => number(out.at + i)), body = [0x12, ...varint(data.length), ...data]
      c.send(Uint8Array.from([...varint(body.length), ...body])); out.at += data.length
    }
    if (out.at === bytes && !out.ended) { out.ended = true; c.send(Uint8Array.from([2, 8, 0])) }
  }
  const start = () => {
    if (open) return
    open = true
    const c = window.mine = pc.createDataChannel('')
    c.binaryType = 'arraybuffer'
    c.onopen = () => { out.from = performance.now(); const t = setInterval(() => { if (c.readyState !== 'open') clearInterval(t); else write(c) }, 5) }
    c.onmessage = () => {}
    c.onclose = () => say('channel-closed')
  }
  let buffer = new Uint8Array(0)
  const read = data => {
    const now = performance.now()
    if (back.last) { const quiet = now - back.last; if (quiet >= 300) say('gap', { ms: Math.round(quiet) }); back.longest = Math.max(back.longest, quiet) }
    back.last = now
    const all = new Uint8Array(buffer.length + data.byteLength); all.set(buffer); all.set(new Uint8Array(data), buffer.length)
    const num = i => { let n = 0; for (let s = 0; ; s += 7) { const b = all[i++]; if (b == null) return null; n |= (b & 127) << s; if (b < 128) return [n, i] } }
    let at = 0
    for (;;) {
      const len = num(at); if (!len || len[1] + len[0] > all.length) break
      at = len[1]; const end = at + len[0]
      while (at < end) {
        const key = all[at++], v = num(at); at = v[1]
        if (key === 0x12) { for (let i = 0; i < v[0]; i++) if (all[at + i] !== number(back.at + i)) { say('error', { message: `wrong byte at ${back.at + i}` }); return } back.at += v[0]; at += v[0] }
        else if (key === 8 && v[0] === 0) { back.ended = true; say('all', { bytes: back.at }) }
      }
    }
    buffer = all.slice(at)
  }
  pc.ondatachannel = ({ channel: c }) => { if (c.label === 'init') return; window.theirs = c; c.binaryType = 'arraybuffer'; c.onmessage = e => read(e.data) }
  pc.oniceconnectionstatechange = () => say('ice', { state: pc.iceConnectionState })
  pc.onconnectionstatechange = async () => {
    say('state', { state: pc.connectionState })
    if (pc.connectionState === 'connected') { start(); if (!restarting) { over = true; say('connected', { path: await path() }) } }
    // Not only at `failed`: Firefox closes every channel then.
    if (pc.connectionState === 'disconnected' && open && !restarting) say('quiet')
  }
  const offer = async () => { over = false; const o = await pc.createOffer(); await pc.setLocalDescription(o); signal(0, o.sdp) }
  // The pair in use has our new name: then the restart is through.
  let turn = 0
  const watch = old => {
    const mine = ++turn, t = setInterval(async () => {
      if (mine !== turn) return clearInterval(t)
      const all = await pc.getStats(), tr = [...all.values()].find(x => x.type === 'transport')
      const p = all.get(tr?.selectedCandidatePairId) ?? [...all.values()].find(x => x.type === 'candidate-pair' && x.selected)
      if (pc.iceConnectionState !== 'connected' && pc.iceConnectionState !== 'completed' || pc.signalingState !== 'stable' || !p || p.id === old || p.state !== 'succeeded') return
      clearInterval(t); restarting = false; over = true; say('restarted', { path: await path() })
    }, 20)
  }
  const pairNow = async () => { const all = await pc.getStats(), tr = [...all.values()].find(x => x.type === 'transport'); return tr?.selectedCandidatePairId ?? [...all.values()].find(x => x.type === 'candidate-pair' && x.selected)?.id }
  const restart = async () => { restarting = true; watch(await pairNow()) }
  let queue = Promise.resolve(), todo = {
    call: async () => { pc.createDataChannel('init'); await offer() },
    answer: async () => { over = false },
    restart: async () => { await restart(); pc.restartIce(); await offer() },
    take: async () => {
      // As in our endpoint: of two at once, that of the greater peer ID goes on.
      if (greater && pc.signalingState === 'have-local-offer') throw new Error('ours goes first')
      await restart(); over = false; rx = []; held = []; say('taken')
    },
    end: async () => {}, here: async () => {},
    signal: async hex => {
      rx.push(...hex.match(/../g).map(x => parseInt(x, 16)))
      for (;;) {
        let len = 0, at = 0
        for (let s = 0; ; s += 7) { const b = rx[at++]; if (b == null) return; len |= (b & 127) << s; if (b < 128) break }
        if (rx.length < at + len) return
        const body = rx.slice(at, at + len); rx = rx.slice(at + len)
        let kind = 0, text = ''
        for (let i = 0; i < body.length;) {
          const key = body[i++]; let v = 0
          for (let s = 0; ; s += 7) { const b = body[i++]; v |= (b & 127) << s; if (b < 128) break }
          if (key === 8) kind = v; else { text = new TextDecoder().decode(Uint8Array.from(body.slice(i, i + v))); i += v }
        }
        if (kind === 2) {
          const c = JSON.parse(text)
          if (c == null || !c.candidate) continue
          // Those of a restart can't be told from others before its description is there.
          if (held) held.push(c); else await pc.addIceCandidate(c).catch(e => say('note', { message: e.message }))
          continue
        }
        if (kind === 0 && pc.signalingState === 'have-local-offer') await pc.setLocalDescription({ type: 'rollback' })
        await pc.setRemoteDescription({ type: kind === 0 ? 'offer' : 'answer', sdp: text })
        if (kind === 0) { const a = await pc.createAnswer(); await pc.setLocalDescription(a); signal(1, a.sdp) }
        const now = held ?? []; held = null
        for (const c of now) await pc.addIceCandidate(c)
      }
    }
  }
  const did = todo.restart; todo.restart = async () => { held = []; rx = []; await did() }
  window.act = (what, more) => { queue = queue.then(() => todo[what](more)).catch(e => say('refused', { what, reason: e.message })); return queue }
  window.report = () => ({ whole: `${back.ended}`, sent: `${out.at}`, got: `${back.at}`, longest_ms: Math.round(back.longest) })
}

// WebKit and Firefox show no RTCPeerConnection to about:blank, so a page is served.
const server = createServer((_, r) => r.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html>')).listen(0, '127.0.0.1')
await new Promise(resolve => server.once('listening', resolve))
const b = await playwright[browser === 'chrome' ? 'chromium' : browser].launch({ headless: true, ...(browser === 'chrome' ? { channel: 'chrome' } : {}) })
const say = x => console.log(JSON.stringify({ impl: browser, ...x }))
try {
  const page = await b.newPage()
  await page.goto(`http://127.0.0.1:${server.address().port}/`)
  await page.exposeFunction('say', say)
  await page.evaluate(inPage, { iceServers, bytes: Number(bytes), rate: Number(rate), greater: process.env.GREATER === '1' })
  say({ event: 'ready', version: b.version() })
  for await (const line of createInterface({ input: process.stdin })) {
    const [what, more] = line.split(' ')
    if (what === 'quit') break
    await page.evaluate(([what, more]) => window.act(what, more), [what, more])
  }
  say({ event: 'report', ...await page.evaluate(() => window.report()) })
} catch (e) { say({ event: 'error', message: e.message }) }
await b.close()
server.close()
process.exit(0)
