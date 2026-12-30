// The browser's side of the datagram trials: js-libp2p dials, and the datagrams go over the browser's own WebTransport
// below it. See main.blood for what is in a datagram. Bundled in js/ by build.sh, and run by serve.js with
// PAGE=datagrams.bundle.js. Its first number is the seconds, its second the questions a second; SIZE is 200.
import { createLibp2p } from 'libp2p'
import { noise } from '@libp2p/noise'
import { multiaddr } from '@multiformats/multiaddr'

const tell = (text) => fetch('/say', { method: 'POST', body: text })
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const Own = globalThis.WebTransport
let wt
globalThis.WebTransport = function (...args) { wt = new Own(...args); return wt }
// Only now, because it takes the browser's WebTransport as it loads.
const { webTransport } = await import('@libp2p/webtransport')

const fill = (kind, n, size) => {
  const b = new Uint8Array(size)
  b[0] = kind
  new DataView(b.buffer).setUint32(1, n)
  for (let i = 5; i < size; i++) b[i] = n * 31 + i * 7
  return b
}
const number = (b) => new DataView(b.buffer, b.byteOffset).getUint32(1)
const right = (b) => {
  if (b.length < 5) return false
  const n = number(b)
  for (let i = 5; i < b.length; i++) if (b[i] !== ((n * 31 + i * 7) & 255)) return false
  return true
}

try {
  const { addr, pings: secs, size: rate } = await (await fetch('/task')).json()
  const node = await createLibp2p({ transports: [webTransport()], connectionEncrypters: [noise()], connectionGater: { denyDialMultiaddr: () => false } })
  const conn = await node.dial(multiaddr(addr))
  const d = wt.datagrams
  await tell(`connected ${conn.remotePeer} from ${navigator.userAgent.split(' ').pop()} max=${d.maxDatagramSize}`)
  const s = { sent: 0, back: 0, answered: 0, wrong: 0, empty: 0, longest: 0, late: 0 }
  const at = new Map()
  const rtts = []
  // Newer drafts of the interface have createWritable() in the place of `writable`.
  const writer = (d.writable ?? d.createWritable()).getWriter()
  const hear = async () => {
    const reader = d.readable.getReader()
    let newest = 0
    for (;;) {
      const { value, done } = await reader.read()
      if (done) return
      const b = new Uint8Array(value.buffer ?? value, value.byteOffset ?? 0, value.byteLength)
      s.longest = Math.max(s.longest, b.length)
      if (b.length === 0) { s.empty++; continue }
      if (!right(b)) { s.wrong++; continue }
      if (b[0] === 0) { const c = b.slice(); c[0] = 1; writer.write(c).catch(() => {}); s.answered++; continue }
      const n = number(b)
      if (at.has(n)) { rtts.push(performance.now() - at.get(n)); at.delete(n); s.back++ }
      if (n < newest) s.late++
      newest = Math.max(newest, n)
    }
  }
  hear().catch(() => {})
  const ask = async (size) => {
    const n = s.sent++
    at.set(n, performance.now())
    await writer.write(fill(0, n, size))
  }
  await sleep(1000)
  await writer.write(new Uint8Array(0)).catch((e) => tell(`empty: ${e}`))
  const max = d.maxDatagramSize
  const sizes = []
  for (const size of new Set([5, 62, 63, 64, 500, 1000, 1100, max - 1, max, max + 1, 1500, 65535])) {
    const before = s.back
    let error = ''
    try { await Promise.race([ask(size), sleep(500)]) } catch (e) { error = ` ${e.name}` }
    await sleep(200)
    sizes.push(`${size}:${s.back > before ? 'answered' : 'no'}${error}`)
  }
  await tell(`max=${max} sizes ${sizes.join(' ')}`)
  const mine = { ...s }
  const from = performance.now()
  rtts.length = 0
  let echoed
  const bulk = 5_000_000
  const stream = await node.dialProtocol(multiaddr(addr), '/dg/echo/1.0.0')
  echoed = new Promise((resolve) => {
    let got = 0
    stream.addEventListener('message', (e) => { got += e.data.byteLength; if (got >= bulk) resolve(`${got} in ${Math.round(performance.now() - from)} ms`) })
    stream.addEventListener('close', () => resolve(`only ${got}`))
  })
  ;(async () => {
    for (let k = 0; k < bulk; k += 16384) { if (!stream.send(new Uint8Array(Math.min(16384, bulk - k)))) await stream.onDrain() }
    await stream.close()
  })()
  while (performance.now() - from < secs * 1000) {
    const due = Math.floor((performance.now() - from) * rate / 1000) - (s.sent - mine.sent)
    for (let i = 0; i < due; i++) await ask(200)
    await sleep(1)
  }
  await sleep(1000)
  rtts.sort((a, b) => a - b)
  await tell(`asked sent=${s.sent - mine.sent} back=${s.back - mine.back} late=${s.late} median_ms=${rtts[rtts.length >> 1]?.toFixed(1)} answered=${s.answered} wrong=${s.wrong} empty=${s.empty} longest=${s.longest} stream ${await echoed}`)
  await node.stop()
  await tell('done')
} catch (e) {
  await tell(`error ${e.name}: ${e.message} ${e.cause ?? ''}`)
  await tell('failed')
}
