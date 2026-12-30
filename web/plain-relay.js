// The page's side of circuit relay v2 over streams of the page: a place at a relay, and connections to and from others through it. The
// swarm does it on its own connections. This is for the rest, and for a transport that was given parts of the page's making.
import { error, multiaddr, peerIdFromMultihash, peerIdFromString } from './values.js'
import { message, fields } from './store.js'
import { messages, write, during } from './frames.js'
import { RELAY_V2_HOP_CODEC } from './interface.js'
import { Carrier } from './stream.js'
import { peerOf } from './net.js'
import { progress, race } from './util.js'

const LONGEST = 65536
const OK = 100
const names = { 100: 'OK', 200: 'RESERVATION_REFUSED', 201: 'RESOURCE_LIMIT_EXCEEDED', 202: 'PERMISSION_DENIED', 203: 'CONNECTION_FAILED', 204: 'NO_RESERVATION', 400: 'MALFORMED_MESSAGE', 401: 'UNEXPECTED_MESSAGE' }
// What a hop or stop message says: its kind, the peer, the limits and the status
function parse (raw, hop) {
  const said = { limit: {} }
  for (const [num, value] of fields(raw)) {
    if (num === 1) said.type = Number(value)
    else if (num === 2) said.peer = peer(value)
    else if (num === 3 && hop) said.reservation = reservation(value)
    else if (num === (hop ? 4 : 3)) for (const [n, v] of fields(value)) said.limit[n === 1 ? 'duration' : 'data'] = v
    else if (num === (hop ? 5 : 4)) said.status = Number(value)
  }
  return said
}
function peer (raw) {
  const said = { addrs: [] }
  for (const [num, value] of fields(raw)) num === 1 ? said.id = value : said.addrs.push(value)
  return said
}
function reservation (raw) {
  const said = { addrs: [] }
  for (const [num, value] of fields(raw)) {
    if (num === 1) said.expire = Number(value) * 1000
    else if (num === 2) said.addrs.push(value)
  }
  return said
}
const refused = status => names[status] ?? 'undefined'

/** Gets a place, keeps it as long as the connection lasts, and calls `moved` with the addresses then, and with none in the end. */
export async function reserve (connection, moved, { signal }) {
  const ask = async signal => {
    const stream = await connection.newStream(RELAY_V2_HOP_CODEC, { signal })
    const said = await during(stream, async () => {
      const input = messages(stream, LONGEST)
      await write(stream, message([[1, 0]]), signal)
      return parse(await input.read(signal), true)
    })
    if (stream.status !== 'closed') await stream.close({ signal })
    if (said.status !== OK || !said.reservation) throw Error('reservation failed with status ' + refused(said.status))
    const relay = '/p2p/' + connection.remotePeer
    const all = [connection.remoteAddr, ...said.reservation.addrs.map(a => multiaddr(a))].map(ma => String(peerOf(ma) ? ma : ma.encapsulate(relay)))
    return { expire: said.reservation.expire, addrs: [...new Set(all)].map(a => multiaddr(a + '/p2p-circuit')) }
  }
  let timer
  const place = ({ addrs, expire }) => [addrs, expire]
  // Five minutes before it runs out, but not all the time
  const again = expire => {
    timer = setTimeout(async () => {
      try {
        const next = await ask(AbortSignal.timeout(5000))
        moved(...place(next))
        again(next.expire)
      } catch { moved([]) }
    }, Math.min(2147483647, Math.max(30000, expire - Date.now() - 300000)))
  }
  const first = await ask(signal)
  again(first.expire)
  connection.addEventListener('close', () => {
    clearTimeout(timer)
    moved([])
  }, { once: true })
  return { place: place(first), release: () => clearTimeout(timer) }
}

