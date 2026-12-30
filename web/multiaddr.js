import { invoke, text, error } from './values.js'

const symbol = Symbol.for('@multiformats/multiaddr')
export const V = -1
// Codes, names and sizes in bits. Values are converted by the package p2p.multi.
const table = [[4, 'ip4', 32], [6, 'tcp', 16], [273, 'udp', 16], [33, 'dccp', 16], [41, 'ip6', 128], [42, 'ip6zone', V],
  [43, 'ipcidr', 8], [53, 'dns', V], [54, 'dns4', V], [55, 'dns6', V], [56, 'dnsaddr', V], [132, 'sctp', 16], [301, 'udt'],
  [302, 'utp'], [400, 'unix', V], [421, 'p2p', V], [444, 'onion', 96], [445, 'onion3', 296], [446, 'garlic64', V],
  [447, 'garlic32', V], [448, 'tls'], [449, 'sni', V], [454, 'noise'], [460, 'quic'], [461, 'quic-v1'], [465, 'webtransport'],
  [466, 'certhash', V], [480, 'http'], [481, 'http-path', V], [443, 'https'], [477, 'ws'], [478, 'wss'],
  [479, 'p2p-websocket-star'], [277, 'p2p-stardust'], [275, 'p2p-webrtc-star'], [276, 'p2p-webrtc-direct'],
  [280, 'webrtc-direct'], [281, 'webrtc'], [290, 'p2p-circuit'], [777, 'memory', V]]

function varint (n) {
  const out = []
  for (; n > 127; n = Math.floor(n / 128)) out.push(n % 128 + 128)
  return [...out, n]
}
function readVarint (buf, at) {
  for (let n = 0, unit = 1, i = at; i < buf.length && i < at + 7; i++, unit *= 128) {
    n += (buf[i] & 127) * unit
    if (buf[i] < 128) return [n, i + 1]
  }
  throw error('InvalidMultiaddrError')
}
const frame = ({ code, size }, value) => Uint8Array.of(...varint(code), ...size === V ? varint(value.length) : [], ...value)
// Where the component at an offset has its value, and where the next one starts
function locate (buf, at) {
  const [code, next] = readVarint(buf, at)
  const codec = registry.getProtocol(code)
  const [length, from] = codec.size === V ? readVarint(buf, next) : [(codec.size ?? 0) / 8, next]
  if (from + length > buf.length) throw error('InvalidMultiaddrError')
  return { codec, from, to: from + length }
}

