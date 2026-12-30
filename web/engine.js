import { moduleForPage, reactor } from './host.js'
import { generateKeyPairFromSeed, multiaddr, peerIdFromString, error, invoke, bring, isRare, bytes, text } from './values.js'
import { Events, Stream, StreamCloseEvent, StreamAbortEvent, deferred, moved, follow } from './stream.js'
import { bare, peerOf } from './net.js'
import { progress, race } from './util.js'
import * as browser from './ed25519.js'
import { configure, security } from './init.js'

// Whether the swarm has a use for the address, which a page's transport may have made up
const known = ma => { try { return invoke((e, ...args) => e.web_codec(1, ...args), ma.bytes)[0] >= 0 } catch { return false } }
// Relays vouch with signatures, and the sessions of the others shake hands at once.
const signing = ['circuitRelayTransport', 'webRTC', 'webRTCDirect', 'webTransport']
// The address that was dialled, in whole. A caller through a relay has no address of its own, only its peer ID.
function whole (addr, peer, direction) {
  if (direction === 'inbound') addr = addr.replace(/^.*\/p2p-circuit\/webrtc$/, '/webrtc')
  const named = direction === 'outbound' || /\/(p2p-circuit|webrtc)$/.test(addr)
  return multiaddr(named && peer && !addr.endsWith('/p2p/' + peer) ? addr + '/p2p/' + peer : addr)
}

