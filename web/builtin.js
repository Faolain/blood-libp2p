import { error, multiaddr } from './values.js'
import { Events } from './stream.js'
import { moduleForPage, socketURL } from './host.js'
import { RELAY_V2_STOP_CODEC } from './interface.js'
import { bare, matches, peerOf } from './net.js'
import { inside } from './options.js'
import { progress } from './util.js'
import { Relays } from './relays.js'

const has = name => typeof globalThis[name] === 'function'
const kinds = {
  webSockets: { tag: 'websockets', events: 'WebSockets dialer events', dials: ma => socketURL(bare(ma)) != null },
  webTransport: { tag: 'webtransport', events: 'WebTransport dialer events', dials: ma => matches.webTransport(ma) && ma.getComponents().some(c => c.name === 'certhash') && has('WebTransport') },
  webRTCDirect: { tag: 'webrtc-direct', events: 'WebRTC-direct dial events', dials: ma => matches.webRTCDirect(ma) && has('RTCPeerConnection') },
  webRTC: { tag: 'webrtc', events: 'WebRTC dialer events', dials: ma => matches.webRTC(ma) && has('RTCPeerConnection'), listens: ma => matches.webRTC(ma) },
  circuitRelayTransport: { tag: 'circuit-relay-v2-transport', dials: matches.circuit, listens: ma => /(^|\/p2p\/[^/]+)\/p2p-circuit$/.test(String(ma)) }
}

