import { yamuxSettings, noiseOptions, NOISE_HFS_PROTOCOL_ID } from './init.js'
import { race } from './util.js'
import { inside } from './options.js'
import { invoke, bring, isRare, bytes, text, error, peerIdFromMultihash, publicKeyFromRaw } from './values.js'
import { Stream, Events, deferred, moved } from './stream.js'
import { Unread, prove } from './unread.js'

// The handshakes and muxers of all connections that the page carries itself. Blood has room for 1023, and what doesn't fit would stop
// the whole page. A connection that has its keys gets its muxer, so handshakes end earlier.
export const kept = { count: 0 }
const full = () => error('ConnectionFailedError', 'This page carries too many connections')
function keep (most, make) {
  if (kept.count >= most) throw full()
  const [handle, results] = make()
  if (handle) kept.count++
  return [handle, results]
}
const over = conn => ['closing', 'closed', 'aborted', 'reset'].includes(conn.status)

export const noise = options => encrypter(noiseOptions(options), '/noise', 'noise')
/**
 * Noise that also agrees on a key with ML-KEM-768, so that nobody can read what he records today once he has a quantum computer. A draft, named as in
 * js-libp2p's pull request 3761 and what follows it. `[noiseHFS(), noise()]` prefers it, and `[noiseHFS()]` refuses everybody without it.
 */
export const noiseHFS = options => encrypter(noiseOptions(options, true), NOISE_HFS_PROTOCOL_ID, 'noise-hfs')

function encrypter (own, protocol, name) {
  return components => {
    const node = inside(components)
    const { privateKey, metrics } = node
    const counter = (what, help) => metrics?.registerCounter(`libp2p_${name.replace('-', '_')}_${what}_total`, { help: 'Total count of noise ' + help })
    const counts = {
      done: counter('xxhandshake_successes', 'xxHandshakes successes_'),
      failed: counter('xxhandshake_error', 'xxHandshakes errors'),
      sealed: counter('encrypted_packets', 'encrypted packets successfully'),
      opened: counter('decrypted_packets', 'decrypted packets'),
      broken: counter('decrypt_errors', 'decrypt errors')
    }
    node.logger?.forComponent('libp2p:' + name)
    async function secured (conn, outbound, opts) {
      const muxers = opts?.skipStreamMuxerNegotiation ? undefined : node.upgrader?.getStreamMuxers()
      try {
        const run = own.brought ? (await import('./plain-noise.js')).secure : secure
        const { muxer, ...rest } = await run(conn, privateKey, outbound, own, opts, [...muxers?.keys() ?? []], counts)
        counts.done?.increment()
        return { ...rest, streamMuxer: muxers?.get(muxer) }
      } catch (err) {
        counts.failed?.increment()
        throw err
      }
    }
    return {
      protocol,
      // The swarm has the key of the node, and tells only the node what happens.
      get standard () { return node.own && !own.brought },
      [Symbol.toStringTag]: '@libp2p/' + name,
      [Symbol.for('@libp2p/service-capabilities')]: ['@libp2p/connection-encryption', '@libp2p/' + name],
      noise: own,
      // The swarm has set up a connection, or could not.
      secured: ok => counts[ok ? 'done' : 'failed']?.increment(),
      secureInbound: (conn, opts) => secured(conn, false, opts),
      secureOutbound: (conn, opts) => secured(conn, true, opts)
    }
  }
}