// What the node's swarm has in place of a socket. The gater sees it from the start, and everybody else once it is upgraded.
class Link extends Events {
  status = 'open'
  timeline = { open: Date.now() }
  #engine
  // What the engine calls it once it is upgraded
  id
  constructor (engine) {
    super()
    this.#engine = engine
  }
  async close ({ signal } = {}) {
    signal?.throwIfAborted()
    if (this.status === 'open') {
      this.status = 'closing'
      if (this.id) this.#engine.send(3, this.id)
    }
    if (this.status === 'closing') await race(new Promise(resolve => this.addEventListener('close', resolve, { once: true })), signal)
  }
  abort (err = error('ConnectionAbortedError', 'Connection aborted')) {
    if (this.id) this.#engine.closed(this.id, err, true)
    else this.end(err, true)
  }
  end (err, local) {
    if (this.timeline.close != null) return
    this.timeline.close = Date.now()
    this.status = err ? local ? 'aborted' : 'reset' : 'closed'
    this.dispatchEvent(err && local ? new StreamAbortEvent(err) : new StreamCloseEvent(err ? local : undefined, err))
  }
}
class Muxer extends Events {
  #engine
  #id
  #link
  streams = []
  // Bytes in both directions, for what a relay allows
  carried = 0
  constructor (engine, id, protocol, link) {
    super()
    Object.assign(this, { protocol })
    this.#engine = engine
    this.#id = id
    this.#link = link
  }
  get status () { return ['open', 'closing'].includes(this.#link.status) ? this.#link.status : 'closed' }
  async createStream ({ protocols, signal, ...options }) {
    const id = this.#engine.send(6, this.#id, protocols.join('\n'))
    if (id < 0) throw error('TooManyOutboundProtocolStreamsError', 'The connection has no room for another stream')
    return this.#engine.wait('stream:' + id, { signal, options }, () => this.#engine.send(10, id))
  }
  async close () {}
  abort () {}
}

// Runs the swarm and passes what happens there on to the other components.
export class Engine {
  running = false
  #components
  #options
  #log
  #host
  #timer
  #queued = false
  #pending = new Map()
  #links = new Map()
  #streams = new Map()
  #dials = new Map()
  #attached = new Map()
  // Connections on their way, by number, once the gater has been asked about them
  #coming = new Map()
  #identified = new Map()
  #relays = new Map()
  #cut = new Set()
  #serial = 0
  #lacking = false
  constructor (components, options) {
    this.#components = components
    this.#options = options
    this.#log = components.logger.forComponent('libp2p:engine')
    const { events, peerId, addressManager } = components
    const tell = async () => {
      if (!this.running) return
      if (this.#lacking && addressManager.getAddresses().length) await this.#signing()
      if (!this.running) return
      const addrs = addressManager.getAddresses().map(ma => String(peerId.equals(peerOf(ma) ?? '') ? ma.decapsulateCode(421) : ma))
      this.send(62, 0, addrs.join('\n'))
    }
    events.addEventListener('self:peer:update', tell)
    // The peer store hears of a relay a second later, too late for what the swarm announces meanwhile.
    events.addEventListener('transport:listening', ({ detail }) => { if (detail.getAddrs().some(ma => String(ma).includes('/p2p-circuit'))) tell() })
  }
  get [Symbol.toStringTag] () { return '@libp2p/engine' }
  // Identify signs the addresses with our own Ed25519. A node that gets its first ones later on hasn't loaded it.
  async #signing () {
    const host = this.#host
    try {
      const part = await moduleForPage('ed25519')
      if (host !== this.#host || !this.#lacking) return
      host.link(part)
      this.#lacking = false
    } catch (err) { this.#log.error('the addresses go out unsigned - %e', err) }
  }
  /** The browser's Ed25519, if this node can do with it. Handshakes and Identify can wait for its answers, nothing else can. */
  async #prover () {
    const { transportManager, addressManager } = this.#components
    const { parts, privateKey: { type, raw } } = this.#options
    if (parts.has('gossipsub') || addressManager.getAddresses().length || transportManager.getTransports().some(t => signing.includes(t.name))) return
    if (await browser.native()) return browser.proofs(type === 'Ed25519' ? raw : undefined)
  }
  #services = []
  /** Every service of ours that was made for this node hears what the swarm says, wherever the page keeps it. */
  enlist (service) { this.#services.push(service) }
  /** Whether a connection is the swarm's, and not one that the page upgraded by itself */
  carries ({ id }) { return this.#links.has(id) }
  // How often a service in the page has read on this connection who the peer is, until the swarm says so as well
  #learned = new Map()
  /** Tells the swarm what a peer has said to a service in the page. It checks a signed record once more, at once, with our own Ed25519. */
  async learn ({ id }, messages, push, signed) {
    if (signed && this.#lacking) await this.#signing()
    if (this.carries({ id }) && this.send(54 + push, id, messages) >= 0) this.#learned.set(id, (this.#learned.get(id) ?? 0) + 1)
  }
  #taken = new Set()
  /** Whether a service is the first that sets up this protocol of the swarm's */
  take (which) { return this.running && !this.#taken.has(which) && !!this.#taken.add(which) }
  async beforeStart () {
    const { transportManager, upgrader, registrar, peerId, nodeInfo } = this.#components
    const agent = bytes(nodeInfo.userAgent).subarray(0, 255)
    const manager = this.#options.connectionManager ?? {}
    const { parts, privateKey: { type, raw } } = this.#options
    // Reading a key takes no promise, so nothing has compared the two halves of one that the page gave us.
    if (!this.#options.made && type === 'Ed25519' && !(await generateKeyPairFromSeed(type, raw.slice(0, 32))).equals(this.#options.privateKey)) throw error('InvalidPrivateKeyError')
    const prove = await this.#prover()
    this.#lacking = !!prove
    if (transportManager.getTransports().some(t => signing.includes(t.name)) || this.#services.some(s => s.feature & 2)) parts.add('transports')
    if (isRare(type)) parts.add('keys')
    const encrypters = [...upgrader.getConnectionEncrypters().values()]
    const offered = security(encrypters).flags
    if (offered & 320) parts.add('mlkem')
    const [modules] = await Promise.all([Promise.all(['main', ...!prove ? ['ed25519'] : [], ...parts].map(part => moduleForPage(part))), parts.has('transports') && bring('transports')])
    const transport = name => transportManager.getTransports().find(t => t.name === name)
    const keyType = peerId.type === 'secp256k1' ? 8 : peerId.type === 'RSA' ? 16 : 0
    const flags = this.#services.reduce((all, s) => all | (s.feature ?? 0), keyType | (!transport('webRTC') ? 0 : transport('webRTC').options?.iceRestart === false ? 4 : 36) | offered)
    this.#host = reactor(modules, Uint8Array.of(agent.length, ...agent, ...this.#options.privateKey.raw), this.#wake, transport, invoke, flags, {
      dials: (manager.maxParallelDials ?? 50) + 50,
      dialTimeout: Math.min(2147483647, Math.max(manager.dialTimeout ?? 10000, manager.addressDialTimeout ?? 6000) + 5000),
      pending: manager.maxIncomingPendingConnections || 10,
      inboundUpgradeTimeout: manager.inboundUpgradeTimeout ?? 10000,
      gate: this.#gate,
      prove,
      upgrade: this.#upgrade,
      ended: this.#gone
    })
    if (this.#host.peer !== String(peerId)) throw error('InvalidPrivateKeyError')
    this.running = true
    configure(this, [...encrypters, ...upgrader.getStreamMuxers().values(), ...transportManager.getTransports()])
    for (const p of registrar.getProtocols()) this.accept(p)
    this.#timer = setInterval(this.#wake, 25)
  }
  start () {}
  stop () {}
  afterStop () { this.#end() }
  #end (err) {
    clearInterval(this.#timer)
    const host = this.#host
    this.#host = undefined
    this.running = false
    for (const id of [...this.#links.keys()]) this.closed(id, err, true)
    for (const key of [...this.#pending.keys()]) this.#settle(key, null, err ?? error('NotStartedError'))
    this.#dials.clear()
    this.#relays.clear()
    this.#taken.clear()
    for (const number of [...this.#coming.keys()]) this.#gone(number)
    try { host?.stop() } catch (e) { this.#log.error('error stopping engine - %e', e) }
  }
  accept (protocol) { if (this.running && this.send(4, 0, protocol) < 0) throw error('InvalidParametersError', `Invalid protocol ${protocol}`) }
  refuse (protocol) { if (this.running) this.send(5, 0, protocol) }

  // The swarm asks before it dials on its own, for a relay or the DHT. The page's own dials have passed the gates.
  #gate = {
    known: (addr, peer) => [...this.#dials.values()].some(d => d.addr === addr && (!peer || !d.peer || d.peer === peer)),
    ask: async (addr, peer) => {
      const { connectionGater: gater } = this.#components
      if (peer && await gater.denyDialPeer?.(peerIdFromString(peer)) === true) return false
      return !await gater.denyDialMultiaddr?.(multiaddr(peer ? addr + '/p2p/' + peer : addr))
    },
    relayed: async (relay, peer) => {
      await this.#components.upgrader.gate('denyInboundRelayedConnection', [peerIdFromString(relay), peerIdFromString(peer)])
      return true
    }
  }
  // The swarm only learns that the gater refused. Whoever dialled gets to know more.
  async #passes (dial, method, ...args) {
    try { await this.#components.upgrader.gate(method, args) } catch (err) {
      if (dial) dial.refusal = err
      throw err
    }
  }
  // Before the upgrade, and after the handshake: 4 and 5 if that has settled the muxer too
  #upgrade = async (id, stage, addr, name) => {
    const { connectionManager, upgrader } = this.#components
    const inbound = stage % 2 === 1
    const peer = name ? peerIdFromString(name) : undefined
    const direction = inbound ? 'inbound' : 'outbound'
    const own = this.#attached.get(String(id))
    const conn = own ?? this.#link(id, { remoteAddr: whole(addr, name, direction), direction })
    const dial = [...this.#dials.values()].find(d => own ? d.maConn === own : d.addr === addr)
    const steps = own || /\/wss?$/.test(addr)
    if (stage < 2) {
      if (steps) progress(dial, `upgrader:encrypt-${direction}-connection`)
      if (dial && !dial.maConn) dial.upgrade = upgrader.count('dials', direction)
      if (inbound) {
        if (!connectionManager.acceptIncomingConnection(conn)) return false
        connectionManager.afterUpgradeInbound()
        await upgrader.gate('denyInboundConnection', [conn])
      } else if (peer) await this.#passes(dial, 'denyOutboundConnection', peer, conn)
      return own || conn.status === 'open'
    }
    await this.#passes(dial, inbound ? 'denyInboundEncryptedConnection' : 'denyOutboundEncryptedConnection', peer, conn)
    if (steps && stage < 4) progress(dial, `upgrader:multiplex-${direction}-connection`)
    await this.#passes(dial, inbound ? 'denyInboundUpgradedConnection' : 'denyOutboundUpgradedConnection', peer, conn)
    return own || conn.status === 'open'
  }
  // The same object for a connection at every gate and afterwards. A gater may keep something with it, or end it by itself.
  #link (number, init) {
    const { logger } = this.#components
    const link = this.#coming.get(String(number)) ?? Object.assign(new Link(this), { log: logger.forComponent(`libp2p:${init.direction}:${number}`) })
    if (this.running) this.#coming.set(String(number), link)
    return Object.assign(link, init)
  }
  // The swarm has ended a connection, and is still running when it says so.
  #gone = number => {
    const link = this.#coming.get(String(number))
    if (this.#coming.delete(String(number))) queueMicrotask(() => link.end(error('ConnectionClosedError')))
  }

  #wake = () => {
    if (this.#queued || !this.running) return
    this.#queued = true
    queueMicrotask(() => {
      this.#queued = false
      this.#pump()
    })
  }
  #pump () {
    for (let i = 0; i < 128 && this.running; i++) {
      try {
        const { status, text, parts } = this.#host.call(0)
        if (status <= 0) return this.#reset()
        if (text) this.#event(text, parts)
      } catch (err) { return this.#failed(err) }
    }
  }
  #failed (err) {
    if (!this.running) return
    this.#end(err)
    this.#options.failed(err)
  }
  send (op, id, data) { return this.command(op, id, data).status }
  command (op, id, data) {
    if (!this.#host) throw error('NotStartedError')
    try {
      const res = this.#host.call(op, +id, data)
      this.#wake()
      return res
    } catch (err) {
      this.#failed(err)
      throw err
    }
  }
  wait (key, opts, cancel) {
    const w = { ...deferred(opts?.signal, cancel), options: opts?.options }
    const group = this.#pending.get(key) ?? new Set()
    this.#pending.set(key, group)
    group.add(w)
    return w.promise.finally(() => {
      group.delete(w)
      if (!group.size && group === this.#pending.get(key)) this.#pending.delete(key)
    })
  }
  #settle (key, value, err) {
    const group = this.#pending.get(key)
    this.#pending.delete(key)
    for (const w of group ?? []) err ? w.reject(err) : w.resolve(value)
  }

  async #dial (entry, signal, begin) {
    signal?.throwIfAborted()
    if (!this.running) throw error('NotStartedError')
    const id = ++this.#serial
    this.#dials.set(String(id), entry)
    const end = op => { if (this.#dials.delete(String(id)) && this.running) this.send(op, id) }
    const done = this.wait('dial:' + id, { signal }, () => end(32))
    done.catch(() => {})
    try {
      const code = begin(id)
      if (code === -2) this.#pump()
      const existing = code === -2 && this.#direct(entry.peer)
      if (existing) return existing
      if (code < 0) throw error('DialError', code === -3 ? 'Too many dials at once' : 'The address cannot be dialed')
      return await done
    } finally { end(33) }
  }
  #direct (peer) {
    const all = [...this.#links.values()].map(l => l.connection).filter(c => String(c.remotePeer) === peer && c.status === 'open')
    return all.find(c => c.direct) ?? all[0]
  }
  // The connection manager has looked for a connection already.
  dial (ma, { signal, onProgress, log, ended } = {}) {
    const { upgrader } = this.#components
    const entry = { addr: bare(ma), peer: String(peerOf(ma) ?? ''), onProgress, log, ended, upgrade: false }
    return this.#dial(entry, signal, id => this.send(60, id, String(ma))).catch(err => {
      if (entry.upgrade) upgrader.failed('outbound', err)
      throw err
    })
  }
  // Lets the swarm set up a connection over bytes that the page carries.
  attach (raw, maConn, direction, peer, { signal, onProgress, limits } = {}) {
    let number
    return this.#dial({ addr: bare(maConn.remoteAddr), peer: String(peer ?? ''), onProgress, maConn, limits }, signal, id => {
      const fd = this.#host.adopt(raw)
      if (fd < 0) return -3
      const { status, parts, result } = this.command(61, id, `${fd} ${direction === 'inbound' ? 'in' : 'out'} ${peer ?? '-'} ${known(maConn.remoteAddr) ? maConn.remoteAddr : '/ip4/0.0.0.0/tcp/0'}`)
      if (status < 0) this.#host.release(fd)
      else {
        number = text(result ?? parts[0])
        this.#attached.set(number, maConn)
        progress({ onProgress }, `upgrader:encrypt-${direction}-connection`)
      }
      return status
    }).finally(() => this.#attached.delete(number))
  }
  async reserve (relay, fn, opts) {
    const id = String(relay)
    const known = this.#relays.get(id)
    this.#relays.set(id, { place: known?.place, fn })
    if (known?.place) return known.place
    if (this.send(12, 0, id) < 0) throw error('ReservationFailedError')
    return this.wait('slot:' + id, opts)
  }
  release (relay) {
    this.#relays.delete(String(relay))
    if (this.running) this.send(63, 0, String(relay))
  }

  // A connection that ends cuts its streams off first. Those that the other side had finished aren't broken.
  #reset (link) {
    for (const st of this.#cut) {
      if (link?.muxer.streams.includes(st) && st.remoteWriteStatus === 'closed') st.finish()
      else st.lost()
    }
    this.#cut.clear()
  }
  #event (line, parts) {
    const [kind, id, arg, ...rest] = line.split(' ')
    const link = this.#links.get(id)
    const st = this.#streams.get(id)
    const { events } = this.#components
    if (kind !== 'reset' && kind !== 'closed') this.#reset()
    switch (kind) {
      case 'fetched': this.#settle('fetch:' + id, parts[0]); break
      case 'fetchError': this.#settle('fetch:' + id, null, broken(arg, parts)); break
      case 'validate': case 'gossipPeer': case 'met': case 'graft': case 'prune': case 'heartbeat': case 'lookup': case 'message': case 'subscribe': case 'unsubscribe': case 'rpc':
        for (const s of this.#services) s.onSwarmEvent?.(kind, id, line.slice(kind.length + id.length + 2), parts)
        break
      case 'reserved': {
        const row = this.#relays.get(id)
        if (!row) break
        const self = '/p2p/' + this.#components.peerId
        const addrs = JSON.parse(rest.join(' ')).map(a => multiaddr(a.endsWith(self) ? a.slice(0, -self.length) : a))
        row.place = [addrs, arg * 1000]
        row.fn(...row.place)
        this.#settle('slot:' + id, row.place)
        break
      }
      case 'lost': {
        const row = this.#relays.get(id)
        this.#relays.delete(id)
        row?.fn([])
        this.#settle('slot:' + id, null, error('ReservationFailedError', arg))
        break
      }
      case 'open': this.#opened(id, arg, rest, parts); break
      case 'failed':
        // It doesn't say which one the peers had agreed on. With more than one the page's favourite counts it.
        if (handshake.test(arg)) [...this.#components.upgrader.getConnectionEncrypters().values()].find(e => e?.secured)?.secured(false)
        for (const dial of rest) this.#settle('dial:' + dial, null, this.#dials.get(dial)?.refusal ?? reason(arg))
        break
      case 'closed': {
        const broken = arg.endsWith('Aborted') || (!own(arg) && link?.socket?.broken)
        this.#reset(broken ? undefined : link)
        if (link) this.closed(id, broken ? error('StreamResetError', 'The stream has been reset') : undefined, own(arg))
        break
      }
      case 'pong':
        if (link) link.connection.rtt = Number(arg) / 1e6
        if (link) link.muxer.carried += 64
        this.#settle('ping:' + id, link?.connection.rtt)
        break
      case 'pingFailed': this.#settle('ping:' + id, null, broken(arg)); break
      case 'identifyFailed': this.#settle('identify:' + id, null, broken(arg)); break
      case 'identify': if (link) this.#heard(id, link, line, parts).catch(err => this.#log.error('could not store what a peer says - %e', err)); break
      case 'stream': if (this.#links.has(arg)) this.#stream(id, this.#links.get(arg), rest.join(' '), parts); break
      case 'refused': this.#settle('stream:' + id, null, error('UnsupportedProtocolError', 'Protocol selection failed - could not negotiate')); break
      case 'reset':
        this.#settle('stream:' + id, null, error('StreamResetError'))
        if (st) this.#cut.add(st)
        break
      case 'drain': st?.flushWrite(); break
      case 'fin': st?.remoteEnd(); break
      case 'data': st?.readable(); break
      default: events.safeDispatchEvent(kind, { detail: line })
    }
  }
  #opened (id, peer, [addr, security, multiplexer, fd, side, number, ...dials], parts) {
    const { upgrader, metrics, logger } = this.#components
    const direction = side.endsWith('Listener') ? 'inbound' : 'outbound'
    const dial = dials.map(n => this.#dials.get(n)).find(Boolean)
    const maConn = dial?.maConn
    const link = this.#link(number, {
      id, direction, remoteAddr: maConn?.remoteAddr ?? whole(addr, peer, direction), log: maConn?.log ?? (dial?.log ? dial.log().newScope(`${direction}:${id}`) : logger.forComponent(`libp2p:${direction}:${id}`)), ...maConn && { timeline: maConn.timeline }
    })
    const muxer = new Muxer(this, id, multiplexer, link)
    const row = { link, muxer, ended: dial?.ended, socket: this.#host.socket(Number(fd)) }
    this.#links.set(id, row)
    this.#coming.delete(number)
    if (!maConn) metrics?.trackMultiaddrConnection(link)
    upgrader.getConnectionEncrypters().get(security)?.secured?.(true)
    row.connection = upgrader.open({
      id, direction, maConn: link, muxer, remotePeer: peerIdFromString(peer), cryptoProtocol: native.test(addr) ? 'native' : security, limits: dial?.limits ?? limitsOf(parts, muxer)
    })
    for (const n of dials) this.#settle('dial:' + n, row.connection)
  }
  closed (id, err, local) {
    const row = this.#links.get(id)
    if (!row) return
    this.#links.delete(id)
    this.#identified.delete(id)
    this.#learned.delete(id)
    if (err && local && this.running) this.send(3, id)
    for (const st of [...row.muxer.streams]) err ? st.abort(err) : st.finish()
    row.link.end(err, local)
    row.ended?.(err, local)
    for (const k of ['identify:', 'ping:']) this.#settle(k + id, null, error('ConnectionClosedError'))
  }
  async #heard (id, { connection }, line, parts) {
    const { peerStore, events, addressManager } = this.#components
    const [protocols, addresses, [agentVersion, protocolVersion]] = JSON.parse(line.slice(10 + id.length))
    const peerId = connection.remotePeer
    const listenAddrs = addresses.map(a => multiaddr(a))
    const info = { peerId, connection, protocols, listenAddrs, agentVersion, protocolVersion }
    if (parts[0].length) info.publicKey = parts[0]
    if (parts[1].length) info.observedAddr = multiaddr(text(parts[1]))
    if (parts[2].length) info.signedPeerRecord = { addresses: listenAddrs, seq: BigInt(text(parts[3])) }
    this.#identified.set(id, info)
    if (!this.#taken.has(0) && !this.#taken.has(1)) return
    if (this.#learned.get(id)) return this.#learned.set(id, this.#learned.get(id) - 1)
    if (info.observedAddr) addressManager.addObservedAddr(info.observedAddr)
    const versions = Object.entries({ AgentVersion: agentVersion, ProtocolVersion: protocolVersion }).filter(([, v]) => v)
    try {
      await peerStore.patch(peerId, {
        ...listenAddrs.length && { addresses: listenAddrs.map(multiaddr => ({ multiaddr, isCertified: !!info.signedPeerRecord })) },
        ...protocols.length && { protocols }, ...parts[2].length && { peerRecordEnvelope: parts[2] }
      })
      if (versions.length) await peerStore.merge(peerId, { metadata: Object.fromEntries(versions.map(([k, v]) => [k, new TextEncoder().encode(v)])) })
    } finally {
      this.#settle('identify:' + id, info)
      events.safeDispatchEvent('peer:identify', { detail: info })
    }
  }
  async ping (target, opts) {
    const c = await this.#components.connectionManager.openConnection(target, opts)
    if (this.send(2, c.id) < 0) throw error('ProtocolError')
    return this.wait('ping:' + c.id, opts)
  }
  async identify (c, opts) {
    opts?.signal?.throwIfAborted()
    if (c.status !== 'open') throw error('ConnectionClosedError')
    if (this.#identified.has(c.id) && this.send(36, c.id) < 0) throw error('ProtocolError')
    return this.wait('identify:' + c.id, opts)
  }
  #stream (id, { muxer }, protocol, parts) {
    const place = parts.length && text(parts[0]).split(' ').map(BigInt)
    const [{ options } = {}] = this.#pending.get('stream:' + id) ?? []
    const [{ streamOptions } = {}] = this.#components.upgrader.getStreamMuxers().values()
    const outbound = this.#pending.has('stream:' + id)
    const session = place && this.#host.stream(...place)
    follow(muxer, session?.line)
    const st = new Stream(id, protocol, outbound ? 'outbound' : 'inbound', {
      session,
      moved: () => moved(muxer),
      read: () => {
        if (!this.#host || this.#streams.get(id) !== st) return
        try {
          const { result } = this.#host.call(8, +id)
          muxer.carried += result?.length ?? 0
          if (result?.length) st.onData(result)
          this.#wake()
        } catch (err) { this.#failed(err) }
      },
      write: buf => {
        let offset = 0
        while (offset < buf.length) {
          const part = buf.subarray(offset, offset + 65536)
          const n = this.send(7, id, part)
          if (n < 0) throw error('StreamStateError')
          offset += n
          muxer.carried += n
          if (n < part.length) break
        }
        return offset
      },
      fin: () => this.send(9, id),
      done: reset => {
        this.#streams.delete(id)
        muxer.streams = muxer.streams.filter(s => s !== st)
        if (this.running) this.send(reset ? 10 : 11, id)
      }
    }, { ...streamOptions, ...options })
    st.log = this.#components.logger.forComponent(protocol)
    muxer.streams.push(st)
    this.#streams.set(id, st)
    if (outbound) this.#settle('stream:' + id, st)
    else muxer.safeDispatchEvent('stream', { detail: st })
  }
}

function limitsOf (parts, muxer) {
  if (!parts.length) return
  const [duration, data] = text(parts[0]).split(' ')
  const expires = Date.now() + Number(duration) * 1000
  const limits = {}
  if (+duration) Object.defineProperty(limits, 'seconds', { get: () => Math.round((expires - Date.now()) / 1000) })
  if (+data) Object.defineProperty(limits, 'bytes', { get: () => BigInt(Math.max(0, data - muxer.carried)) })
  return limits
}
// Why an exchange of the swarm's own failed
function broken (why, parts) {
  if (why === 'Said') return error('ProtocolError', 'Error in fetch protocol response: ' + text(parts[0]))
  return error({ 'Error.TimedOut': 'TimeoutError', 'Error.Refused': 'UnsupportedProtocolError' }[why] ?? 'ProtocolError')
}
// Why a connection ended, as Blood writes it
const own = why => why.endsWith('Local')
// Transports that encrypt by themselves
const native = /\/web(rtc|rtc-direct|transport)(\/(certhash|p2p)\/[^/]+)*$/
const handshake = /PeerMismatch|\b(Noise|NoIdentity)\b/
function reason (text) {
  const why = text.replace(/^Reason\./, '')
  if (why === 'ConnectTimedOut' || why === 'timeout') return error('TimeoutError', 'The dial took too long')
  if (why === 'NotPublic') return error('ConnectionInterceptedError', 'The connection is blocked by the connection gater')
  if (why.includes('PeerMismatch')) return error('EncryptionFailedError', 'The peer has another peer id than expected')
  if (/^Link\b.*\b(Noise|Security|NoIdentity)\b/.test(why)) return error('EncryptionFailedError', why)
  if (/^Link\b.*\b(Muxer|Yamux)\b/.test(why)) return error('MuxerUnavailableError', why)
  return error('ConnectionFailedError', why)
}
