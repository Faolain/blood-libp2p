// Protobuf messages over a stream of the page
import { error } from './values.js'
import { varint } from './store.js'
import { reader } from './mss.js'
import { join } from './util.js'

const tooLong = () => error('InvalidDataLengthError', 'Message length too long')
// A message behind its length, which takes at most four bytes
const frame = most => buf => {
  const end = buf.subarray(0, 4).findIndex(b => b < 128)
  if (end < 0) {
    if (buf.length >= 4) throw tooLong()
    return
  }
  const size = buf.subarray(0, end + 1).reduceRight((n, b) => n * 128 + (b & 127), 0)
  if (size > most) throw tooLong()
  if (buf.length > end + size) return [buf.slice(end + 1, end + 1 + size), end + 1 + size]
}
export const messages = (stream, most) => reader(stream, frame(most))
export const framed = data => join(Uint8Array.from(varint(data.length)), data)
export async function write (stream, data, signal) {
  if (!stream.send(framed(data))) await stream.onDrain({ signal })
}
// Ends the stream with the error if `fn` fails.
export async function during (stream, fn) {
  try { return await fn() } catch (err) {
    stream.abort(err)
    throw err
  }
}
