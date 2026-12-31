// A page cannot close SCTP's window: the browser takes and confirms whatever
// comes. Peers of our own kind give each other credit for every stream, so
// one that nobody reads stops its sender and nothing else. Any other peer
// may send on, up to UNREAD on a stream, and unread.js has a limit for all.
const CREDIT = 262144
const CREDIT_MOST = 1048576
// An offer and an answer have a name each, as js-libp2p in Node copies the
// lines of an offer that it doesn't know into its answer.
const ATTRIBUTE = kind => `a=blood-libp2p-credit-${kind ? 'answer' : 'offer'}:`
const UNREAD = 16777216
// How long a call whose path has died may wait for another one, from the last sign on. A page that has moved is back at its relay after about
// 7 seconds in Firefox, and the dial that finds it there may have to wait for one before.
const PATIENCE = 10000
// The same limits as in pkg/webrtc/restart.blood: a peer may begin five restarts in a row and then one every thirty seconds.
const RESTART_COST = 30000
const RESTARTS = 5
const RESTART_TIME = 10000
// How long a restart may go on for that the peer has joined, when the call would end otherwise
const RESTART_GRACE = 4000

// Contents of a stream that the swarm has not taken, as a stream's reader.
function store (unread, taken, overrun) {
  const queue = []
  let size = 0
  let waiting, ended, failed, room = 0
  const add = n => { size += n; unread.add(n) }
  const box = {
    limit: UNREAD,
    get size () { return size },
    overrun,
    push (data) {
      if (failed) return
      const last = queue.at(-1)
      // Many tiny messages would otherwise cost far more than they carry.
      if (last && data.length <= room) {
        last.set(data, last.length - room)
        room -= data.length
      } else {
        trim()
        room = data.length < 1024 ? 4096 - data.length : 0
        const piece = room ? new Uint8Array(4096) : data
        if (room) piece.set(data)
        queue.push(piece)
      }
      add(data.length)
      serve()
      if (size > box.limit) overrun()
    },
    end () { ended = true; serve() },
    fail (err) { failed ??= err; add(-size); queue.length = 0; serve() }
  }
  function trim () {
    if (room) queue.push(queue.pop().subarray(0, -room))
    room = 0
  }
  function serve () {
    if (!waiting || (!queue.length && !failed && !ended)) return
    const { resolve, reject } = waiting
    waiting = undefined
    if (failed) return reject(failed)
    if (!queue.length) return resolve({ done: true })
    if (queue.length === 1) trim()
    const value = queue.shift()
    add(-value.length)
    resolve({ value, done: false })
    taken(value.length)
  }
  box.read = () => new Promise((resolve, reject) => { waiting = { resolve, reject }; serve() })
  return box
}

