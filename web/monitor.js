import { lastMoved, heardOn, revives } from './connection.js'
import { bytes, error } from './values.js'
import { random } from './host.js'
import { both } from './util.js'

class Average {
  value = 0
  variance = 0
  forecast = 0
  #time
  #span
  constructor (span) { this.#span = span }
  get deviation () { return Math.sqrt(this.variance) }
  push (value) {
    const now = Date.now()
    if (this.#time == null) this.value = value
    else {
      const a = 1 - Math.exp((this.#time - now) / this.#span)
      const diff = value - this.value
      this.value += a * diff
      this.variance = (1 - a) * (this.variance + a * diff * diff)
      this.forecast = this.value + a * diff
    }
    this.#time = now
  }
}

// A limit that follows how long the last pings took
export class Patience {
  #init
  #metric
  #rows
  #next
  constructor (init, metrics, name) {
    this.#init = { timeoutMultiplier: 1.2, failureMultiplier: 2, minTimeout: 5000, maxTimeout: 60000, interval: 5000, ...init }
    this.#rows = { success: new Average(this.#init.interval), failure: new Average(this.#init.interval) }
    this.#next = new Average(this.#init.interval)
    this.#metric = metrics?.registerMetricGroup(name)
  }
  begin (stop) {
    const { timeoutMultiplier, failureMultiplier, minTimeout, maxTimeout } = this.#init
    const signal = both(stop, AbortSignal.timeout(Math.min(maxTimeout, Math.max(minTimeout, Math.round(this.#next.value * timeoutMultiplier)))))
    const start = Date.now()
    const end = () => {
      const time = Date.now() - start
      const kind = signal.aborted ? 'failure' : 'success'
      const row = this.#rows[kind]
      row.push(time)
      this.#next.push(signal.aborted ? time * failureMultiplier : time)
      this.#metric?.update({
        [kind + 'MovingAverage']: row.value, [kind + 'Deviation']: row.deviation, [kind + 'Forecast']: row.forecast, [kind + 'Variance']: row.variance, [kind]: time
      })
    }
    return { signal, end }
  }
  async run (stop, fn) {
    const { signal, end } = this.begin(stop)
    try { return await fn(signal) } finally { end() }
  }
}

// Pings every connection now and then, and ends those that don't answer.
export class ConnectionMonitor {
  #components
  #init
  #log
  #patience
  #timer
  #stop
  constructor (components, init = {}) {
    this.#components = components
    this.#init = { pingInterval: 10000, protocolPrefix: 'ipfs', abortConnectionOnPingFailure: true, ...init }
    this.#log = components.logger.forComponent('libp2p:connection-monitor')
    this.#patience = new Patience(init.pingTimeout, components.metrics, 'libp2p_connection_monitor_ping_time_milliseconds')
  }
  get [Symbol.toStringTag] () { return '@libp2p/connection-monitor' }
  get [Symbol.for('@libp2p/service-capabilities')] () { return ['@libp2p/connection-monitor'] }
  start () {
    const waiting = new WeakSet()
    this.#stop = new AbortController()
    this.#timer = setInterval(() => {
      const start = Date.now()
      for (const conn of this.#components.connectionManager.getConnections()) {
        // The limit grows with slow pings, past the pause between two of them.
        if (waiting.has(conn)) continue
        waiting.add(conn)
        const before = heardOn(conn)
        this.#patience.run(this.#stop.signal, signal => this.#ping(conn, signal)).catch(async err => {
          this.#log.error('error during heartbeat - %e', err)
          // On a slow line a ping waits behind the data of the others. While that moves the peer is alive, and if it stops, the next ping tells.
          // After a loss WebRTC may hand nothing on for seconds, but packets still come: more than a ping alone would bring from a page that hangs.
          if (err.name === 'TimeoutError' && (lastMoved(conn) >= start || await heardOn(conn) - await before > 2048)) return
          // It has lost its path a moment ago, and a restart is under way.
          if (err.name === 'TimeoutError' && revives(conn)) return
          // The page is pinging this peer itself.
          if (err.name === 'TooManyOutboundProtocolStreamsError') return
          if (this.#init.abortConnectionOnPingFailure) conn.abort(err)
        }).finally(() => waiting.delete(conn))
      }
    }, this.#init.pingInterval)
  }
  stop () {
    this.#stop?.abort()
    clearInterval(this.#timer)
  }
  async #ping (conn, signal) {
    let start = Date.now()
    let stream
    try {
      stream = await conn.newStream(`/${this.#init.protocolPrefix}/ping/1.0.0`, { signal, runOnLimitedConnection: true })
      start = Date.now()
      await echo(stream, random(32), signal)
      conn.rtt = Date.now() - start
      await stream.close({ signal })
    } catch (err) {
      stream?.abort(err)
      // A refusal proves the peer alive as well. go answers two pings of one peer at a time, whatever the connection, and resets the others.
      if (err.name === 'StreamResetError') return
      if (err.name !== 'UnsupportedProtocolError') throw err
      conn.rtt = (Date.now() - start) / 2
    }
  }
}
export function echo (stream, sent, signal) {
  return new Promise((resolve, reject) => {
    let at = 0
    const end = new AbortController()
    const done = (settle, value) => { end.abort(); settle(value) }
    const opts = { signal: end.signal }
    stream.addEventListener('message', ({ data }) => {
      const got = bytes(data)
      if (!got.every((b, i) => b === sent[at + i])) return done(reject, error('ProtocolError', 'Ping answered with other data'))
      at += got.length
      if (at >= sent.length) done(resolve)
    }, opts)
    for (const type of ['close', 'remoteCloseWrite']) stream.addEventListener(type, evt => done(reject, evt.error ?? error('UnexpectedEOFError')), opts)
    signal.addEventListener('abort', () => done(reject, signal.reason), opts)
    try { stream.send(sent) } catch (err) { done(reject, err) }
  })
}
