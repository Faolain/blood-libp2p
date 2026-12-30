import assert from 'node:assert/strict'
import test from 'node:test'
import { sessions } from '../sessions.js'
import { rtc } from '../rtc.js'

// The caller's browser can recycle an ID as soon as close starts, even
// while the peer is still delivering the original datachannel event.
class Channel {
  constructor (label) { this.label = label }
  readyState = 'connecting'
  open () { this.readyState = 'open'; this.onopen?.() }
  close () { this.readyState = 'closing' }
}

class Peer {
  createDataChannel (label) {
    const dc = new Channel(label)
    if (label === 'init') {
      dc.id = 1
      this.bootstrap = dc
    } else {
      dc.id = this.bootstrap?.readyState === 'closing' ? 1 : 3
      this.stream = dc
    }
    return dc
  }
  async createOffer () { return { type: 'offer', sdp: '' } }
  async setLocalDescription () {}
  close () { this.closed = true }
}

function call (answering, incoming = () => assert.fail('init handed to the swarm')) {
  const s = {}
  let peer
  globalThis.RTCPeerConnection = class extends Peer {
    constructor () { super(); peer = this }
  }
  rtc(s, {}, null, answering, () => {}, incoming, () => assert.fail('call failed'), () => [0, [new Uint8Array()]])
  return { s, peer }
}

test('caller cannot recycle the init ID for Ping before the peer responds', async () => {
  const { s, peer } = call(false, () => {})
  const init = peer.bootstrap
  init.open()
  const reverse = new Channel('')
  peer.ondatachannel({ channel: reverse })
  reverse.open()
  reverse.onmessage({ data: new ArrayBuffer(0) })
  await s.wt.createBidirectionalStream()
  assert.notEqual(peer.stream.id, init.id)
  peer.stream.open()
  peer.stream.onmessage({ data: new ArrayBuffer(0) })
  assert.equal(init.readyState, 'closing')
  s.wt.close()
  assert.ok(peer.closed)
})

test('answerer starts the reciprocal reset before a queued close can win', () => {
  const { s, peer } = call(true)
  const init = new Channel('init')
  // Firefox exposes an open channel before dispatching its open event.
  init.readyState = 'open'
  peer.ondatachannel({ channel: init })
  assert.equal(init.readyState, 'closing')
  s.wt.close()
  assert.ok(peer.closed)
})

test('incoming WebRTC stream keeps the first write in wasm until the opener sends', async () => {
  let peer
  globalThis.RTCPeerConnection = class extends Peer {
    constructor () { super(); peer = this }
  }
  const frame = Uint8Array.of(7)
  const codec = fn => {
    const op = fn({ web_rtc: op => op })
    return op === 8 ? [1, [Uint8Array.of(4), frame]] : [1, [frame]]
  }
  const { imports: host, stop } = sessions(() => frame, () => {}, () => ({ options: {} }), codec)
  const conn = host.web_call(1, 1)
  const dc = new Channel('')
  const sent = []
  dc.send = bytes => sent.push(bytes)
  dc.readyState = 'open'
  peer.ondatachannel({ channel: dc })
  host.web_session_proven(conn, 0, 1)
  await new Promise(resolve => setImmediate(resolve))
  const event = host.web_next(1)
  assert.equal(event & 15n, 2n)
  const stream = (event >> 4n) & 0xfffffffn
  // Blink sets readyState to open before the network layer is ready.
  assert.equal(host.web_put(conn, stream, 0, 1), 0)
  dc.open()
  assert.equal(host.web_put(conn, stream, 0, 1), 0)
  assert.deepEqual(sent, [])
  dc.onmessage({ data: frame.buffer })
  await Promise.resolve()
  assert.equal(host.web_next(1) & 15n, 3n)
  assert.equal(host.web_next(1) & 15n, 4n)
  assert.equal(host.web_put(conn, stream, 0, 1), 1)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(sent, [frame])
  stop()
})

// WebKit often tells of the peer's first stream before it says "connected". The swarm knows no such connection yet, and reset the stream.
// Over WebRTC Direct the stream can overtake the last message of Noise, and that ended the connection.
for (const direct of [false, true]) {
  test('a stream that comes before the connection is known waits for it, direct ' + direct, async () => {
    let peer
    globalThis.RTCPeerConnection = class extends Peer {
      constructor () { super(); peer = this }
      async setRemoteDescription () {}
    }
    const { imports: host, stop } = sessions(() => new Uint8Array(1), () => {}, () => ({ options: {} }), () => [0, [new Uint8Array(1), new Uint8Array(1), new Uint8Array(1)]])
    const conn = direct ? host.web_direct(1, 0, 1) : host.web_call(1, 0)
    const settle = () => new Promise(resolve => setImmediate(resolve))
    const events = () => { const all = []; for (let e; (e = host.web_next(1));) all.push(Number(e & 15n)); return all }
    await settle()
    events()
    const dc = Object.assign(new Channel(''), { readyState: 'open', send () {} })
    peer.ondatachannel({ channel: dc })
    dc.onmessage({ data: Uint8Array.of(7).buffer })
    await settle()
    assert.deepEqual(events(), [])
    assert.equal(dc.readyState, 'open')
    host.web_session_proven(conn, 0, 1)
    await settle()
    assert.equal(events()[0], 2)
    stop()
  })
}

for (const event of ['open', 'close']) {
  test('caller waits for SCTP setup before opening streams, init ' + event, async () => {
    const { s, peer } = call(false)
    peer.connectionState = 'connected'
    peer.onconnectionstatechange()
    const first = s.wt.createBidirectionalStream()
    await Promise.resolve()
    assert.equal(peer.stream, undefined)
    const init = peer.bootstrap
    if (event === 'open') init.open()
    else { init.readyState = 'closed'; init.onclose() }
    await first
    assert.ok(peer.stream)
    s.wt.close()
  })
}

// WebKit never opens a channel that was made before SCTP was up, and identify was the first to be lost.
for (const first of ['init', '', undefined]) {
  test('the other side opens streams once SCTP has shown itself, first channel ' + first, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const { s, peer } = call(true, () => {})
    peer.connectionState = 'connected'
    peer.onconnectionstatechange()
    const made = s.wt.createBidirectionalStream()
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(peer.stream, undefined)
    if (first === undefined) t.mock.timers.tick(1000)
    else peer.ondatachannel({ channel: Object.assign(new Channel(first), { readyState: 'open' }) })
    await made
    assert.ok(peer.stream)
    s.wt.close()
  })
}
