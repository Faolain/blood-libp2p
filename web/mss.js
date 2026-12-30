import { error, bytes, text } from './values.js'
import { race, join } from './util.js'

// Negotiation in the page, for connections whose encryption or muxer is the page's own
const id = '/multistream/1.0.0'
// Reads a stream one part at a time, and leaves the rest to who comes next. `take` finds the part at the start of what there is, and
// its length on the wire.
export function reader (stream, take) {
  const waiting = []
  let buf = new Uint8Array()
  let failure
  const receive = ({ data }) => { buf = join(buf, bytes(data)); serve() }
  const end = evt => { failure = evt.error; serve() }
  const over = () => (stream.remoteWriteStatus === 'closed' || stream.status !== 'open') && !stream.readBufferLength
  function serve () {
    while (waiting.length) {
      try {
        const [part, size] = take(buf) ?? []
        if (size) {
          buf = buf.slice(size)
          waiting.shift().resolve(part)
        } else if (failure || over()) throw failure ?? error('UnexpectedEOFError', 'Unexpected EOF')
        else return
      } catch (err) { waiting.shift().reject(err) }
    }
  }
  stream.addEventListener('message', receive)
  for (const type of ['close', 'remoteCloseWrite']) stream.addEventListener(type, end)
  return {
    read: signal => race(new Promise((resolve, reject) => { waiting.push({ resolve, reject }); serve() }), signal),
    done () {
      stream.removeEventListener('message', receive)
      for (const type of ['close', 'remoteCloseWrite']) stream.removeEventListener(type, end)
      if (buf.length) stream.push(buf)
    }
  }
}
function line (buf) {
  const long = buf[0] > 127
  const size = long ? (buf[0] & 127) | buf[1] << 7 : buf[0]
  const from = long ? 2 : 1
  if (buf.length < from || size === undefined) return
  if (size > 1024 || !size || (long && buf[1] > 127)) throw error('InvalidDataLengthError', 'Invalid protocol length')
  if (buf.length < from + size) return
  const found = text(buf.subarray(from, from + size))
  if (!found.endsWith('\n')) throw error('InvalidMessageError', 'Missing newline')
  return [found.trimEnd(), from + size]
}
const frame = line => {
  const data = [...typeof line === 'string' ? bytes(line) : line.flatMap(frame), 10]
  return data.length > 127 ? [data.length & 127 | 128, data.length >> 7, ...data] : [data.length, ...data]
}
async function talk (stream, signal, fn) {
  const input = reader(stream, line)
  const write = async (...lines) => { if (!stream.send(Uint8Array.from(lines.flatMap(frame)))) await stream.onDrain?.({ signal }) }
  try { return await fn(() => input.read(signal), write) } finally { input.done() }
}

export const select = (stream, protocols, { signal } = {}) => talk(stream, signal, async (read, write) => {
  for (const [i, protocol] of protocols.entries()) {
    await write(...i ? [] : [id], protocol)
    if (!i && await read() !== id) break
    if (await read() === protocol) return protocol
  }
  throw error('UnsupportedProtocolError', `Protocol selection failed - could not negotiate ${protocols}`)
})
export const handle = (stream, protocols, { signal } = {}) => talk(stream, signal, async (read, write) => {
  for (let greeted = false; ; greeted = true) {
    const line = await read()
    if (!greeted && line !== id) throw error('ProtocolError', 'First message was not the multistream-select header')
    if (line === 'ls') await write(protocols)
    else if (line === id || protocols.includes(line)) await write(line)
    else await write('na')
    if (protocols.includes(line)) return line
  }
})
