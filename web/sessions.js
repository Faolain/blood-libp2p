import { rtc } from './rtc.js'
import { Unread } from './unread.js'
// The browser owns HTTP/3 and stream readers/writers. The first stream is
// reserved for Blood's Noise authentication and certificate hash checks.
export function sessions (view, wake, enabled, invoke) {
  const descriptors = new Set()
  const live = new Map()
  const all = new Map()
  let serial = 0n
  function hangup (id) {
    const s = live.get(id)
    if (!s) return
    live.delete(id)
    all.get(s.engine)?.delete(s)
    s.closed = true
    s.events.length = 0
    s.streams.clear()
    s.unread.end()
    try { s.wt.close() } catch {}
  }
  function notify (s, stream, tag) {
    if (s.closed || s.failed) return
    if (s.events.length + s.early.length >= 2048) tag = 1
    if (tag === 1) { s.failed = true; s.events.length = 0 }
    const event = s.id << 32n | stream << 4n | BigInt(tag)
    if (stream && !s.proven && tag !== 1) return s.early.push(event)
    s.events.push(event)
    wake()
  }
  // Forgets a stream and what it holds, also below, where a closed channel keeps what has come. False if that has happened before.
  function leave (s, st) {
    s.unread.add(-(st.input?.length ?? 0))
    st.input = null
    st.reader?.cancel().catch(() => {})
    return s.streams.delete(st.id)
  }
  function overrun (st) {
    st.inbox?.overrun()
    st.reset(Object.assign(Error('Too much unread data'), { name: 'StreamBufferError' }))
    st.writer.abort().catch(() => {})
  }
  // Gives up the fullest stream.
  function drop (s) {
    const size = st => (st.input?.length ?? 0) + (st.inbox?.size ?? 0)
    const st = [...s.streams.values()].reduce((a, b) => size(b) > size(a) ? b : a, {})
    if (size(st)) return overrun(st)
    s.unread.end()
    notify(s, 0n, 1)
  }
  function attach (s, promise, inbound, waitForInput = false) {
    if (s.streams.size >= 256) { notify(s, 0n, 1); return 0n }
    const id = s.next++
    const st = { id, line: s, waitForInput, pending: 0, input: null, finished: false, ended: false }
    s.streams.set(id, st)
    const reset = err => {
      if (!leave(s, st)) return
      st.fault = err?.name
      notify(s, id, 6)
    }
    st.ready = promise.then(pair => {
      st.writer = pair.writable.getWriter()
      st.reader = pair.readable.getReader()
      if (s.closed || !s.streams.has(id)) return
      st.inbox = pair.inbox
      pair.failed?.then(reset)
      if (inbound) notify(s, id, 2)
      pair.stopped?.then(() => {
        if (!s.streams.has(id)) return
        st.finished = true
        notify(s, id, 10)
        if (st.ended) s.streams.delete(id)
      })
      st.read = () => st.reader.read().then(({ value, done }) => {
        if (s.closed || !s.streams.has(id)) return
        if (done) {
          st.ended = true
          notify(s, id, 5)
          if (st.finished) s.streams.delete(id)
        } else if (value.byteLength > 1048576 || (!st.inbox && s.unread.size + value.byteLength > 16777216)) overrun(st)
        else {
          st.input = value
          s.unread.add(value.length)
          if (!s.streams.has(id)) return
          notify(s, id, 3)
          if (st.waitForInput) {
            st.waitForInput = false
            if (st.blocked) { st.blocked = false; notify(s, id, 4) }
          }
        }
      }, reset)
      st.read()
    }).catch(reset)
    st.reset = reset
    return id
  }
  function connect (engine, addr, hashes) {
    const transport = enabled('webTransport')
    if (!transport || live.size >= 32) return 0n
    const serverCertificateHashes = []
    for (let i = 0; i < hashes.length; i += 32) serverCertificateHashes.push({ algorithm: 'sha-256', value: hashes.slice(i, i + 32) })
    const wt = new WebTransport(addr, { serverCertificateHashes })
    const s = reserve(engine)
    s.wt = wt
    const lost = () => notify(s, 0n, 1)
    wt.closed.then(lost, err => {
      transport.reached('end', addr, err)
      lost()
    })
    attach(s, wt.ready.then(async () => {
      transport.reached('open', addr)
      const stream = await wt.createBidirectionalStream()
      transport.reached('stream', addr)
      return stream
    }), false)
    wt.ready.then(async () => {
      const incoming = wt.incomingBidirectionalStreams.getReader()
      while (!s.closed && !s.failed) {
        const { done, value } = await incoming.read()
        if (done) break
        attach(s, Promise.resolve(value), true)
      }
    }).catch(lost)
    return s.id
  }
  function reserve (engine) {
    // The peer's first streams can come before the event that says that we are connected, as in WebKit under load, or before the end of
    // Noise. The swarm would reset them, as it knows no such connection yet. So what happens on them is told once the peer is proven.
    const s = { id: ++serial, engine, controls: [], next: 0n, events: [], early: [], streams: new Map(), unread: new Unread(() => drop(s)) }
    live.set(s.id, s)
    if (!all.has(engine)) all.set(engine, new Set())
    all.get(engine).add(s)
    return s
  }
  function startRTC (engine, addr, answering) {
    const transport = enabled(addr ? 'webRTCDirect' : 'webRTC')
    if (!transport || live.size >= 32) return 0n
    const s = reserve(engine)
    const lost = () => notify(s, 0n, 1)
    const control = (tag, data) => {
      if (s.controls.length >= 64) return lost()
      if (data) s.controls.push(data)
      notify(s, 0n, tag)
    }
    try {
      rtc(s, transport.options, addr, answering, control,
        // Chrome can accept and lose an early send on an incoming channel.
        // Let the stream opener speak first. The swarm still sees Opened
        // immediately and enforces its normal negotiation deadline.
        (pair, inbound) => attach(s, Promise.resolve(pair), inbound, inbound && !addr), lost, invoke)
    } catch { hangup(s.id); return 0n }
    return s.id
  }
  return {
    stream: (id, stream) => live.get(id)?.streams.get(stream),
    release (fd) { descriptors.delete(fd) },
    stop () { for (const id of live.keys()) hangup(id); all.clear(); descriptors.clear() },
    imports: {
      web_descriptor () {
        let fd = 1024
        while (descriptors.has(fd)) fd++
        if (fd >= 1152) return -1
        descriptors.add(fd)
        return fd
      },
      web_has_rtc: () => Number(!!(globalThis.RTCPeerConnection && (enabled('webRTCDirect') || enabled('webRTC')))),
      web_direct: (engine, p, n) => startRTC(engine, view(p, n).slice()),
      web_call: (engine, answering) => startRTC(engine, null, answering),
      web_credit (id, n) { if (live.has(id)) live.get(id).credit = Number(n) },
      web_session_proven (id, p, n) {
        const s = live.get(id)
        if (!s) return
        s.unread.prove(view(p, n))
        s.proven = true
        s.events.push(...s.early.splice(0))
      },
      web_signal (id, kind, p, n) {
        live.get(id)?.signal(kind, new TextDecoder().decode(view(p, n)))
      },
      web_restart: (id, how) => Number(!!live.get(id)?.restart?.(how)),
      web_forgo (id) { live.get(id)?.forgo?.() },
      web_names (id, p, n) {
        const data = new TextEncoder().encode(live.get(id)?.names?.() ?? '')
        if (data.length > n) return 0
        view(p, n).set(data)
        return data.length
      },
      web_control (id, p, n) {
        const data = live.get(id)?.controls.shift()
        if (!data || data.length > n) return 0
        view(p, n).set(data)
        return data.length
      },
      web_session (engine, p, n, h, size) {
        try { return connect(engine, new TextDecoder().decode(view(p, n)), view(h, size)) } catch { return 0n }
      },
      web_next (engine) {
        for (const s of all.get(engine) ?? []) {
          if (s.events.length && (!s.held || s.failed)) {
            const ev = s.events.shift()
            if ((ev & 15n) === 1n) hangup(s.id)
            return ev
          }
        }
        return 0n
      },
      web_hold (id, on) { if (live.has(id)) live.get(id).held = on === 1 },
      web_stream (id) {
        const s = live.get(id)
        // A peer that opens too many loses the connection. We just go without.
        if (!s || s.failed || s.streams.size >= 256) return 0n
        return attach(s, s.wt.createBidirectionalStream(), false)
      },
      web_put (id, stream, p, n) {
        const s = live.get(id)
        const st = s?.streams.get(stream)
        if (!st || st.finished) return -1
        if (st.waitForInput || st.pending >= 131072) { st.blocked = true; return 0 }
        const buf = view(p, n).slice()
        st.pending += n
        st.ready.then(() => st.writer.write(buf)).then(() => {
          st.pending -= n
          if (st.blocked && st.pending < 131072) { st.blocked = false; notify(s, stream, 4) }
        }).catch(st.reset)
        return n
      },
      web_take (id, stream, p, n) {
        const s = live.get(id)
        const st = s?.streams.get(stream)
        if (!st?.input || !n) return 0
        const count = Math.min(n, st.input.length)
        view(p, count).set(st.input.subarray(0, count))
        s.unread.add(-count)
        if (count === st.input.length) { st.input = null; st.read() }
        else { st.input = st.input.subarray(count); notify(s, stream, 3) }
        return count
      },
      web_finish (id, stream, reset) {
        const s = live.get(id)
        const st = s?.streams.get(stream)
        if (!st) return
        st.finished = true
        st.ready.then(async () => {
          if (reset) {
            leave(s, st)
            await Promise.all([st.writer.abort(), st.reader.cancel()])
          } else {
            await st.writer.close()
            if (st.ended) s.streams.delete(stream)
          }
        }).catch(st.reset)
      },
      web_hangup: hangup
    }
  }
}
