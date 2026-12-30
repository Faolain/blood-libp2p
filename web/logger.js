// Prints what is switched on with enable(), or with `localStorage.debug` before the page loads, the way js-libp2p does.
import { check } from './options.js'
import { base32, base58 } from './keys.js'

const storage = (() => { try { return globalThis.localStorage } catch {} })()
let names = []
let skips = []
export function enable (namespaces) {
  try { namespaces ? storage?.setItem('debug', namespaces) : storage?.removeItem('debug') } catch {}
  names = []
  skips = []
  for (const word of String(namespaces ?? '').split(/[\s,]+/)) {
    const pattern = word.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*?')
    if (word[0] === '-') skips.push(RegExp('^' + pattern.slice(1) + '$'))
    else if (word) names.push(RegExp('^' + pattern + '$'))
  }
}
export function disable () { enable('') }
export function enabled (name) {
  return name.endsWith('*') || (!skips.some(r => r.test(name)) && names.some(r => r.test(name)))
}
try { enable(storage?.getItem('debug')) } catch {}

function described (err, indent) {
  const message = err.message?.trim()
  const stack = err.stack?.trim().split('\n').join('\n' + indent)
  if (!stack) return message || String(err)
  return !message || err.stack.includes(message) ? stack : message + '\n' + indent + stack
}
function report (err, indent = '') {
  const own = described(err, indent)
  if (err.name !== 'AggregateError' || !Array.isArray(err.errors)) return own
  if (!err.errors.length) return own + '\n' + indent + '[Error list was empty]'
  const deeper = '\n' + indent + '    '
  return own + deeper + err.errors.map(e => report(e, indent + '    ')).join(deeper)
}
const formatters = {
  b: base58, t: data => base32(data).slice(1), m: data => btoa(String.fromCharCode(...data)).replaceAll('=', ''),
  p: String, c: String, k: String, a: String, e: err => report(err)
}
function format (letter, value) {
  if (letter === 'j') { try { return JSON.stringify(value) } catch (err) { return '[UnexpectedJSONParseError]: ' + err.message } }
  return value == null ? 'undefined' : formatters[letter](value)
}

const colours = '00C00F03C03F06C06F09C09F0C00C30C60C90CC0CF30C30F33C33F36C36F39C39F3C03C33C63C93CC3CF60C60F63C63F6C06C390C90F93C93F9C09C3C00C03C06C09C0CC0FC30C33C36C39C3CC3FC60C63C90C93CC0CC3F00F03F06F09F0CF0FF30F33F36F39F3CF3FF60F63F90F93FC0FC3'
function colour (name) {
  let hash = 0
  for (let i = 0; i < name.length; i++) hash = (hash << 5) - hash + name.charCodeAt(i) | 0
  const at = Math.abs(hash) % (colours.length / 3) * 3
  return '#' + [...colours.slice(at, at + 3)].map(c => c + c).join('')
}
const agent = globalThis.navigator?.userAgent ?? ''
const colourful = !/(edge|trident)\/\d+/i.test(agent) && /(firefox|applewebkit)\/\d+/i.test(agent)
const units = [['y', 31557600000], ['mo', 2629800000], ['w', 604800000], ['d', 86400000], ['h', 3600000], ['m', 60000], ['s', 1000]]
function ago (ms) {
  const unit = units.find(([, size]) => ms >= size)
  return unit ? Math.round(ms / unit[1]) + unit[0] : ms + 'ms'
}

function printer (namespace, options, on = () => enabled(namespace)) {
  let forced, last
  function print (...args) {
    if (!print.enabled) return
    const now = Date.now()
    print.diff = now - (last || now)
    last = now
    if (args[0] instanceof Error) args[0] = args[0].stack ?? args[0].message
    if (typeof args[0] !== 'string') args.unshift('%O')
    let index = 0
    let own = 0
    args[0] = args[0].replace(/%([a-zA-Z%])/g, (match, letter) => {
      if (letter === '%') return '%'
      index++
      if (letter === 'j' || formatters[letter]) return format(letter, args.splice(index--, 1)[0])
      if (letter === 'c') own = index
      return match
    })
    if (print.useColors) {
      const css = 'color: ' + print.color
      const count = args[0].match(/%[a-zA-Z]/g)?.length ?? 0
      args[0] = `%c${namespace} %c${args[0]}%c +${ago(print.diff)}`
      args.splice(1, 0, css, 'color: inherit')
      args.splice(count + 3, 0, css)
    } else args[0] = `${namespace} ${args[0]} +${ago(print.diff)}`
    options?.onLog?.(...args)
    ;(print.log ?? console.debug).apply(print, args)
  }
  Object.defineProperty(print, 'enabled', { enumerable: true, get: () => forced ?? on(), set: x => { forced = x } })
  return Object.assign(print, {
    namespace, color: colour(namespace), useColors: colourful, diff: 0, destroy () {},
    extend: (more, between = ':') => Object.assign(printer(namespace + between + more), { log: print.log })
  })
}
export function logger (name, options) {
  check('logger', options, ['onLog', 'prefixLength', 'suffixLength'])
  // Traces only come if somebody asks for them by name.
  const traced = enabled(name + ':trace') && names.some(r => String(r).includes(':trace'))
  return Object.assign(printer(name, options), {
    error: printer(name + ':error', options),
    trace: printer(name + ':trace', options, () => traced && enabled(name + ':trace')),
    newScope: scope => logger(name + ':' + scope, options)
  })
}
export const defaultLogger = options => ({ forComponent: name => logger(name, options) })
export const prefixLogger = (prefix, options) => ({ forComponent: name => logger(prefix + ':' + name, options) })
export function peerLogger (peer, { prefixLength = 2, suffixLength = 4, ...options } = {}) {
  const id = String(peer)
  return prefixLogger(id.slice(0, prefixLength) + '…' + id.slice(id.length - suffixLength), options)
}