// Only browser API objects live here. The other wasm instance can run the
// framing codecs synchronously even when the swarm's stack is suspended.
export function rtc (s, options, addr, ...rest) {
  if (typeof options.rtcConfiguration !== 'function') return connect(s, options, addr, ...rest)
  // The page may have to fetch credentials first. What comes meanwhile waits.
  const early = []
  if (!addr) s.next = 1n
  const ready = Promise.resolve().then(options.rtcConfiguration).then(rtcConfiguration => {
    if (s.closed) throw Error('Peer connection closed')
    connect(s, { ...options, rtcConfiguration }, addr, ...rest)
    for (const message of early) s.signal(...message)
  })
  ready.catch(rest[3])
  s.signal = (...message) => { early.push(message) }
  s.wt = { close () {}, createBidirectionalStream: () => ready.then(() => s.wt.createBidirectionalStream()) }
}
function connect (s, options, addr, answering, controls, incoming, lost, invoke) {
  const pc = new RTCPeerConnection({ ...options.rtcConfiguration, iceServers: options.rtcConfiguration?.iceServers ?? [] })
  const { maxMessageSize = 4096, maxBufferedAmount = 131072, finAckTimeout = 10000 } = options.dataChannel ?? {}
  // Fields and lengths around the data take up to eight bytes.
  const payload = Uint8Array.of((maxMessageSize - 8) >> 8, (maxMessageSize - 8) & 255)
  const string = x => new TextDecoder().decode(x)
  const encode = (op, value, extra) => {
    const [n, out] = invoke((e, ...a) => e.web_rtc(op, ...a), value, extra)
    if (n < 0) throw Error('Invalid WebRTC frame')
    return out
  }
  let init, setup, started
  function channel (dc, outbound = false) {
    dc.binaryType = 'arraybuffer'
    dc.bufferedAmountLowThreshold = maxBufferedAmount >> 1
    let pending, end, finished, ack, reject, resume, gone
    let came = 0, read = 0, granted = CREDIT, sent = 0, allowed = 0
    const ready = new Promise((resolve, fail) => {
      reject = fail
      dc.onopen = resolve
      if (dc.readyState === 'open') resolve()
    })
    ready.catch(() => {})
    let halted
    const stopped = new Promise(resolve => { halted = resolve })
    // The handshake's channel stays open: rust doesn't answer on a new one with its number.
    const finish = () => { if (ack && end && finished && !dc.negotiated) dc.close() }
    const push = (kind, data = '') => {
      for (const bytes of encode(kind, data, payload)) dc.send(bytes)
    }
    let lose
    const failed = new Promise(resolve => { lose = resolve })
    const reset = (name = 'StreamResetError') => {
      if (gone) return
      gone = Object.assign(Error('Data channel closed'), { name })
      reject(gone)
      resume?.()
      if (!end || name !== 'StreamResetError') {
        inbox.fail(gone)
        lose(gone)
      }
      if (!leaving) dc.close()
    }
    // After close() the browser gives the number to the next stream, and go may still have something to say to the old one.
    // So the peer closes first, if it does (rust doesn't).
    let leaving = false
    const abort = () => {
      if (dc.readyState !== 'open') return dc.close()
      if (leaving) return
      leaving = true
      setTimeout(() => dc.close(), 1000)
      push(2)
    }
    const inbox = store(s.unread, n => {
      read += n
      if (!s.credit || end || gone || dc.readyState !== 'open') return
      const most = Math.min(Math.max(read, CREDIT), CREDIT_MOST, Math.max(inbox.limit, CREDIT))
      if (read + most < granted + most / 2) return
      granted = read + most
      push(11, String(granted))
    }, () => { try { abort() } catch {} reset('StreamBufferError') })
    dc.onerror = dc.onclose = () => reset()
    dc.onbufferedamountlow = () => resume?.()
    dc.onmessage = ({ data }) => {
      if (gone) return
      try {
        // A local open event does not mean the peer has registered init.
        // Keep its ID out of circulation until the peer closes it or we
        // get a response on a channel we opened after init. The peer can
        // open its own streams before it has even received our init.
        if (outbound && init) { init.close(); init = undefined }
        if (!(data instanceof ArrayBuffer) || data.byteLength + (pending?.length || 0) > 65536) return reset()
        let b = new Uint8Array(data)
        if (pending) {
          const joined = new Uint8Array(pending.length + b.length)
          joined.set(pending)
          joined.set(b, pending.length)
          b = joined
          pending = undefined
        }
        while (b.length) {
          const [n, [flags, payload, credit]] = invoke((e, ...a) => e.web_rtc(8, ...a), b)
          if (n < 0) return reset()
          if (!n) { pending = b.slice(); break }
          b = b.subarray(n)
          if (credit) {
            allowed = Math.max(allowed, Number(string(credit)))
            resume?.()
          }
          if (payload.length) {
            came += payload.length
            if (end || (s.credit && came > granted)) return reset()
            inbox.push(payload)
            if (gone) return
          }
          if (flags[0] === 0 && !end) {
            end = true
            inbox.end()
            push(3)
          } else if (flags[0] === 1) {
            // The peer reads no more, but may well go on sending. Our
            // direction ends, and what still waits has no reader.
            if (!finished) { finished = true; push(0); resume?.(); halted() }
          } else if (flags[0] === 3) ack = true
          else if (flags[0] < 3) return reset()
          finish()
        }
      } catch { reset() }
    }
    return {
      stopped,
      failed,
      inbox,
      readable: { getReader: () => ({ read: inbox.read, cancel: async () => inbox.fail(Error('Cancelled')) }) },
      writable: new WritableStream({
        // An abort waits for the write under way.
        start (c) {
          c.signal.addEventListener('abort', () => {
            gone ??= Error('Aborted')
            reject(gone)
            resume?.()
          })
        },
        async write (buf) {
          await ready
          while (buf.length) {
            const room = s.credit ? Math.max(allowed, s.credit) - sent : buf.length
            if (gone) throw gone
            if (finished) return
            if (dc.bufferedAmount >= maxBufferedAmount || room <= 0) {
              await new Promise(resolve => { resume = resolve })
              continue
            }
            const part = buf.subarray(0, room)
            push(4, part)
            sent += part.length
            buf = buf.subarray(part.length)
          }
        },
        async close () {
          await ready
          if (!finished) { finished = true; push(0) }
          setTimeout(() => { ack = true; finish() }, finAckTimeout)
          finish()
        },
        abort
      })
    }
  }
  pc.ondatachannel = ({ channel: dc }) => {
    started?.()
    // Incoming channels are already open. Close init here, before Firefox
    // can deliver a queued remote close and skip the reciprocal SCTP reset.
    if (dc.label === 'init') { dc.close(); return }
    incoming(channel(dc), true)
  }
  let renewal
  pc.onconnectionstatechange = () => {
    if (pc.connectionState === 'closed' || (pc.connectionState === 'failed' && !s.established)) lost()
    else if (s.established) renewal.state(pc.connectionState)
    if (!addr && pc.connectionState === 'connected' && !s.established) {
      s.established = true
      renewal = renewing(s, pc, answering, controls, lost, encode)
      // A dialer that opens nothing by itself still has to be answered.
      if (answering) setTimeout(started, 1000)
      controls(9)
    }
  }
  s.heard = async () => {
    let sum = 0
    for (const row of (await pc.getStats()).values()) if (row.type === 'candidate-pair') sum += row.bytesReceived ?? 0
    return sum
  }
  s.wt = {
    close () {
      renewal?.stop()
      pc.close()
    },
    async createBidirectionalStream () {
      // ICE/DTLS can be connected while SCTP is still starting. WebKit never
      // tells of the opening of a channel that is being created at the very
      // moment SCTP comes up. The dialer waits for its init to open, and the
      // other side for it to come.
      if (setup) await setup
      if (s.closed) throw Error('Peer connection closed')
      return channel(pc.createDataChannel(''), true)
    }
  }
  if (addr) {
    incoming(channel(pc.createDataChannel('', { negotiated: true, id: 0 })), false)
    pc.createOffer().then(async offer => {
      const [answer, prologue, local] = encode(options.dialerVersion === 1 ? 10 : 9, offer.sdp, addr)
      controls(7, prologue)
      await pc.setLocalDescription({ type: offer.type, sdp: string(local) })
      await pc.setRemoteDescription({ type: 'answer', sdp: string(answer) })
    }).catch(lost)
    return
  }
  s.next ||= 1n
  const send = (kind, text) => controls(8, encode(5 + kind, text)[0])
  const describe = async desc => {
    const kind = desc.type === 'offer' ? 0 : 1
    const credit = !answering || s.credit ? ATTRIBUTE(kind) + CREDIT + '\r\n' : ''
    send(kind, desc.sdp + credit)
    await pc.setLocalDescription(desc)
  }
  // The stream for them is over once we are connected. A restart brings another.
  pc.onicecandidate = ({ candidate }) => { if (candidate && (!s.established || renewal.busy())) send(2, JSON.stringify(candidate)) }
  let chain = Promise.resolve()
  if (answering) {
    setup = new Promise(resolve => { started = () => { setup = undefined; resolve() } })
  } else {
    init = pc.createDataChannel('init')
    setup = new Promise(resolve => {
      const ready = () => { setup = undefined; resolve() }
      init.onopen = ready
      init.onclose = () => { init = undefined; ready() }
    })
    chain = pc.createOffer().then(describe).catch(lost)
  }
  s.signal = (kind, value) => {
    if (s.established) return renewal.signal(kind, value)
    if (kind === 98) return
    chain = chain.then(async () => {
      if (s.closed) return
      if (kind === 2) {
        if (value) await pc.addIceCandidate(JSON.parse(value))
        return
      }
      if (kind !== (answering ? 0 : 1) || pc.remoteDescription) throw Error('Unexpected signaling message')
      s.said = value
      s.credit = Number(value.split(ATTRIBUTE(kind))[1]?.split('\r')[0]) || undefined
      await pc.setRemoteDescription({ type: answering ? 'offer' : 'answer', sdp: value })
      if (answering) await describe(await pc.createAnswer())
    }).catch(lost)
  }
}

