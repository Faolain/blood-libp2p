// Runs in a page before anything else and reads along on its data channels, so that a transfer that stops can say where it stands.
export function watchChannels () {
  const Native = globalThis.RTCPeerConnection
  if (!Native) return
  const rows = []
  const peers = []
  // Adds up frames of the WebRTC transport: 1 is a flag, 2 are contents, 45325 is our credit (docs/DEVIATIONS.md).
  const reader = () => {
    const sum = { bytes: 0, flags: [], credit: undefined, at: undefined }
    let rest = new Uint8Array()
    const number = at => {
      let value = 0
      for (let scale = 1; at < rest.length; scale *= 128) {
        const byte = rest[at++]
        value += (byte & 127) * scale
        if (byte < 128) return [value, at]
      }
    }
    sum.add = data => {
      sum.at = performance.now()
      const add = new Uint8Array(data.buffer ?? data, data.byteOffset ?? 0, data.byteLength)
      const all = new Uint8Array(rest.length + add.length)
      all.set(rest)
      all.set(add, rest.length)
      rest = all
      while (true) {
        const [size, start] = number(0) ?? []
        if (start === undefined || rest.length < start + size) return
        for (let at = start; at < start + size;) {
          const [tag, next] = number(at)
          const [value, end] = number(next)
          at = tag % 8 === 2 ? end + value : end
          if (tag >> 3 === 1) sum.flags.push(value)
          else if (tag >> 3 === 2) sum.bytes += value
          else if (tag >> 3 === 45325) sum.credit = value
        }
        rest = rest.slice(start + size)
      }
    }
    return sum
  }
  const follow = (dc, side) => {
    const row = { dc, side, out: reader(), in: reader() }
    rows.push(row)
    dc.addEventListener('message', ({ data }) => row.in.add(data))
    dc.send = data => { row.out.add(data); return RTCDataChannel.prototype.send.call(dc, data) }
    return dc
  }
  globalThis.RTCPeerConnection = class extends Native {
    constructor (...args) {
      super(...args)
      peers.push(this)
      this.addEventListener('datachannel', ({ channel }) => follow(channel, 'theirs'))
    }
    createDataChannel (...args) { return follow(super.createDataChannel(...args), 'ours') }
  }
  // Whether either side has ever raised the other's credit: theirs for us, ours for them
  globalThis.credits = () => ['in', 'out'].map(way => rows.some(row => row[way].credit !== undefined))
  const ago = at => at === undefined ? 'never' : Math.round(performance.now() - at) + ' ms ago'
  globalThis.standing = node => ({
    peers: peers.map(pc => [pc.connectionState, pc.sctp?.state].join(' ')),
    channels: rows.filter(({ dc }) => dc.readyState !== 'closed').map(({ dc, side, out, in: input }) => ({
      id: dc.id, side, state: dc.readyState, buffered: dc.bufferedAmount,
      sent: out.bytes, maySend: input.credit, lastSent: ago(out.at), flagsSent: out.flags,
      got: input.bytes, mayGet: out.credit, lastGot: ago(input.at), flagsGot: input.flags
    })),
    streams: node?.getConnections().flatMap(c => c.streams.map(s => [c.status, s.protocol, s.direction, s.status, 'read', s.readStatus, s.readBufferLength, 'write', s.writeStatus, s.writeBufferLength, s.writableNeedsDrain ? 'waits' : 'free', 'other', s.remoteWriteStatus].join(' ')))
  })
}
