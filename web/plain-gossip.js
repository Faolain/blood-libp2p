// GossipSub over the streams of the page: on connections with an encryption or a muxer of its own, and wherever a service was given another
// registrar than its node's. The swarm keeps the router, and this opens the streams, reads them and writes what the router has for each peer.
// It only loads once there is such a connection.
import { bytes, error } from './values.js'
import { messages, framed } from './frames.js'
import { moduleForPage } from './host.js'
import { join } from './util.js'

const head = part => Uint8Array.of(part.length, ...part)
const open = c => c.status === 'open'

export class Guests {
  #node
  #protocols
  #settings
  #log
  #peers = new Map()
  #streams = 0
  constructor (node, protocols, settings, log) {
    this.#node = node
    this.#protocols = protocols
    this.#settings = settings
    this.#log = log
  }
  // 1 if we can write to it and 2 if it called us
  #host ({ name, connections }, protocol, writable) {
    const [connection] = connections
    if (!connection) return false
    const [addr] = String(connection.remoteAddr).split(/\/p2p\/| /)
    return this.#node.send(57, writable | (connection.direction === 'inbound' ? 2 : 0), `${name} ${protocol} ${addr}`) >= 0
  }
  #find (connection) {
    const name = String(connection.remotePeer)
    let p = this.#peers.get(name)
    if (!p) this.#peers.set(name, p = { name, connections: new Set(), fails: 0, rest: 0, sending: Promise.resolve() })
    if (!p.connections.has(connection)) {
      p.connections.add(connection)
      connection.addEventListener('close', () => {
        p.connections.delete(connection)
        if (!p.connections.size) this.left(name)
      }, { once: true })
    }
    return p
  }
  /** The peer speaks a protocol of ours. */
  met (connection) { if (open(connection) && this.#node.engine.running) this.#speak(this.#find(connection)) }
  // Opens our stream to a peer unless there is one, or the swarm has its own.
  #speak (p) {
    if (p.stream || (!p.opening && !this.#host(p, this.#protocols[0], 0))) return
    return p.opening ??= this.#open(p).catch(err => {
      // The next tries have pauses that double, as those of the swarm.
      p.rest = 2 ** Math.min(p.fails++, 6)
      this.#log.error('createOutboundStream error', err)
    }).finally(() => { p.opening = undefined })
  }
  async #open (p) {
    const connection = [...p.connections].find(open)
    const stream = await connection.newStream(this.#protocols, { runOnLimitedConnection: this.#settings.limited, signal: AbortSignal.timeout(10000) })
    if (this.#peers.get(p.name) !== p) return stream.abort(error('AbortError', 'The peer has left'))
    p.fails = 0
    p.stream = stream
    this.#host(p, stream.protocol, 1)
    stream.addEventListener('close', () => {
      if (p.stream !== stream) return
      p.stream = undefined
      p.rest = 1
      // Nothing goes to it until there is another.
      if (this.#peers.get(p.name) === p) this.#host(p, stream.protocol, 0)
    }, { once: true })
  }
  /** A stream that a peer has opened to us. The one before ends, as in js-libp2p. */
  async accept (stream, connection) {
    if (!this.#node.engine.running) return stream.abort(error('NotStartedError'))
    const p = this.#find(connection)
    const before = p.heard
    p.heard = stream
    before?.close().catch(err => before.abort(err))
    const id = ++this.#streams
    const input = messages(stream, this.#settings.longest)
    // What the router answers has to go somewhere.
    await this.#speak(p)
    // A peer that has lost its stream may have forgotten what we follow.
    if (before && p.stream && this.#peers.get(p.name) === p) this.#host(p, p.stream.protocol, 1)
    const about = join(...[connection.remotePeer.toMultihash().bytes, bytes(stream.protocol)].map(head))
    try {
      while (this.#peers.get(p.name) === p) await this.#hear(id, stream, connection, join(about, await input.read()))
    } catch (err) {
      if (open(stream)) err.name === 'UnexpectedEOFError' ? await stream.close().catch(err => stream.abort(err)) : stream.abort(err)
    } finally { if (p.heard === stream) p.heard = undefined }
  }
  async #hear (id, stream, connection, data) {
    for (let code; !(code > 0);) {
      code = this.#node.send(59, id, data)
      if (code === -1) throw error('InvalidMessageError', 'The peer has sent a broken RPC')
      if (code === -2) return connection.abort(error('InvalidMessageError', 'Without the code for its key a message cannot be checked'))
      if (code) continue
      // It names a key that needs more code. Meanwhile the peer has to wait, and the page goes on in any case.
      stream.pause()
      await Promise.all([moduleForPage('keys', true).catch(() => {}), new Promise(resolve => setTimeout(resolve, 20))])
      if (open(stream)) stream.resume()
    }
  }
  /** What the router has for a peer. The swarm counts it as waiting until it hears that it is gone. */
  send (name, rpc) {
    const p = this.#peers.get(name)
    if (!p) return
    const stream = p.stream
    // Without a stream it is lost, but no longer waiting.
    p.sending = p.sending.then(async () => {
      if (stream && open(stream) && !stream.send(framed(rpc))) await stream.onDrain()
    }).catch(err => stream.abort(err)).then(() => { if (this.#peers.get(name) === p) this.#node.send(58, rpc.length, name) })
  }
  /** Each heartbeat looks for peers without a stream. */
  beat () {
    for (const p of this.#peers.values()) {
      if (p.stream || p.opening || --p.rest > 0) continue
      this.#speak(p)
    }
  }
  /** The peer has gone, or doesn't speak pubsub any more. */
  left (name) {
    const p = this.#peers.get(name)
    if (!p) return
    this.#peers.delete(name)
    if (this.#node.engine.running) this.#node.send(58, 0, name)
    for (const stream of [p.stream, p.heard]) if (stream && open(stream)) stream.close().catch(err => stream.abort(err))
  }
  stop () { for (const name of [...this.#peers.keys()]) this.left(name) }
}