async function secure (conn, key, outbound, own, opts = {}, muxers = [], counts = {}) {
  opts.signal?.throwIfAborted()
  await Promise.all(['tools', 'ed25519', ...own.hybrid ? ['mlkem'] : [], ...isRare(key.type) ? ['keys'] : []].map(part => bring(part, !outbound)))
  // Loading took a while, and nothing would tell us any more.
  opts.signal?.throwIfAborted()
  if (over(conn)) throw error('ConnectionClosedError')
  const type = ['RSA', 'Ed25519', 'secp256k1'].indexOf(key.type)
  const [handle, [initial]] = keep(800, () => invoke((e, ...args) => e.web_secure(outbound | own.hybrid << 1, type, ...args), key.raw, opts.remotePeer?.toMultihash().bytes, own.key, own.prologue, muxers.join('\n')))
  if (!handle) throw error('InvalidPrivateKeyError')
  let live = true
  let established = false
  const ready = deferred(opts.signal, () => stream.abort(opts.signal.reason))
  const step = (op, data) => invoke((e, p, n) => e.web_noise(handle, op, p, n), data)
  const stream = new Stream('', own.hybrid ? NOISE_HFS_PROTOCOL_ID : '/noise', conn.direction, {
    write (data) {
      const [rc, [wire]] = step(1, data)
      if (rc < 0) throw error('InvalidCryptoExchangeError')
      counts.sealed?.increment(Math.ceil(data.length / 65519))
      if (!conn.send(wire)) stream.writableNeedsDrain = true
      return data.length
    },
    async fin () { await conn.close() },
    done (reset) {
      if (!live) return
      live = false
      step(2)
      kept.count--
      conn.removeEventListener('drain', drain)
      conn.removeEventListener('message', receive)
      conn.removeEventListener('close', closed)
      conn.removeEventListener('remoteCloseWrite', end)
      if (reset) conn.abort(error('StreamAbortedError'))
    }
  }, { maxReadBufferLength: conn.maxReadBufferLength, maxWriteBufferLength: conn.maxWriteBufferLength })
  function fail (err) {
    if (established) counts.broken?.increment()
    ready.reject(err)
    stream.abort(err)
  }
  let brought
  function receive ({ data }) {
    if (!live) return
    const [code, parts] = step(0, bytes(data))
    // The handshake needs the code for the peer's key. What comes meanwhile waits in there.
    if (code === -3) {
      brought ??= bring('keys', true).then(() => receive({ data: new Uint8Array() }), fail)
      return
    }
    if (code < 0) return fail(code === -2 ? error('UnexpectedPeerError', 'The peer has another peer id than expected') : error('InvalidCryptoExchangeError'))
    const tx = parts.shift()
    if (tx.length) conn.send(tx)
    if (code > 1) counts.opened?.increment(code >> 1)
    if (code & 1) {
      established = true
      const remotePeer = peerIdFromMultihash({ bytes: parts.shift() })
      const raw = parts.shift()
      remotePeer.publicKey ??= publicKeyFromRaw(raw)
      ready.resolve({ connection: stream, remotePeer, muxer: text(parts.shift()) })
    }
    if (parts[0]?.length) stream.onData(parts[0])
  }
  // What came before the end may still wait for that code.
  function end () { if (brought) brought.then(() => stream.remoteEnd()); else stream.remoteEnd() }
  function closed (evt) {
    ready.reject(evt.error ?? error('ConnectionClosedError'))
    stream.finish(evt.error)
  }
  const drain = () => stream.flushWrite()
  conn.addEventListener('drain', drain)
  conn.addEventListener('message', receive)
  conn.addEventListener('remoteCloseWrite', end)
  conn.addEventListener('close', closed)
  try { if (initial.length) conn.send(initial) } catch (err) { fail(err) }
  return ready.promise
}

const protocol = '/yamux/1.0.0'
export function yamux (options = {}) {
  const settings = yamuxSettings(options)
  return () => ({
    protocol,
    standard: true,
    streamOptions: options.streamOptions,
    [Symbol.toStringTag]: '@libp2p/yamux',
    [Symbol.for('@libp2p/service-capabilities')]: ['@libp2p/stream-multiplexing'],
    settings,
    createStreamMuxer: conn => new Muxer(conn, options, settings)
  })
}

