import { sessions } from './sessions.js'
import { Unread } from './unread.js'
const encoder = new TextEncoder()
const decoder = new TextDecoder()
const empty = new Uint8Array()
const equal = (a, b) => a.length === b.length && a.every((x, i) => x === b[i])
const compiled = new Map()
// Written out, because bundlers look for exactly this form.
const files = {
  main: new URL('./libp2p.wasm', import.meta.url),
  ed25519: new URL('./libp2p-ed25519.wasm', import.meta.url),
  keys: new URL('./libp2p-keys.wasm', import.meta.url),
  mlkem: new URL('./libp2p-mlkem.wasm', import.meta.url),
  tools: new URL('./libp2p-tools.wasm', import.meta.url),
  transports: new URL('./libp2p-transports.wasm', import.meta.url),
  gossipsub: new URL('./libp2p-gossipsub.wasm', import.meta.url),
  'kad-dht': new URL('./libp2p-kad-dht.wasm', import.meta.url),
  autonat: new URL('./libp2p-autonat.wasm', import.meta.url)
}

// A WebSocket can't hold its sender back. Yamux lets it send 16 MiB for a stream, which wait here while the swarm has a backlog of its own.
const unread = 20 * 1048576

export function random (size) {
  if (!globalThis.crypto?.getRandomValues) throw new Error('crypto.getRandomValues required')
  return crypto.getRandomValues(new Uint8Array(size))
}

// Where a peer can ask for a part, a failure stands for five seconds, so that peers can't have the page ask for the file all the time.
const failed = new Map()
const rest = part => failed.set(part, performance.now() + 5000)
const rests = part => performance.now() < failed.get(part)

/** The main module, or one of its parts, which a node loads when it has the service in question. What the page itself wants is tried at
 * once, but what a peer brings about, `forPeer`, only some time after a failure. */
export function moduleForPage (part = 'main', forPeer) {
  if (compiled.has(part)) return compiled.get(part)
  if (forPeer && rests(part)) return Promise.reject(Error(`Cannot load ${files[part]} just now`))
  const loading = load(part).catch(cause => { throw Error('Cannot load ' + files[part], { cause }) })
  compiled.set(part, loading)
  loading.catch(() => {
    compiled.delete(part)
    rest(part)
  })
  return loading
}
async function load (part) {
  // The page can't start without the main module, however long that takes.
  const signal = part === 'main' ? undefined : AbortSignal.timeout(60000)
  const bytes = await fetchAll(files[part], signal).catch(err => { throw signal?.aborted ? signal.reason : err })
  const module = await WebAssembly.compile(bytes)
  // Each part exports its name. Another one of the same build would link as well, and leave the calls into this one without a target.
  if (part !== 'main' && !WebAssembly.Module.exports(module).some(e => e.name === part)) throw Error('The file holds something else')
  return module
}
async function fetchAll (url, signal) {
  const res = await globalThis.fetch(url, { signal })
  if (!res.ok) throw Error('HTTP status ' + res.status)
  return res.arrayBuffer()
}
/** Adds a part to an instance of the main module. */
export function link (part, core) {
  try { new WebAssembly.Instance(part, { core }) } catch (cause) { throw Error('A part of libp2p.wasm is from another build', { cause }) }
}

export function socketURL (addr) {
  const m = /^\/(ip4|ip6|dns|dns4|dns6)\/([^/]+)\/tcp\/(\d+)\/(ws|wss|tls\/ws)$/.exec(addr)
  if (!m || !Number(m[3]) || Number(m[3]) > 65535) return
  const host = m[1] === 'ip6' ? '[' + m[2] + ']' : m[2]
  if (m[1] !== 'ip6' && !/^[a-z0-9.-]+$/i.test(host)) return
  if (m[1].startsWith('dns')) {
    // Avoid browser URL normalization of numeric names such as 127.1.
    let canonical
    try { canonical = new URL('https://' + host).hostname } catch { return }
    if (/^[0-9.]+$/.test(canonical) || /(^|\.)localhost\.?$/i.test(canonical)) return
  }
  return (m[4] === 'ws' ? 'ws://' : 'wss://') + host + ':' + m[3]
}

