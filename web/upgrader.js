import { error } from './values.js'
import { Connection } from './connection.js'
import { peerOf } from './net.js'
import { select, handle } from './mss.js'
import { tracked, progress, both, race } from './util.js'

export class Upgrader {
  #components
  #init
  #encrypters
  #muxers
  #counters = {}
  constructor (components, init) {
    const { metrics } = components
    this.#components = components
    this.#init = init
    this.#encrypters = tracked(metrics, 'libp2p_upgrader_connection_encrypters')
    this.#muxers = tracked(metrics, 'libp2p_upgrader_stream_multiplexers')
    for (const e of init.connectionEncrypters ?? []) this.#encrypters.set(e.protocol, e)
    for (const m of init.streamMuxers ?? []) this.#muxers.set(m.protocol, m)
    for (const [key, name] of Object.entries({ dials: 'dials_total', errors: 'dial_errors_total', inbound: 'dials_inbound_errors_total', outbound: 'dials_outbound_errors_total' })) {
      this.#counters[key] = metrics?.registerCounterGroup('libp2p_connection_manager_' + name)
    }
  }
  get [Symbol.toStringTag] () { return '@libp2p/upgrader' }
  getConnectionEncrypters () { return this.#encrypters }
  getStreamMuxers () { return this.#muxers }
  createInboundAbortSignal (signal) {
    const timer = new AbortController()
    const id = setTimeout(() => timer.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError')), this.#init.inboundUpgradeTimeout ?? 10000)
    return Object.assign(both(signal, timer.signal), { clear: () => clearTimeout(id) })
  }
  async gate (method, ...args) {
    if (await this.#components.connectionGater[method]?.(...args) === true) throw error('ConnectionInterceptedError', `The multiaddr connection is blocked by gater.${method}`)
  }
  async counted (direction, fn) {
    this.count('dials', direction)
    try { return await fn() } catch (err) {
      this.failed(direction, err)
      throw err
    }
  }
  count (counter, name) {
    this.#counters[counter]?.increment({ [name]: true })
    return true
  }
  failed (direction, err) {
    this.count('errors', direction)
    this.count(direction, err.name ?? 'Error')
  }
  async upgradeInbound (maConn, opts = {}) {
    const { connectionManager } = this.#components
    const signal = this.createInboundAbortSignal(opts.signal)
    let accepted = false
    try {
      await this.counted('inbound', async () => {
        accepted = connectionManager.acceptIncomingConnection(maConn)
        if (!accepted) throw error('ConnectionDeniedError', 'Connection denied')
        await race(this.gate('denyInboundConnection', maConn), signal)
        await this.#upgrade(maConn, 'inbound', { ...opts, signal })
      })
    } finally {
      signal.clear()
      if (accepted) connectionManager.afterUpgradeInbound()
    }
  }
  async upgradeOutbound (maConn, opts = {}) {
    return this.counted('outbound', async () => {
      const peer = peerOf(maConn.remoteAddr)
      if (peer) await race(this.gate('denyOutboundConnection', peer, maConn), opts.signal)
      return this.#upgrade(maConn, opts.initiator === false ? 'inbound' : 'outbound', opts)
    })
  }
  // The node's own Noise and Yamux carry its services once they are what the page prefers. Anything else runs in the page.
  get standard () { return [this.#encrypters, this.#muxers].every(map => map.values().next().value?.standard === true) }
  async #upgrade (maConn, direction, opts) {
    const { metrics, connectionProtector, engine, peerId } = this.#components
    metrics?.trackMultiaddrConnection(maConn)
    const id = Math.random().toString(36).slice(2) + Date.now()
    maConn.log = maConn.log.newScope(`${direction}:${id}`)
    const expected = peerOf(maConn.remoteAddr)
    const raw = opts.skipProtection || !connectionProtector ? maConn : await connectionProtector.protect(maConn, opts)
    if (engine && this.standard && !opts.skipEncryption && !opts.muxerFactory) return engine.attach(raw, maConn, direction, expected, opts)
    let secured = { connection: raw, remotePeer: opts.remotePeer, protocol: 'native' }
    if (!opts.skipEncryption) secured = await this.#encrypt(raw, direction, { ...opts, remotePeer: expected })
    else if (!opts.remotePeer) throw error('InvalidMultiaddrError', `${direction} connection that skipped encryption must have a peer id`)
    const { connection: stream, remotePeer } = secured
    const refuse = err => { maConn.abort(err); throw err }
    if (expected && !opts.skipEncryption && !expected.equals(remotePeer)) refuse(error('UnexpectedPeerError', `Expected remote peer ${expected} but connected to ${remotePeer}`))
    if (remotePeer.equals(peerId)) refuse(error('InvalidPeerIdError', 'Can not dial self'))
    const deny = direction === 'inbound' ? 'denyInbound' : 'denyOutbound'
    await this.gate(deny + 'EncryptedConnection', remotePeer, maConn)
    const factory = opts.muxerFactory ?? secured.streamMuxer ?? await this.#multiplex(stream, direction, opts)
    const muxer = factory?.createStreamMuxer(stream)
    await this.gate(deny + 'UpgradedConnection', remotePeer, maConn)
    return this.open({ id, direction, maConn, stream, muxer, remotePeer, cryptoProtocol: secured.protocol, limits: opts.limits })
  }
  // Tells the node about a connection that is ready.
  open (init) {
    const { events } = this.#components
    const connection = new Connection(this.#components, { ...init, ...this.#init, closeTimeout: this.#init.connectionCloseTimeout })
    connection.addEventListener('close', () => events.safeDispatchEvent('connection:close', { detail: connection }))
    events.safeDispatchEvent('connection:open', { detail: connection })
    return connection
  }
  async #encrypt (stream, direction, opts) {
    const inbound = direction === 'inbound'
    progress(opts, `upgrader:encrypt-${direction}-connection`)
    try {
      const protocol = await (inbound ? handle : select)(stream, [...this.#encrypters.keys()], opts)
      const encrypter = this.#encrypters.get(protocol)
      return { ...await (inbound ? encrypter.secureInbound(stream, opts) : encrypter.secureOutbound(stream, opts)), protocol }
    } catch (err) { throw error('EncryptionFailedError', err.message) }
  }
  async #multiplex (stream, direction, opts) {
    if (!this.#muxers.size) return
    progress(opts, `upgrader:multiplex-${direction}-connection`)
    try {
      return this.#muxers.get(await (direction === 'inbound' ? handle : select)(stream, [...this.#muxers.keys()], opts))
    } catch (err) { throw direction === 'inbound' ? err : error('MuxerUnavailableError', String(err)) }
  }
}