class Registry {
  #codes = new Map()
  #names = new Map()
  getProtocol (key) {
    const codec = (typeof key === 'string' ? this.#names : this.#codes).get(key)
    if (!codec) throw error('UnknownProtocolError', `Protocol ${key} was unknown`)
    return codec
  }
  addProtocol (codec) {
    this.#codes.set(codec.code, codec)
    for (const name of [codec.name, ...codec.aliases ?? []]) this.#names.set(name, codec)
  }
  removeProtocol (code) {
    const codec = this.#codes.get(code)
    this.#codes.delete(code)
    for (const name of codec ? [codec.name, ...codec.aliases ?? []] : []) this.#names.delete(name)
  }
}
export const registry = new Registry()

const invalid = message => { throw error('ValidationError', message) }
function port (value) {
  if (String(parseInt(value)) !== value) invalid('Value must be an integer')
  if (value < 0) invalid('Value must be a positive integer, or zero')
  if (value > 65535) invalid('Value must be smaller than or equal to 65535')
}
function ip6 (value) {
  try { return new URL(`http://[${value}]`).hostname.slice(1, -1) } catch { throw error('InvalidMultiaddrError', `Invalid IPv6 address "${value}"`) }
}
const native = Symbol('Blood codec')
for (const [code, name, size] of table) {
  const codec = { code, name }
  // js-libp2p keeps names of memory addresses as text.
  if (code === 777) codec.size = size
  else if (size !== undefined) {
    const convert = (op, data) => {
      const [status, [raw, , part]] = invoke((e, ...args) => e.web_codec(op, ...args), data)
      if (status < 0) throw error('InvalidMultiaddrError', `Invalid ${name} value`)
      const value = text(part).split('/')[2]
      return { bytes: raw, value: codec.stringToValue?.(value) ?? value }
    }
    codec.size = size
    codec[native] = value => convert(0, '/' + name + '/' + (codec.valueToString?.(value) ?? value))
    codec.valueToBytes = value => {
      const { bytes } = codec[native](value)
      return bytes.slice(locate(bytes, 0).from)
    }
    codec.bytesToValue = value => convert(1, frame(codec, value)).value
  }
  registry.addProtocol(codec)
}
for (const name of ['tcp', 'udp', 'dccp', 'sctp']) registry.getProtocol(name).validate = port
registry.getProtocol('ip4').validate = value => {
  if (!/^(\d{1,3}\.){3}\d{1,3}$/.test(value) || value.split('.').some(n => n > 255)) invalid(`Invalid IPv4 address "${value}"`)
}
registry.getProtocol('ip6').stringToValue = ip6
registry.getProtocol('unix').stringToValue = decodeURIComponent
registry.getProtocol('unix').valueToString = encodeURIComponent
registry.getProtocol('http-path').stringToValue = value => '/' + decodeURIComponent(value)
registry.getProtocol('http-path').valueToString = value => encodeURIComponent(value.slice(1))
const p2p = registry.getProtocol('p2p')
p2p.aliases = ['ipfs']
registry.addProtocol(p2p)

function parse (input) {
  const parts = input.replace(/\/\/+/, '/').replace(/\/+$/, '').split('/')
  if (parts.shift() && input !== '') throw error('InvalidMultiaddrError', 'String multiaddr must start with "/"')
  const out = []
  while (parts.length) {
    const name = parts.shift()
    const codec = registry.getProtocol(name)
    const c = { code: codec.code, name: codec.name }
    if (codec.size) {
      const value = parts.shift()
      if (!value) throw error('InvalidMultiaddrError', `Component ${name} was missing value`)
      c.value = codec.stringToValue?.(value) ?? value
    }
    out.push(c)
  }
  return out
}
// Bad values are refused here, not when somebody first asks for the bytes.
function encode (component) {
  const codec = registry.getProtocol(component.code)
  const { value } = component
  if (value == null) return { ...component, bytes: component.bytes ?? Uint8Array.from(varint(codec.code)) }
  codec.validate?.(value)
  if (codec[native]) return { ...component, ...codec[native](value) }
  return { ...component, bytes: frame(codec, codec.valueToBytes?.(value) ?? new TextEncoder().encode(value)) }
}
function decode (buf) {
  const out = []
  for (let at = 0; at < buf.length;) {
    const { codec, from, to } = locate(buf, at)
    const c = { code: codec.code, name: codec.name, bytes: buf.slice(at, to) }
    if (codec.size) c.value = codec.bytesToValue?.(buf.subarray(from, to)) ?? text(buf.subarray(from, to))
    out.push(c)
    at = to
  }
  return out
}

class Multiaddr {
  [symbol] = true
  #components
  #bytes
  // Whether the page has the bytes, and the components show theirs
  #shown = false
  constructor (input) {
    if (input instanceof Uint8Array) {
      this.#components = decode(input)
      this.#shown = true
    } else if (typeof input === 'string') this.#components = parse(input).map(encode)
    else if (Array.isArray(input)) this.#components = input.map(c => encode({ name: registry.getProtocol(c.code ?? c.name).name, code: registry.getProtocol(c.code ?? c.name).code, ...c }))
    else throw error('InvalidMultiaddrError', 'Must be a string, Uint8Array, Component[], or another Multiaddr')
  }
  get bytes () {
    this.#shown = true
    this.#bytes ??= Uint8Array.from(this.#components.flatMap(c => [...c.bytes]))
    return this.#bytes
  }
  toString () {
    return '/' + this.#components.flatMap(({ code, name, value }) =>
      value == null ? name : [name, registry.getProtocol(code).valueToString?.(value) ?? value]).join('/')
  }
  toJSON () { return this.toString() }
  getComponents () {
    return this.#components.map(({ bytes, ...c }) => this.#shown ? { ...c, bytes } : c)
  }
  encapsulate (addr) { return new Multiaddr([...this.#components, ...multiaddr(addr).getComponents()]) }
  decapsulate (addr) {
    const all = this.toString()
    const at = all.lastIndexOf(String(addr))
    if (at < 0) throw error('InvalidParametersError', `Address ${all} does not contain subaddress: ${addr}`)
    return new Multiaddr(all.slice(0, at))
  }
  decapsulateCode (code) {
    const at = this.#components.findLastIndex(c => c.code === code)
    return new Multiaddr(this.#components.slice(0, at < 0 ? undefined : at))
  }
  equals (addr) {
    const other = addr?.bytes
    return this.bytes.length === other?.length && this.#bytes.every((x, i) => x === other[i])
  }
  [Symbol.for('nodejs.util.inspect.custom')] () { return `Multiaddr(${this})` }
}

export const isMultiaddr = x => Boolean(x?.[symbol])
export const multiaddr = input => new Multiaddr(isMultiaddr(input) ? input.getComponents() : input ?? '/')
