import * as errors from './errors.js'
import { link, moduleForPage } from './host.js'
export { multiaddr, isMultiaddr, registry, V } from './multiaddr.js'

// Errors that js-libp2p throws without exporting their classes
const internal = {
  MissingServiceError: 'Missing service',
  UnmetServiceDependenciesError: 'Unmet service dependencies',
  NoContentRoutersError: 'No content routers available',
  NoPeerRoutersError: 'No peer routers available',
  QueriedForSelfError: 'Should not try to find self',
  UnhandledProtocolError: 'Unhandled protocol error',
  DuplicateProtocolHandlerError: 'Duplicate protocol handler error',
  DialDeniedError: 'Dial denied error',
  UnsupportedListenAddressError: 'No transport was configured to listen on this address',
  UnsupportedListenAddressesError: 'Configured listen addresses could not be listened on',
  NoValidAddressesError: 'No valid addresses',
  ConnectionInterceptedError: 'Connection intercepted',
  ConnectionDeniedError: 'Connection denied',
  MuxerUnavailableError: 'Stream is not multiplexed',
  EncryptionFailedError: 'Encryption failed',
  TransportUnavailableError: 'Transport unavailable'
}
export function error (name, message) {
  if (Object.hasOwn(errors, name)) return new errors[name](message)
  return Object.assign(new Error(message ?? internal[name] ?? name), { name })
}
const encoder = new TextEncoder()
const decoder = new TextDecoder()
export const bytes = x => typeof x === 'string' ? encoder.encode(x) : x instanceof Uint8Array ? x : x.subarray()
export const text = x => decoder.decode(x)
export const equal = (a, b) => a.length === b?.length && a.every((v, i) => v === b[i])

// Separate instance for synchronous conversions, including calls made by a
// listener while a node is polling. No socket or clock access here.
const mod = await moduleForPage()
let output
const env = Object.fromEntries(WebAssembly.Module.imports(mod).map(({ name }) => [name, () => { throw Error(name) }]))
env.web_random = (p, n) => {
  try { crypto.getRandomValues(new Uint8Array(codec.memory.buffer, p, n)); return 1 } catch { return 0 }
}
env.web_result = (p, n) => output.push(new Uint8Array(codec.memory.buffer, p, n).slice())
const codec = new WebAssembly.Instance(mod, { env }).exports
codec.__wasm_call_ctors?.()

export function invoke (fn, value, message, ...more) {
  const inputs = [value, message, ...more].map((input = new Uint8Array()) => bytes(input))
  const size = inputs.reduce((n, data) => n + data.length, 0)
  if (size > 16777216) throw RangeError('Input too large')
  const p = codec.blood_alloc(size || 1, 16) >>> 0
  if (!p) throw RangeError('Allocation failed')
  try {
    const buf = new Uint8Array(codec.memory.buffer, p, size)
    let at = 0
    const places = inputs.flatMap(data => {
      buf.set(data, at)
      at += data.length
      return [p + at - data.length, data.length]
    })
    output = []
    const code = fn(codec, ...places)
    return [code, output]
  } finally {
    output = undefined
    new Uint8Array(codec.memory.buffer, p, size).fill(0)
    codec.blood_free(p, size || 1)
  }
}

export function convert (op, value, message) {
  const [code, result] = invoke((e, ...args) => e.web_codec(op, ...args), value, message)
  if (code < 0) throw error(op < 4 ? 'InvalidPeerIdError' : 'InvalidParametersError')
  return op === 6 ? code === 1 : op === 10 || op === 15 ? code : result
}

const loaded = new Map()
/** Brings a part into this instance. `forPeer` as in moduleForPage */
export function bring (part, forPeer) {
  if (!loaded.has(part)) {
    const coming = moduleForPage(part, forPeer).then(module => { link(module, codec) })
    coming.catch(() => { loaded.delete(part) })
    loaded.set(part, coming)
  }
  return loaded.get(part)
}
/** Whether signing and checking with a key of this type takes a part of its own */
export const isRare = type => type === 'RSA' || type === 'ECDSA'

export * from './keys.js'