// A connection in a stream, with what is left of its limits
function carried (stream, remoteAddr, localAddr, input, limit) {
  let left = limit.data ? BigInt(limit.data) : undefined
  const until = Number(limit.duration ?? 0) && Date.now() + Number(limit.duration) * 1000
  const count = n => { if (left !== undefined) left = left > n ? left - BigInt(n) : 0n }
  // The swarm may be what writes here, and it can't be called back before it is done.
  const later = fn => Promise.resolve().then(fn).catch(err => stream.abort(err))
  const conn = new Carrier('', stream.protocol, stream.direction, {
    write (data) {
      const copy = data.slice()
      count(copy.length)
      later(() => { if (stream.status === 'open' && !stream.send(copy)) conn.writableNeedsDrain = true })
      return copy.length
    },
    fin: () => later(() => stream.close()),
    done (reset) { if (reset) later(() => stream.abort(error('StreamAbortedError'))) }
  })
  Object.assign(conn, { remoteAddr, localAddr, log: stream.log.newScope('circuit-relay:connection') })
  stream.addEventListener('message', ({ data }) => {
    count(data.byteLength)
    conn.onData(data instanceof Uint8Array ? data : data.subarray())
  })
  stream.addEventListener('drain', () => conn.flushWrite())
  stream.addEventListener('remoteCloseWrite', () => {
    conn.remoteEnd()
    conn.close().catch(() => {})
  })
  stream.addEventListener('close', evt => conn.finish(evt.error))
  input.done()
  if (left === undefined && !until) return [conn]
  const limits = {}
  if (left !== undefined) Object.defineProperty(limits, 'bytes', { get: () => left })
  if (until) Object.defineProperty(limits, 'seconds', { get: () => Math.round((until - Date.now()) / 1000) })
  return [conn, limits]
}

export async function dial (node, ma, options) {
  const addrs = String(ma).split('/p2p-circuit')
  const [relayAddr, target] = [multiaddr(addrs[0]), multiaddr(addrs.at(-1))]
  if (!peerOf(relayAddr) || !peerOf(target)) throw error('DialError', `Circuit relay dial to ${ma} failed as address did not have both relay and destination PeerIDs`)
  const relay = peerIdFromString(String(peerOf(relayAddr)))
  const { connectionManager, peerStore, upgrader } = node
  let [connection] = connectionManager.getConnections(relay)
  progress(options, 'circuit-relay:' + (connection ? 'reuse' : 'open') + '-connection')
  if (!connection) {
    await peerStore.merge(relay, { multiaddrs: [relayAddr] })
    connection = await connectionManager.openConnection(relay, options)
  }
  progress(options, 'circuit-relay:open-hop-stream')
  const stream = await connection.newStream(RELAY_V2_HOP_CODEC, options)
  return during(stream, async () => {
    const input = messages(stream, LONGEST)
    progress(options, 'circuit-relay:write-connect-message')
    await write(stream, message([[1, 1], [2, message([[1, peerIdFromString(String(peerOf(target))).toMultihash().bytes], [2, target.bytes]])]]), options.signal)
    progress(options, 'circuit-relay:read-connect-response')
    const { status, limit } = parse(await input.read(options.signal), true)
    if (status !== OK) throw error('InvalidMessageError', 'failed to connect via relay with status ' + refused(status))
    const [conn, limits] = carried(stream, ma, relayAddr.encapsulate('/p2p-circuit/p2p/' + node.peerId), input, limit)
    return upgrader.upgradeOutbound(conn, { ...options, limits })
  })
}

/** Takes a connection that a relay brings. `holds` says whether we have a place there. */
export async function stop (node, holds, log, stream, connection) {
  const { transportManager, connectionGater, upgrader, addressManager } = node
  const signal = upgrader.createInboundAbortSignal(AbortSignal.timeout(30000))
  try {
    if (!holds(connection.remotePeer)) {
      await transportManager.listen([connection.remoteAddr.encapsulate('/p2p-circuit')])
        .catch(err => log.error('failed to listen on a relay peer we were dialed via but did not have a reservation on - %e', err))
    }
    const input = messages(stream, LONGEST)
    const { type, peer, limit } = parse(await input.read(signal), false)
    log('new circuit relay v2 stop stream from %p with type %s', connection.remotePeer, type)
    const answer = status => write(stream, message([[1, 1], [4, status]]), signal)
    const refuse = async status => {
      await answer(status)
      await stream.close({ signal })
    }
    if (type !== 0) return await refuse(type === undefined ? 400 : 401)
    let caller
    try {
      caller = peerIdFromMultihash({ bytes: peer.id })
      peer.addrs.forEach(a => multiaddr(a))
    } catch { return await refuse(400) }
    // A gater that throws refuses too, and one that never answers has the time of an upgrade.
    const denied = async () => connectionGater.denyInboundRelayedConnection?.(connection.remotePeer, caller)
    if (await race(denied(), signal) === true) return await refuse(202)
    await answer(OK)
    const [conn, limits] = carried(stream, connection.remoteAddr.encapsulate('/p2p-circuit/p2p/' + caller), addressManager.getAddresses()[0], input, limit)
    await upgrader.upgradeInbound(conn, { limits, signal })
  } catch (err) {
    stream.abort(err)
    throw err
  } finally { signal.clear() }
}
