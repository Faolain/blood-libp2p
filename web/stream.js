import { error, bytes } from './values.js'

export class Events extends EventTarget {
  #listeners = new Map()
  addEventListener (type, fn, opts) {
    if (!fn || opts?.signal?.aborted) return
    const map = this.#listeners.get(type) ?? new Map()
    if (map.has(fn)) return
    this.#listeners.set(type, map)
    const wrapper = ev => {
      if (opts?.once) this.removeEventListener(type, fn)
      if (typeof fn === 'function') fn.call(this, ev)
      else fn.handleEvent(ev)
    }
    map.set(fn, wrapper)
    opts?.signal?.addEventListener('abort', () => this.removeEventListener(type, fn), { once: true })
    super.addEventListener(type, wrapper)
    if (type === 'message' && this.readBufferLength) queueMicrotask(() => this.flushRead())
  }
  removeEventListener (type, fn) {
    const map = this.#listeners.get(type)
    if (map?.has(fn)) super.removeEventListener(type, map.get(fn))
    map?.delete(fn)
  }
  listenerCount (type) { return this.#listeners.get(type)?.size ?? 0 }
  safeDispatchEvent (type, init) { return this.dispatchEvent(new CustomEvent(type, init)) }
  emit (type, detail) { this.safeDispatchEvent(type, { detail }) }
}

export function deferred (signal, cancel) {
  let resolve, reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  const abort = () => { reject(signal.reason); cancel?.() }
  if (signal?.aborted) abort()
  else signal?.addEventListener('abort', abort, { once: true })
  return { resolve, reject, promise: promise.finally(() => signal?.removeEventListener('abort', abort)) }
}

export const log = Object.assign(() => {}, { error () {}, trace () {}, enabled: false, newScope: () => log })
export class StreamMessageEvent extends Event {
  constructor (data, init) { super('message', init); this.data = data }
}
export class StreamCloseEvent extends Event {
  constructor (local, error, init) { super('close', init); Object.assign(this, { local, error }) }
}
export class StreamAbortEvent extends StreamCloseEvent {
  constructor (error, init) { super(true, error, init) }
}
export class StreamResetEvent extends StreamCloseEvent {
  constructor (error, init) { super(false, error, init) }
}
export const closeEvent = err => new StreamCloseEvent(undefined, err)

// When data last came in on a connection, or made room for more that waits, by its muxer. Taking the first of it proves nothing: that only fills buffers.
const moves = new WeakMap()
export const moved = muxer => moves.set(muxer, Date.now())
export const lastMove = muxer => moves.get(muxer) ?? 0
// The sessions of sessions.js that carry muxers
const lines = new WeakMap()
export const follow = (muxer, line) => { if (line) lines.set(muxer, line) }
/** The bytes that the browser has received for a muxer, whole messages or not. NaN if it doesn't say */
export const heard = async muxer => {
  try { return await lines.get(muxer)?.heard() ?? NaN } catch { return NaN }
}

/** Whether a call is getting another path */
export const reviving = muxer => !!lines.get(muxer)?.reviving?.()

const gone = () => error('StreamClosedError', '')
const ended = status => status === 'closing' || status === 'closed'
const over = status => ['aborted', 'reset', 'closed'].includes(status)

export class Stream extends Events {
  status = 'open'
  readStatus = 'readable'
  writeStatus = 'writable'
  remoteWriteStatus = 'writable'
  remoteReadStatus = 'readable'
  timeline = { open: Date.now() }
  log = log
  // The limit of the data channel below, if that is what holds unread data.
  #maxRead = 4194304
  get maxReadBufferLength () { return this.#io.session?.inbox?.limit ?? this.#maxRead }
  set maxReadBufferLength (n) {
    this.#maxRead = n
    if (this.#io.session?.inbox) this.#io.session.inbox.limit = n
  }
  maxWriteBufferLength
  readBufferLength = 0
  writeBufferLength = 0
  writableNeedsDrain = false
  readableEnded = false
  #out = []
  #in = []
  #drains = new Set()
  #io
  #err
  constructor (id, protocol, direction, io, options = {}) {
    super()
    Object.assign(this, { id: String(id), protocol, direction })
    this.#io = io
    for (const k of ['maxReadBufferLength', 'maxWriteBufferLength', 'maxMessageSize', 'inactivityTimeout']) if (options[k] !== undefined) this[k] = options[k]
  }

  // Nothing ends an idle stream unless the page has set a limit.
  #timeout = Infinity
  #timer
  #lastActivity = Date.now()
  get inactivityTimeout () { return this.#timeout }
  set inactivityTimeout (value) {
    if (typeof value !== 'number' || !(value >= 0)) throw error('InvalidParametersError')
    this.#timeout = value
    clearTimeout(this.#timer)
    this.#checkIdle()
  }
  #checkIdle = () => {
    if (over(this.status) || !this.#timeout || this.#timeout === Infinity) return
    const remaining = this.#timeout - (Date.now() - this.#lastActivity)
    if (remaining <= 0) return this.abort(error('InactivityTimeoutError', 'Stream inactivity timeout'))
    this.#timer = setTimeout(this.#checkIdle, Math.min(2147483647, remaining))
    this.#timer.unref?.()
  }

  get writeBuffer () { return { byteLength: this.writeBufferLength } }
  send (data) {
    if (ended(this.writeStatus)) throw error('StreamStateError', `Cannot write to a stream that is ${this.writeStatus}`)
    this.#lastActivity = Date.now()
    let buf = bytes(data)
    if (!this.#out.length) {
      try { buf = buf.subarray(this.#io.write(buf)) } catch (err) {
        this.abort(err)
        throw err
      }
    }
    if (!buf.length) return !this.writableNeedsDrain
    this.#out.push(buf.slice())
    this.writeBufferLength += buf.length
    this.writableNeedsDrain = true
    if (this.writeBufferLength > this.maxWriteBufferLength) {
      this.abort(error('StreamBufferError', `Write buffer length of ${this.writeBufferLength} exceeded limit of ${this.maxWriteBufferLength}, write status is ${this.writeStatus}`))
    }
    return false
  }
  flushWrite () {
    while (this.#out.length) {
      const buf = this.#out[0]
      const n = this.#io.write(buf)
      if (n > 0) {
        this.#lastActivity = Date.now()
        this.#io.moved?.()
      }
      this.writeBufferLength -= n
      if (n < buf.length) { this.#out[0] = buf.subarray(n); return }
      this.#out.shift()
    }
    if (this.writableNeedsDrain) {
      this.writableNeedsDrain = false
      for (const wait of this.#drains) wait.resolve()
      this.safeDispatchEvent('drain')
    }
    this.safeDispatchEvent('idle')
  }
  async onDrain (opts) {
    if (this.writeStatus === 'closed') throw this.#err ?? gone()
    opts?.signal?.throwIfAborted()
    if (!this.writableNeedsDrain) return
    const wait = deferred(opts?.signal)
    this.#drains.add(wait)
    try { await wait.promise } finally { this.#drains.delete(wait) }
  }

  // Swarm signals readability on an empty-to-nonempty transition. Retain
  // that edge until the consumer makes room, withholding window credit.
  #pendingRead = false
  readable () {
    if (this.readBufferLength >= 65536 || (this.readStatus === 'paused' && this.readBufferLength)) {
      this.#pendingRead = true
      return
    }
    this.#pendingRead = false
    this.#io.read()
  }
  onData (buf) {
    if (buf.byteLength) this.#io.moved?.()
    if (!buf.byteLength || ended(this.readStatus)) return
    this.#lastActivity = Date.now()
    this.#in.push(buf)
    this.#hold(buf.byteLength)
    this.flushRead()
  }
  // Where nothing holds the sender back, what waits here counts towards the limit of the page.
  #hold (n) {
    this.readBufferLength += n
    this.#io.unread?.add(n)
  }
  push (data) { this.#give(data, 'push') }
  unshift (data) { this.#give(data, 'unshift') }
  #give (data, method) {
    if (ended(this.readStatus)) throw error('StreamStateError', `Cannot push data onto a stream that is ${this.readStatus}`)
    if (!data.byteLength) return
    this.#in[method](bytes(data))
    this.#hold(data.byteLength)
    if (this.readStatus === 'paused' || !this.listenerCount('message')) this.#checkFull()
    else setTimeout(() => this.flushRead())
  }
  #checkFull () {
    if (this.readBufferLength > this.maxReadBufferLength) {
      this.abort(error('StreamBufferError', `Read buffer length of ${this.readBufferLength} exceeded limit of ${this.maxReadBufferLength}, read status is ${this.readStatus}`))
    }
  }
  flushRead () {
    if (this.#in.length && this.readStatus === 'readable' && this.listenerCount('message')) {
      const data = this.#in.length > 1 ? new Uint8Array(this.readBufferLength) : this.#in[0]
      if (this.#in.length > 1) this.#in.reduce((at, part) => { data.set(part, at); return at + part.byteLength }, 0)
      this.#clear()
      this.dispatchEvent(new StreamMessageEvent(data))
    }
    if (this.#pendingRead && this.readBufferLength < 65536 && this.readStatus !== 'paused') {
      this.#pendingRead = false
      queueMicrotask(() => this.readable())
    }
    if (!this.readBufferLength && this.remoteWriteStatus === 'closed') this.readStatus = 'closed'
    this.#checkFull()
    this.#checkEnd()
  }
  #clear () {
    this.#in = []
    this.#hold(-this.readBufferLength)
  }
  #checkEnd () {
    if (this.readableEnded || this.readBufferLength || !(this.remoteWriteStatus === 'closed' || ended(this.readStatus))) return
    this.readableEnded = true
    this.safeDispatchEvent('end')
  }
  // Reads on as the consumer asks for more, so that a slow one slows down the sender.
  async * [Symbol.asyncIterator] () {
    const queue = []
    let wake
    const take = ({ data }) => { queue.push(data); wake?.() }
    const end = () => wake?.()
    this.addEventListener('end', end)
    try {
      while (true) {
        if (!queue.length && !this.readableEnded) {
          await new Promise(resolve => {
            wake = resolve
            this.addEventListener('message', take)
          })
          this.removeEventListener('message', take)
        }
        if (queue.length) yield queue.shift()
        else if (this.readableEnded) break
      }
      if (this.#err) throw this.#err
    } finally {
      this.removeEventListener('message', take)
      this.removeEventListener('end', end)
    }
  }
  pause () {
    if (ended(this.readStatus)) throw error('StreamStateError', 'Cannot pause a stream that is closing/closed')
    this.readStatus = 'paused'
  }
  resume () {
    if (ended(this.readStatus)) throw error('StreamStateError', 'Cannot resume a stream that is closing/closed')
    if (this.readStatus === 'readable') return
    this.readStatus = 'readable'
    this.flushRead()
  }
  remoteEnd () {
    if (this.remoteWriteStatus === 'closed') return
    this.remoteWriteStatus = 'closed'
    this.safeDispatchEvent('remoteCloseWrite')
    this.#checkEnd()
    if (this.writeStatus === 'closed') this.finish()
  }

  sendCloseRead () { this.#io.closeRead?.() }
  sendCloseWrite () { return this.#io.fin() }
  async closeRead (opts) {
    opts?.signal?.throwIfAborted()
    if (ended(this.readStatus)) return
    this.#clear()
    this.readStatus = 'closing'
    this.#checkEnd()
    // What still comes is dropped, so that the sender is not held up.
    if (this.#pendingRead) this.readable()
    try { await this.sendCloseRead(opts) } finally { this.readStatus = 'closed' }
  }
  async close (opts) {
    if (ended(this.writeStatus)) return
    opts?.signal?.throwIfAborted()
    this.writeStatus = 'closing'
    await this.onDrain(opts)
    await this.sendCloseWrite(opts)
    this.writeStatus = 'closed'
    this.remoteReadStatus = 'closed'
    if (this.remoteWriteStatus === 'closed') this.finish()
  }
  abort (err) {
    if (!over(this.status)) return this.finish(err, true)
    // What was left to read goes as well.
    if (!this.readBufferLength) return
    this.#err ??= err
    this.#clear()
    this.#checkEnd()
  }
  // The transport gave the stream up, by itself if there was too much unread.
  lost () {
    if (this.#io.session?.fault === 'StreamBufferError') this.abort(error('StreamBufferError', 'Unread data exceeded maxReadBufferLength'))
    else this.finish(error('StreamResetError'))
  }
  finish (err, local = false) {
    if (over(this.status)) return
    clearTimeout(this.#timer)
    this.timeline.close = Date.now()
    this.status = err ? local ? 'aborted' : 'reset' : 'closed'
    this.#err = err
    this.writeStatus = this.remoteWriteStatus = this.remoteReadStatus = 'closed'
    this.#pendingRead = false
    if (err && local) {
      this.#clear()
      this.readStatus = 'closed'
    }
    for (const w of this.#drains) w.reject(err ?? gone())
    const unsent = this.#out.length
    this.#out = []
    this.writeBufferLength = 0
    if (unsent) this.safeDispatchEvent('idle')
    if ((err || this.readStatus === 'readable') && !this.readBufferLength) this.readStatus = 'closed'
    this.#checkEnd()
    this.#io.done(Boolean(err) && local)
    this.dispatchEvent(err ? local ? new StreamAbortEvent(err) : new StreamResetEvent(err) : closeEvent())
  }
}

// A connection that the page carries itself. It is over once we have closed it, whatever the other side says to that.
export class Carrier extends Stream {
  async close (opts) {
    if (this.status !== 'open') return
    this.status = 'closing'
    try {
      await super.close(opts)
      this.finish()
    } catch (err) {
      this.abort(err)
      throw err
    }
  }
}
