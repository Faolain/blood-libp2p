// Two faults that pages of js-libp2p have in WebKit, and ours don't. `watchFaults` has to be a page's first script. Then
// `faultOf` names the one that it has met, if any:
// - WebKit never tells a page that a channel has opened if the page was making it just as SCTP came up. js-libp2p does that when it is called.
// - When it calls, @libp2p/webrtc before 8.0.4 waits for good for its channel "init" to open if the peer has closed that before the page goes
//   on after "connected". Helia 7.2.2 still brings 7.0.6.
export function watchFaults () {
  const waiting = globalThis.unopened = new Map()
  globalThis.RTCPeerConnection = class extends RTCPeerConnection {
    createDataChannel (...args) {
      const channel = super.createDataChannel(...args)
      if (this.connectionState === 'connected') {
        const key = {}
        waiting.set(key, Date.now())
        channel.addEventListener('open', () => waiting.delete(key))
      } else if (args[0] === 'init') {
        // Whoever doesn't wait closes the channel too, so only the peer has closed it if the page never did.
        const close = channel.close
        let closed = false
        channel.close = () => { closed = true; close.call(channel) }
        channel.addEventListener('close', () => { if (!closed) globalThis.initGone = true })
      }
      return channel
    }
  }
}
export const faultOf = (page, old = false) => page.evaluate(old => {
  if ([...unopened.values()].some(made => Date.now() - made > 2000)) return 'WebKit never told of an open channel'
  if (old && globalThis.initGone) return 'the old @libp2p/webrtc waits for "init", which is closed'
}, old).catch(() => {})

// Keep tracing off the critical path. Collect locally and read both pages
// after the assertion, including when the caller times out.
export function trace () {
  const log = globalThis.trace = []
  const record = (...args) => log.push([Date.now(), ...args].join(' '))
  let serial = 0
  function frame (data) {
    const b = new Uint8Array(data.buffer ?? data, data.byteOffset, data.byteLength)
    return b.length + ':' + Array.from(b.slice(0, 55), v => v >= 32 && v <= 126 ? String.fromCharCode(v) : '[' + v + ']').join('')
  }
  function observe (dc, side) {
    const id = ++serial
    const note = (...args) => record(id, dc.id, ...args)
    note(side, dc.label, dc.readyState)
    for (const type of ['open', 'closing', 'close', 'error']) dc.addEventListener(type, () => note(type))
    dc.addEventListener('message', e => note('recv', frame(e.data)))
    const send = dc.send.bind(dc)
    dc.send = data => { note('send', frame(data)); send(data) }
    const close = dc.close.bind(dc)
    dc.close = () => { note('close()', dc.readyState); close() }
    return dc
  }
  // What the browser itself says of its channels, in case an event got lost on the way to the page.
  const peers = []
  globalThis.channelStats = async () => {
    const rows = []
    for (const [i, pc] of peers.entries()) {
      for (const s of (await pc.getStats()).values()) {
        if (s.type === 'data-channel') rows.push([i, pc.connectionState, s.label, s.dataChannelIdentifier, s.state, 'sent', s.messagesSent, 'received', s.messagesReceived].join(' '))
      }
    }
    return rows
  }
  globalThis.RTCPeerConnection = class extends RTCPeerConnection {
    constructor (...args) {
      super(...args)
      peers.push(this)
      this.addEventListener('connectionstatechange', () => record('state', this.connectionState))
      this.addEventListener('datachannel', e => observe(e.channel, 'incoming'))
    }
    createDataChannel (...args) { return observe(super.createDataChannel(...args), 'outgoing') }
  }
}