class Muxer extends Events {
  protocol = protocol
  status = 'open'
  #streams = new Map()
  #conn
  #handle
  #opts
  #early = []
  // This muxer gives credit at once, as js-libp2p's does, so nothing else bounds what all its streams hold. Some of them may be closed.
  #full = new Set()
  #unread = new Unread(() => {
    const fullest = [...this.#full].reduce((a, b) => b.readBufferLength > a.readBufferLength ? b : a)
    fullest.abort(error('StreamBufferError', 'Too much unread data'))
  });
  [prove] (peer) { this.#unread.prove(peer) }
  constructor (conn, opts, settings) {
    super()
    this.#conn = conn
    this.#opts = opts
    this.#handle = keep(1000, () => invoke((e, p, n) => e.web_mux(+(conn.direction === 'outbound'), p, n), settings))[0]
    if (!this.#handle) throw full()
    conn.addEventListener('message', this.#receive)
    conn.addEventListener('close', this.#closed)
    // The peer may have left while the gater was asked, and nothing would tell us any more.
    if (over(conn)) this.#dispose()
  }
  get streams () { return [...this.#streams.values()] }
  addEventListener (...args) {
    super.addEventListener(...args)
    if (args[0] === 'stream') queueMicrotask(() => { for (const st of this.#early.splice(0)) this.emit('stream', st) })
  }
  #call (op, id = 0, buf) {
    const [n, results] = invoke((e, p, len) => e.web_yamux(this.#handle, op, id, p, len), buf)
    const wire = results.pop()
    if (wire?.length) this.#conn.send(wire)
    for (let i = 0; i < results.length; i++) {
      const [kind, key] = text(results[i]).split(' ')
      const st = this.#streams.get(+key)
      if (kind === 'open') {
        const stream = this.#create(+key, 'inbound')
        if (this.listenerCount('stream')) this.emit('stream', stream)
        else if (this.#early.push(stream) > (this.#opts.maxEarlyStreams ?? 10)) {
          this.abort(error('MaxEarlyStreamsError', `Too many early streams were opened - ${this.#early.length}/${this.#opts.maxEarlyStreams ?? 10}`))
          break
        }
      } else if (kind === 'data') {
        const data = results[++i]
        st?.onData(data)
      } else if (kind === 'fin') st?.remoteEnd()
      else if (kind === 'reset') st?.finish(error('StreamResetError'))
      else if (kind === 'drain') st?.flushWrite()
      else if (kind === 'end') this.#dispose()
    }
    return n
  }
  #create (id, direction, opts = {}) {
    const stream = new Stream(id, '', direction, {
      moved: () => moved(this),
      unread: {
        add: n => {
          if (stream.readBufferLength) this.#full.add(stream)
          else this.#full.delete(stream)
          this.#unread.add(n)
        }
      },
      write: data => {
        let sent = 0
        for (const most = (this.#opts.maxMessageSize ?? Infinity) - 12; sent < data.length;) {
          const n = this.#call(2, id, data.subarray(sent, sent + most))
          if (n < 0) throw error('StreamStateError')
          if (!n) break
          sent += n
        }
        return sent
      },
      fin: () => this.#call(3, id),
      done: reset => { this.#streams.delete(id); if (reset && this.status === 'open') this.#call(4, id) }
    }, { ...this.#opts.streamOptions, ...opts })
    this.#streams.set(id, stream)
    return stream
  }
  #receive = ({ data }) => {
    if (this.#call(0, 0, bytes(data)) < 0) this.abort(error('ProtocolError'))
  }
  #closed = evt => this.#dispose(evt.error)
  async createStream (opts) {
    opts?.signal?.throwIfAborted()
    if (this.status !== 'open') throw error('MuxerClosedError')
    const id = this.#call(1)
    if (id < 0) throw error('TooManyOutboundProtocolStreamsError')
    return this.#create(id, 'outbound', opts)
  }
  #dispose (err) {
    if (this.status === 'closed') return
    this.status = 'closed'
    this.#conn.removeEventListener('message', this.#receive)
    this.#conn.removeEventListener('close', this.#closed)
    for (const st of this.streams) st.finish(err)
    this.#early = []
    this.#unread.end()
    this.#full.clear()
    this.#call(6)
    kept.count--
  }
  async close (opts) {
    opts?.signal?.throwIfAborted()
    if (this.status !== 'open') return
    this.status = 'closing'
    await race(Promise.all(this.streams.map(st => st.close(opts))), opts?.signal)
    if (this.status !== 'closing') return
    this.#call(5)
    this.#dispose()
  }
  abort (err) {
    if (this.status !== 'open') return
    for (const st of this.streams) st.abort(err)
    this.#dispose(err)
    this.#conn.abort(err)
  }
}