// ICE restarts of a call that is up: another path, on which DTLS, SCTP and all streams go on. The swarm decides whether there is one and
// brings the signaling stream (pkg/swarm/restart.blood), as only it knows whether the peer can do it.
function renewing (s, pc, answering, controls, lost, encode) {
  const part = desc => /^a=setup:(\w+)/m.exec(desc)?.[1] === 'active' ? 1 : 2
  const ufrag = desc => /^a=ice-ufrag:(\S+)/m.exec(desc?.sdp ?? desc)?.[1]
  // The local description loses this when we restart by ourselves.
  const own = part(pc.localDescription?.sdp)
  // What the peer said at first, and its part in DTLS, stand for as long as the connection does.
  const first = new TextEncoder().encode(s.said)
  const theirs = () => answering ? 3 - own : part(s.said)
  let names, round, giving
  let chain = Promise.resolve()
  let [hope, calm, paid] = [0, 0, 0]
  const settled = () => { names = ufrag(pc.currentLocalDescription) + ':' + ufrag(pc.currentRemoteDescription) }
  settled()

  // Asks the swarm for a restart. It says `forgo` if there can be none, and then all is as if we hadn't asked.
  // Once the browser has told us of another network, the peer needn't be waited for.
  function quiet (moved) {
    hope = performance.now() + PATIENCE
    controls(moved ? 14 : 11)
  }
  const online = () => quiet(true)
  // It tells of changed speeds too, and only some browsers have the type.
  const link = globalThis.navigator?.connection
  let type = link?.type
  const changed = () => {
    if (link.type === type) return
    type = link.type
    if (type !== 'none') quiet(true)
  }
  globalThis.addEventListener?.('online', online)
  // The connection ends when the time is up, as without us. Only a restart that the peer has joined may still finish.
  function judge () {
    clearTimeout(giving)
    if (pc.connectionState === 'connected') return
    // Firefox takes DTLS and the channels down when it gives up. In others they wait for another path.
    if (pc.connectionState === 'failed' && pc.sctp?.transport?.state === 'failed') return lost()
    const left = Math.max(hope, round?.heard + RESTART_GRACE || 0) - performance.now()
    if (left > 0) giving = setTimeout(judge, left)
    else lost()
  }
  link?.addEventListener?.('change', changed)

  const pair = async () => {
    const all = [...(await pc.getStats()).values()]
    const id = all.find(x => x.type === 'transport')?.selectedCandidatePairId
    return all.find(x => x.type === 'candidate-pair' && (id ? x.id === id : x.selected))
  }
  function over (r, ok) {
    if (round !== r || s.closed) return
    round = undefined
    clearTimeout(r.timer)
    if (ok) settled()
    else chain = chain.then(() => round || pc.signalingState !== 'have-local-offer' ? undefined : pc.setLocalDescription({ type: 'rollback' })).catch(() => {})
    controls(ok ? 12 : 13)
    if (hope) judge()
  }
  const next = (r, step) => { chain = chain.then(() => round === r && !s.closed ? step() : undefined).catch(() => over(r, false)) }
  async function tell (r, desc) {
    if (round !== r || s.closed) return
    controls(8, encode(desc.type === 'offer' ? 5 : 6, desc.sdp)[0])
    await pc.setLocalDescription(desc)
  }
  const add = async text => { try { await pc.addIceCandidate(JSON.parse(text)) } catch {} }
  // The new path is there once another pair than the last is in use.
  async function watch (r, old) {
    while (round === r && !s.closed) {
      const now = await pair().catch(() => {})
      if (['connected', 'completed'].includes(pc.iceConnectionState) && now?.state === 'succeeded' && now.id !== old?.id) return over(r, true)
      await new Promise(resolve => setTimeout(resolve, 100))
    }
  }
  // `how` as in pkg/web/session.blood
  s.restart = how => {
    const now = performance.now()
    if (s.closed || (round && (!how || (how === 2 && !round.answering && !round.heard)))) return false
    if (how) {
      paid = Math.max(paid, now) + RESTART_COST
      if (paid > now + RESTARTS * RESTART_COST) {
        paid -= RESTART_COST
        return false
      }
    }
    clearTimeout(round?.timer)
    const r = round = { answering: !!how, held: [], words: 0 }
    r.timer = setTimeout(() => over(r, false), RESTART_TIME)
    s.controls.length = 0
    next(r, async () => {
      if (pc.signalingState === 'have-local-offer') await pc.setLocalDescription({ type: 'rollback' })
      if (!how) await tell(r, await pc.createOffer({ iceRestart: true }))
    })
    return true
  }
  s.forgo = () => {
    hope = 0
    clearTimeout(giving)
    if (pc.connectionState === 'failed') lost()
  }
  s.names = () => names
  /** Whether the silence of this call has a reason that may soon be over */
  s.reviving = () => !!round || performance.now() < Math.max(hope, calm)
  return {
    // More of them than the swarm takes would end the call.
    busy: () => !!round && s.controls.length < 48,
    state (now) {
      if (now === 'connected' && hope) {
        hope = 0
        calm = performance.now() + 5000
      }
      // Some browsers skip the first of the two. The second is where they would have ended it.
      if (now === 'disconnected' || (now === 'failed' && !hope)) quiet()
      if (hope) judge()
    },
    signal (kind, value) {
      const r = round
      if (!r || (kind === 98 && r.heard)) return
      next(r, async () => {
        if (kind === 98) return r.heard || over(r, false)
        if (kind === 2) {
          if (++r.words <= 64) r.heard ? await add(value) : r.held.push(value)
          return
        }
        if (r.heard || kind !== (r.answering ? 0 : 1)) throw Error('Unexpected signaling message')
        r.heard = performance.now()
        const fresh = new TextEncoder().encode(value)
        const text = new TextDecoder().decode(encode(12, Uint8Array.of(...first, ...fresh), Uint8Array.of(r.answering ? 0 : theirs(), first.length >> 8, first.length & 255))[0])
        if (ufrag(text) === ufrag(pc.currentRemoteDescription)) throw Error('Not a restart')
        const old = await pair()
        await pc.setRemoteDescription({ type: r.answering ? 'offer' : 'answer', sdp: text })
        if (r.answering) await tell(r, await pc.createAnswer())
        for (const c of r.held) await add(c)
        watch(r, old)
      })
    },
    stop () {
      clearTimeout(giving)
      clearTimeout(round?.timer)
      globalThis.removeEventListener?.('online', online)
      link?.removeEventListener?.('change', changed)
    }
  }
}
