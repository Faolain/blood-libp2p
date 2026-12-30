import { error } from './values.js'
import { Events, StreamCloseEvent, lastMove, heard, reviving } from './stream.js'
import { isDirect } from './manager.js'
import { select, handle } from './mss.js'
import { progress } from './util.js'

const muxers = new WeakMap()
/** When data last moved on a connection, or 0 */
export const lastMoved = conn => lastMove(muxers.get(conn))
export const heardOn = conn => heard(muxers.get(conn))
export const revives = conn => reviving(muxers.get(conn))

export class Connection extends Events {
  [Symbol.for('@libp2p/connection')] = true
  #components
  #init
  #maConn
  #muxer
  #known = new Set()
  constructor (components, init) {
    super()
    const { id, remotePeer, maConn, muxer, direction = 'outbound', cryptoProtocol, limits } = init
    this.#components = components
    this.#init = { closeTimeout: 1000, outboundStreamProtocolNegotiationTimeout: 10000, inboundStreamProtocolNegotiationTimeout: 10000, ...Object.fromEntries(Object.entries(init).filter(([, v]) => v !== undefined)) }
    this.#maConn = maConn
    this.#muxer = muxer
    muxers.set(this, muxer)
    const addr = maConn.remoteAddr
    Object.assign(this, {
      id, remotePeer, direction, limits, encryption: cryptoProtocol, multiplexer: muxer?.protocol, timeline: maConn.timeline, direct: isDirect(addr),
      remoteAddr: addr.getComponents().some(c => c.name === 'p2p') ? addr : addr.encapsulate('/p2p/' + remotePeer),
      log: maConn.log.newScope('connection')
    })
    muxer?.addEventListener('stream', evt => this.#incoming(evt.detail))
    maConn.addEventListener('close', evt => this.dispatchEvent(new StreamCloseEvent(evt.local, evt.error)))
  }
  get [Symbol.toStringTag] () { return 'Connection' }
  get streams () { return this.#muxer?.streams ?? [] }
  get status () { return this.#maConn.status }
  newStream = async (list, options = {}) => {
    options.signal?.throwIfAborted()
    const protocols = [list].flat()
    if (!this.#muxer) throw error('MuxerUnavailableError', 'Connection is not multiplexed')
    if (this.#muxer.status !== 'open') throw error('ConnectionClosedError', `The connection muxer is "${this.#muxer.status}" and not "open"`)
    if (this.status !== 'open') throw error('ConnectionClosedError', `The connection is "${this.status}" and not "open"`)
    if (this.limits && options.runOnLimitedConnection !== true) throw error('LimitedConnectionError', 'Cannot open protocol stream on limited connection')
    if (!protocols.length || protocols.some(p => typeof p !== 'string' || !p || p.includes('\n'))) throw error('InvalidParametersError', 'At least one protocol must be specified')
    progress(options, 'connection:open-stream', { connection: this, protocols })
    const signal = options.signal ?? AbortSignal.timeout(this.#init.outboundStreamProtocolNegotiationTimeout)
    const muxed = await this.#muxer.createStream({ ...options, signal, protocols, protocol: protocols.length === 1 ? protocols[0] : undefined })
    try {
      if (!muxed.protocol) muxed.protocol = await select(muxed, protocols, { signal })
      const limit = this.#limit(muxed.protocol, 'maxOutboundStreams') ?? options.maxOutboundStreams ?? 64
      const count = this.#count(muxed)
      if (count > limit) throw error('TooManyOutboundProtocolStreamsError', `Too many outbound protocol streams for protocol "${muxed.protocol}" - ${count}/${limit}`)
      await this.#ready(muxed)
      const { stream } = await this.#through(muxed, this.#components.registrar.getMiddleware(muxed.protocol))
      progress(options, 'connection:opened-stream', { connection: this, stream })
      return stream
    } catch (err) {
      if (muxed.status === 'open') muxed.abort(err)
      throw err
    }
  }
  async #incoming (muxed) {
    const signal = AbortSignal.timeout(this.#init.inboundStreamProtocolNegotiationTimeout)
    const { registrar } = this.#components
    try {
      if (!muxed.protocol) muxed.protocol = await handle(muxed, registrar.getProtocols(), { signal })
      const limit = this.#limit(muxed.protocol, 'maxInboundStreams') ?? 32
      if (this.#count(muxed) > limit) throw error('TooManyInboundProtocolStreamsError', `Too many inbound protocol streams for protocol "${muxed.protocol}" - limit ${limit}`)
      await this.#ready(muxed, { signal })
      const { handler, options } = registrar.getHandler(muxed.protocol)
      if (this.limits && options.runOnLimitedConnection !== true) throw error('LimitedConnectionError', 'Cannot open protocol stream on limited connection')
      const { stream, connection } = await this.#through(muxed, registrar.getMiddleware(muxed.protocol))
      await handler(stream, connection)
    } catch (err) {
      this.log.error('error handling incoming stream - %e', err)
      muxed.abort(err)
    }
  }
  #limit (protocol, key) {
    try { return this.#components.registrar.getHandler(protocol).options[key] } catch (err) {
      if (err.name !== 'UnhandledProtocolError') throw err
    }
  }
  // Leaves out the streams that opened at the same time and come next.
  #counted = new WeakSet()
  #count (stream) {
    this.#counted.add(stream)
    return this.streams.filter(s => s.protocol === stream.protocol && s.direction === stream.direction && this.#counted.has(s)).length
  }
  async #ready (stream, options) {
    const { protocol } = stream
    if (!this.#known.has(protocol)) {
      await this.#components.peerStore.merge(this.remotePeer, { protocols: [protocol] }, options)
      this.#known.add(protocol)
    }
    this.#components.metrics?.trackProtocolStream(stream)
  }
  // Each may hand on another stream than it was given.
  async #through (stream, middleware) {
    let row = { stream, connection: this }
    for (const fn of middleware) {
      row = await new Promise((resolve, reject) => {
        Promise.resolve(fn(row.stream, row.connection, (stream, connection) => resolve({ stream, connection }))).catch(reject)
      })
    }
    return row
  }
  async close (options = {}) {
    const opts = { ...options, signal: options.signal ?? AbortSignal.timeout(this.#init.closeTimeout) }
    opts.signal.throwIfAborted()
    await this.#muxer?.close(opts)
    await this.#maConn.close(opts)
  }
  abort (err) {
    this.#muxer?.abort(err)
    this.#maConn.abort(err)
  }
}