// A connection that the page has made itself, in the shape of a WebSocket
class Bytes {
  #conn
  constructor (conn) {
    this.#conn = conn
    conn.addEventListener('message', this.#receive)
    conn.addEventListener('drain', this.#drain)
    for (const type of ['close', 'remoteCloseWrite']) conn.addEventListener(type, this.#end)
  }
  get readyState () { return this.#conn.status === 'open' && this.#conn.remoteWriteStatus !== 'closed' ? 1 : 3 }
  get bufferedAmount () { return this.#conn.writableNeedsDrain ? Infinity : 0 }
  #receive = ({ data }) => { this.onmessage?.({ data: Uint8Array.from(data.subarray()).buffer }) }
  #drain = () => this.onopen?.()
  #end = () => this.onclose?.()
  send (data) { this.#conn.send(data.slice()) }
  close () {
    this.#conn.removeEventListener('message', this.#receive)
    this.#conn.close().catch(err => this.#conn.abort(err))
  }
}

// One isolated wasm instance and descriptor table per node. Never call an
// application listener from an import, even when WebSocket throws synchronously.
export function reactor ([mod, ...parts], seed, wake, allow, invoke, flags, { dials, dialTimeout, pending, inboundUpgradeTimeout, gate, upgrade, ended = () => {}, prove }) {
  // The connection manager keeps to the page's limit. This one only bounds the memory.
  const settings = [1000, dials, dialTimeout, 10000, 1, 1, pending, inboundUpgradeTimeout]
  const decisions = new Map()
  const questions = new Map()
  let rare
  const sockets = new Map()
  const view = (p, n) => new Uint8Array(e.memory.buffer, p >>> 0, n)
  const transports = sessions(view, wake, allow, invoke)
  function close (fd) {
    if (fd >= 1024) return transports.release(fd)
    const s = sockets.get(fd)
    if (!s) return
    clearTimeout(s.drain)
    s.unread.end()
    sockets.delete(fd)
    s.ws.onopen = s.ws.onmessage = s.ws.onclose = s.ws.onerror = null
    s.ws.close()
    while (top && !sockets.has(top)) top--
  }
  let top = 0
  function open (addr) {
    const url = socketURL(addr)
    const transport = url && allow('webSockets')
    return transport ? watch(() => new WebSocket(url), transport.options) : -1
  }
  function watch (make, { maxBufferedAmount: most = 262144, bufferedAmountPollInterval: pause = 4 } = {}) {
    let fd = 1
    while (sockets.has(fd)) fd++
    if (fd > 1000) return -1
    const ws = make()
    const s = { ws, queue: [], broken: false, most, pause }
    s.unread = new Unread(() => {
      s.unread.end()
      s.queue = []
      s.broken = true
      ws.onmessage = null
      ws.close()
      wake()
    })
    sockets.set(fd, s)
    top = Math.max(top, fd)
    ws.binaryType = 'arraybuffer'
    ws.onopen = wake
    ws.onclose = evt => { s.broken ||= evt?.wasClean === false; wake() }
    ws.onerror = () => { s.broken = true; wake() }
    ws.onmessage = ({ data }) => {
      if (!(data instanceof ArrayBuffer) || data.byteLength + s.unread.size > unread || s.queue.length >= 16384) {
        ws.close()
      } else if (data.byteLength) {
        s.queue.push(new Uint8Array(data))
        s.unread.add(data.byteLength)
      }
      wake()
    }
    return fd
  }
  let input, command, key, status, results, active = true
  // What the gater says: 0 until it has answered, and no if it takes too long. The same question comes again until then, so one that hasn't
  // come for a while is that of a dial or a stream that is over. Each connection has a group of its own, so that it can only use up its
  // own share, and one more is for our dials.
  function decide (group, most, key, timeout, run) {
    const now = performance.now()
    const all = decisions.get(group) ?? new Map()
    const previous = all.get(key)
    if (previous) {
      previous.asked = now
      if (previous.result || now >= previous.until) all.delete(key)
      return now >= previous.until ? -1 : previous.result
    }
    if (all.size >= most) for (const [k, { asked }] of all) if (now - asked > 5000) all.delete(k)
    if (all.size >= most) return -1
    decisions.set(group, all)
    const entry = { result: 0, asked: now, until: now + timeout }
    all.set(key, entry)
    Promise.resolve().then(() => active && run()).then(
      ok => { entry.result = ok ? 1 : -1 }, () => { entry.result = -1 }
    ).finally(() => { if (active) wake() })
    return 0
  }
  // Asks the browser what a connection wants signed or checked: 0 until it has answered. The same question comes again until then. A peer
  // can put one signature under two texts, so all of it counts. What a peer has asked and then left stays a while, so each only has its own share.
  function ask (id, kind, ...parts) {
    const now = performance.now()
    const all = questions.get(id) ?? []
    const known = all.find(q => q.kind === kind && q.parts.every((p, i) => equal(p, parts[i])))
    if (known) {
      known.asked = now
      if (known.result !== 0) all.splice(all.indexOf(known), 1)
      return known.result
    }
    const open = all.filter(q => now - q.asked < 5000)
    const size = [...open, { parts }].reduce((n, q) => q.parts.reduce((n, p) => n + p.length, n), 0)
    if (!prove || open.length >= 32 || size > 65536) return -1
    const question = { kind, parts: parts.map(p => p.slice()), asked: now, result: 0 }
    questions.set(id, [...open, question])
    prove[kind](...question.parts).catch(() => -1).then(result => {
      question.result = result
      if (active) wake()
    })
    return 0
  }
  const { exports: e } = new WebAssembly.Instance(mod, { env: {
    ...transports.imports,
    web_setting: key => key === 8 ? top : settings[key],
    web_gate (id, p, n, q, size) {
      const addr = decoder.decode(view(p, n))
      const peer = decoder.decode(view(q, size))
      // What the page dials itself has been approved. Never invoke a user
      // callback on the wasm stack.
      if (gate.known(addr, peer)) return 1
      return decide('dials', 256 + dials, id + '/' + addr + '/' + peer, dialTimeout, () => gate.ask(addr, peer))
    },
    web_upgrade (id, stage, p, n, q, size) {
      const addr = decoder.decode(view(p, n))
      const peer = decoder.decode(view(q, size))
      return decide(id, 32, stage, stage % 2 ? inboundUpgradeTimeout : dialTimeout, () => upgrade(id, stage, addr, peer))
    },
    web_relayed (id, stream, p, n, q, size) {
      const relay = decoder.decode(view(p, n))
      const peer = decoder.decode(view(q, size))
      return decide(id, 32, 'stream ' + stream, inboundUpgradeTimeout, () => gate.relayed(relay, peer))
    },
    web_sign (id, t, tn, out, max) {
      const made = ask(id, 'sign', view(t, tn))
      if (typeof made === 'number') return made
      if (made.length !== max) return -1
      view(out, max).set(made)
      return 1
    },
    web_check: (id, k, kn, t, tn, s, sn) => ask(id, 'check', view(k, kn), view(t, tn), view(s, sn)),
    web_unask (id) {
      questions.delete(id)
      decisions.delete(id)
      ended(id)
    },
    web_proven (fd, p, n) { sockets.get(fd)?.unread.prove(view(p, n)) },
    // For a peer with an RSA or ECDSA key: 0 until the code for them is there.
    web_keys () {
      if (rare < 0 && !rests('keys')) rare = undefined
      if (rare === undefined) {
        rare = 0
        moduleForPage('keys', true).then(part => { if (active) link(part, e); rare = 1 }).catch(() => {
          rare = -1
          // It may have come, but from another build.
          if (!rests('keys')) rest('keys')
        }).then(() => { if (active) wake() })
      }
      return rare
    },
    web_now: () => BigInt(Math.floor(performance.now() * 1e6)),
    web_wall: () => BigInt(Date.now()) * 1000000n,
    web_random (p, n) {
      try { crypto.getRandomValues(view(p, n)); return 1 } catch { return 0 }
    },
    web_open (p, n) {
      try { return open(decoder.decode(view(p, n))) } catch { return -1 }
    },
    web_ready (fd) {
      const s = sockets.get(fd)
      if (!s || s.ws.readyState >= 2) return 7
      return (s.unread.size ? 1 : 0) | (s.ws.readyState === 1 && !s.drain && s.ws.bufferedAmount < s.most ? 2 : 0)
    },
    web_send (fd, p, n) {
      const s = sockets.get(fd)
      const ws = s?.ws
      if (ws?.readyState !== 1) return -2
      if (s.drain || ws.bufferedAmount >= s.most) {
        // WebSocket lacks a drain event. Only poll under back pressure.
        if (!s.drain) s.drain = setTimeout(function check () {
          if (ws.readyState === 1 && ws.bufferedAmount >= s.most) s.drain = setTimeout(check, s.pause)
          else { s.drain = undefined; wake() }
        }, s.pause)
        return -1
      }
      // Browsers snapshot send() input. Node 24's WebSocket needed an
      // owned buffer in the 10 MiB transport test.
      n = Math.min(n, 65536)
      const data = view(p, n)
      try { ws.send(globalThis.process?.versions?.node ? data.slice() : data); wake(); return n } catch { return -2 }
    },
    web_recv (fd, p, n) {
      const s = sockets.get(fd)
      if (!s?.unread.size) return s?.ws.readyState === 1 ? -1 : 0
      const chunk = s.queue[0]
      const size = Math.min(n, chunk.length)
      view(p, size).set(chunk.subarray(0, size))
      if (size === chunk.length) s.queue.shift()
      else s.queue[0] = chunk.subarray(size)
      s.unread.add(-size)
      wake()
      return size
    },
    web_close: close,
    web_wait (code) {
      if (e.asyncify_get_state() === 2) {
        e.asyncify_stop_rewind()
        return command
      }
      status = code
      e.asyncify_start_unwind(stack)
      return 0
    },
    web_id: () => key,
    web_input (p, n) {
      if (input.length <= n) view(p, n).set(input)
      return input.length
    },
    web_result (p, n) { results.push(view(p, n).slice()) }
  } })
  e.__wasm_call_ctors?.()
  for (const part of parts) link(part, e)
  const stack = e.blood_alloc(65536, 16) >>> 0
  if (!stack) throw Error('Cannot allocate continuation')
  new Uint32Array(e.memory.buffer, stack, 2).set([stack + 8, stack + 65536])
  function call (op, id = 0, data = empty) {
    if (!active) throw Error('Stopped')
    input = typeof data === 'string' ? encoder.encode(data) : data
    command = op
    key = id
    results = []
    status = -1
    try {
      // Once the page ceiling is reached a failed allocator may trap before
      // returning an error. Retire this instance before resuming its stack.
      if (e.memory.buffer.byteLength >= 256 * 1024 * 1024) throw new RangeError('Wasm memory limit reached (256 MiB)')
      if (op !== -1) e.asyncify_start_rewind(stack)
      e.web_run()
    } catch (cause) {
      active = false
      throw Object.assign(new Error(cause.message, { cause }), {
        name: cause instanceof RangeError ? 'WasmMemoryError' : 'WasmRuntimeError'
      })
    } finally { input = empty }
    if (e.asyncify_get_state() === 1) e.asyncify_stop_unwind()
    else active = false
    const result = results.pop()
    return { status, result, parts: results, text: result && op !== 8 && decoder.decode(result) }
  }
  const { text: peer, status: started } = call(-1, flags, seed)
  if (started || !peer) throw Error('Failed to start Blood node')
  return { call, peer, link: part => link(part, e), stream: transports.stream, release: close, socket: fd => sockets.get(fd), adopt: conn => watch(() => new Bytes(conn)), stop () {
    try { if (active) call(255) } finally {
      active = false
      decisions.clear()
      questions.clear()
      transports.stop()
      for (const fd of sockets.keys()) close(fd)
    }
  } }
}