// The swarm does the dialing. These say what for, and listen through a relay.
class Transport {
  [Symbol.for('@libp2p/transport')] = true
  #components
  #kind
  #log
  #events
  constructor (name, options, components) {
    Object.assign(this, { name, options })
    this.#components = components = inside(components)
    this.#kind = kinds[name]
    const { tag, events } = this.#kind
    if (!events) return
    this.#log = components.logger.forComponent('libp2p:' + tag)
    this.#events = components.metrics?.registerCounterGroup(`libp2p_${tag}_dialer_events_total`, { label: 'event', help: `Total count of ${events} by type` })
  }
  get [Symbol.toStringTag] () { return '@libp2p/' + this.#kind.tag }
  get [Symbol.for('@libp2p/service-capabilities')] () { return this.name === 'circuitRelayTransport' ? ['@libp2p/transport', '@libp2p/circuit-relay-v2-transport'] : ['@libp2p/transport'] }
  dialFilter (addrs) { return addrs.filter(ma => this.#kind.dials(ma)) }
  // A page can't listen on a WebSocket. It is told so where it tries, and not that nothing knows such an address.
  listenFilter (addrs) { return this.name === 'webSockets' ? this.dialFilter(addrs) : addrs.filter(ma => this.#kind.listens?.(ma)) }
  async dial (ma, options) {
    if (this.#log) options = { ...options, log: () => this.#components.logger.forComponent(`libp2p:${this.#kind.tag}:connection`) }
    if (this.name === 'webRTCDirect') return this.#dialDirect(ma, options)
    if (this.name === 'webRTC') return this.#call(ma, options)
    this.#log?.('dialing %s', ma)
    if (this.name === 'webSockets') return this.#dialSocket(ma, options)
    if (this.name === 'webTransport') return this.#dialSession(ma, options)
    return this.#components.engine.dial(ma, options)
  }
  async #dialDirect (ma, options) {
    this.#log('dial %a', ma)
    try {
      const conn = await this.#components.engine.dial(ma, options)
      this.#count('peer_connection')
      return this.#counted(conn)
    } catch (err) {
      this.#log('dial %a failed - %e', ma, err)
      throw err
    }
  }
  async #call (ma, options) {
    const { own, connectionManager, transportManager, engine } = this.#components
    this.#log.trace('dialing address: %a', ma)
    this.#count('open')
    try {
      // The swarm finds or makes the relayed connection by itself, unless others are to be asked for it.
      if (!own && !connectionManager.getConnections(peerOf(ma)).length) await transportManager.dial(multiaddr(String(ma).replace('/webrtc/', '/')), { signal: options.signal, onProgress: options.onProgress })
      return this.#counted(await engine.dial(ma, options))
    } catch (err) {
      this.#log.error('outgoing signaling error - %e', err)
      throw err
    }
  }
  #count (name) { this.#events?.increment({ [name]: true }) }
  #counted (conn) {
    if (this.#events) conn.addEventListener('close', ({ error: err, local }) => {
      this.#count('end')
      this.#count(err ? local ? 'abort' : 'reset' : '_remote_close')
    })
    return conn
  }
  async #dialSocket (ma, options) {
    let connected = false
    // The upgrade begins once the socket is open.
    const onProgress = evt => {
      if (!connected && evt.type.startsWith('upgrader:')) this.#count('connect')
      connected ||= evt.type.startsWith('upgrader:')
      options.onProgress?.(evt)
    }
    progress(options, 'websockets:open-connection')
    if (!this.#components.own || !options.upgrader.standard) {
      const { dial } = await import('./plain-socket.js')
      return dial(this.#log, ma, options, this.options, name => this.#count(name))
    }
    try {
      const conn = await this.#components.engine.dial(ma, { ...options, onProgress })
      return this.#counted(conn)
    } catch (err) {
      if (connected) throw err
      this.#count(options.signal?.aborted ? 'abort' : 'error')
      if (err.name === 'ConnectionFailedError') err.message = 'Could not connect to ' + socketURL(bare(ma))
      throw err
    }
  }
  #sessions = new Set()
  /** How far the session with this URL has come, which the swarm doesn't tell: `open`, `stream`, or `end` */
  reached (step, url, err) { for (const session of this.#sessions) if (session.hosts.includes(new URL(url).host)) session[step]?.(err) }
  async #dialSession (ma, options) {
    const [host, port] = ma.getComponents().map(c => c.value)
    let state = 'ready'
    let fault
    const session = {
      hosts: [`${host}:${port}`, `[${host}]:${port}`],
      open: () => {
        this.#log('session became ready')
        this.#count('ready')
        this.#count('open')
        state = 'noise'
        progress(options, 'webtransport:open-authentication-stream')
      },
      stream: () => progress(options, 'webtransport:secure-outbound-connection'),
      end: err => { fault = err }
    }
    this.#sessions.add(session)
    this.#count('pending')
    this.#log('wait for session to be ready')
    progress(options, 'webtransport:wait-for-session')
    try {
      const ended = (err, local) => this.#count(local ? err ? 'abort' : 'close' : 'remote_close')
      const conn = await this.#components.engine.dial(ma, { ...options, ended })
      progress(options, 'webtransport:close-authentication-stream')
      return conn
    } catch (err) {
      if (err.name === 'ConnectionFailedError' && fault) err = fault
      this.#log.error('caught wt session err - %e', err)
      this.#count(state + (options.signal?.aborted ? '_timeout' : '_error'))
      throw err
    } finally { this.#sessions.delete(session) }
  }
  createListener () {
    if (this.name === 'webRTC') return new CallListener(this.#components)
    if (this.name === 'webSockets') throw Error('WebSocket Servers can not be created in the browser!')
    if (this.name === 'webTransport') throw Error('Not implemented')
    throw error('WebRTC/UnimplementedError', 'A page cannot listen for WebRTC Direct')
  }
}

const plain = () => import('./plain-relay.js')
// The swarm keeps the places at relays and carries what comes through them, where the connection to the relay is its own.
class RelayTransport extends Transport {
  #node
  #relays
  #places = new Map()
  #started = false
  #handler
  constructor (name, options, components) {
    const node = inside(components)
    super(name, options, components)
    this.#node = node
    const log = node.logger.forComponent('libp2p:circuit-relay:transport')
    this.#relays = new Relays(node, { ...options, ask: (...args) => this.#ask(...args), release: id => this.#release(id) })
    this.#handler = {
      handler: async (stream, c) => (await plain()).stop(node, id => this.#places.has(String(id)), log, stream, c),
      options: { maxInboundStreams: options.maxInboundStopStreams ?? 300, maxOutboundStreams: options.maxOutboundStopStreams ?? 300, runOnLimitedConnection: true }
    }
  }
  #swarmed (connection) { return this.#node.own && this.#node.upgrader.standard && (!connection || this.#node.carries(connection)) }
  async #ask (connection, moved, opts) {
    const id = String(connection.remotePeer)
    if (this.#swarmed(connection)) return this.#node.engine.reserve(id, moved, opts)
    const { place, release } = await (await plain()).reserve(connection, (addrs, expire) => {
      if (!addrs.length) this.#places.delete(id)
      moved(addrs, expire)
    }, opts)
    this.#places.set(id, release)
    return place
  }
  #release (id) {
    this.#places.get(id)?.()
    this.#places.delete(id)
    this.#node.engine?.release(id)
  }
  async dial (ma, options) {
    const relay = String(ma).split('/p2p-circuit')[0].match(/\/p2p\/([^/]+)$/)?.[1]
    const [connection] = this.#node.connectionManager.getConnections().filter(c => String(c.remotePeer) === relay)
    return this.#swarmed(connection) ? super.dial(ma, options) : (await plain()).dial(this.#node, ma, options)
  }
  isStarted () { return this.#started }
  async start () {
    const { own, registrar } = this.#node
    await (own ? registrar.speak([RELAY_V2_STOP_CODEC], true, this.#handler) : registrar.handle(RELAY_V2_STOP_CODEC, this.#handler.handler, this.#handler.options))
    await this.#relays.start()
    this.#started = true
  }
  async stop () {
    const { own, registrar } = this.#node
    this.#relays.stop()
    for (const id of [...this.#places.keys()]) this.#release(id)
    await (own ? registrar.speak([RELAY_V2_STOP_CODEC], false) : registrar.unhandle(RELAY_V2_STOP_CODEC))
    this.#started = false
  }
  createListener () { return new RelayListener(this.#node, this.#relays) }
}
const large = new WeakSet()
export function builtin (name, options) {
  const make = components => new (name === 'circuitRelayTransport' ? RelayTransport : Transport)(name, options, components)
  if (name !== 'webSockets') large.add(make)
  return make
}
/** Begins to fetch what a node with these transports can't start without, as that takes a while. Its start hears of a failure. */
export function prepare (transports) {
  if (transports?.some(t => large.has(t))) for (const part of ['transports', 'ed25519']) moduleForPage(part).catch(() => {})
}

class Listener extends Events {
  components
  constructor (components) {
    super()
    this.components = components
  }
  updateAnnounceAddrs () {}
  async close () { queueMicrotask(() => this.safeDispatchEvent('close')) }
}
class RelayListener extends Listener {
  closed = false
  searching = false
  #relays
  #addrs = []
  #log
  constructor (components, relays) {
    super(components)
    this.#log = components.logger.forComponent('libp2p:circuit-relay:transport:listener')
    this.#relays = relays
  }
  getAddrs () { return this.#addrs.filter(ma => matches.circuit(ma)) }
  async listen (addr) {
    if (String(addr) === '/p2p-circuit') {
      this.#log('searching for circuit relay servers')
      this.searching = true
      return this.#relays.want(this)
    }
    this.#log('listen on specific relay server %a', addr)
    const relay = multiaddr(String(addr).slice(0, -'/p2p-circuit'.length))
    if (!peerOf(relay)) throw error('ListenError', `Could not listen on p2p-circuit address "${addr}"`)
    const { remotePeer } = await this.components.connectionManager.openConnection(relay, { signal: AbortSignal.timeout(5000) })
    this.#log('making reservation on peer %p', remotePeer)
    await this.#relays.add(remotePeer, this)
  }
  reached (relay, addrs) {
    this.#log('relay peer ' + (addrs.length ? 'added' : 'removed') + ' %p', relay)
    const { addressManager } = this.components
    for (const ma of this.#addrs) if (!addrs.some(a => a.equals(ma))) addressManager.removeObservedAddr(ma)
    this.#addrs = addrs
    for (const ma of addrs) addressManager.confirmObservedAddr(ma, { type: 'transport' })
    queueMicrotask(() => this.safeDispatchEvent('listening'))
  }
  async close () {
    this.closed = true
    this.#relays.leave(this)
    this.#addrs = []
    await super.close()
  }
}
// Peers call through a relay, so it is reached wherever that is.
class CallListener extends Listener {
  #relayed = ({ detail }) => { if (detail !== this && detail.getAddrs().some(ma => matches.circuit(ma))) this.safeDispatchEvent('listening') }
  getAddrs () {
    return this.components.transportManager.getListeners().filter(l => !(l instanceof CallListener))
      .flatMap(l => l.getAddrs()).filter(ma => matches.circuit(ma)).map(ma => ma.encapsulate('/webrtc'))
  }
  async listen () { this.components.events.addEventListener('transport:listening', this.#relayed) }
  async close () {
    this.components.events.removeEventListener('transport:listening', this.#relayed)
    await super.close()
  }
}
