// Direct connections in place of relayed ones, as js-libp2p does it: in the page, over the node's streams and dials.
import { service, positive } from './options.js'
import { error, multiaddr } from './values.js'
import { message, fields } from './store.js'
import { messages, write, during } from './frames.js'
import { matches, peerOf, isPrivate, isNetworkAddress } from './net.js'

export const multicodec = '/libp2p/dcutr'
const CONNECT = 100
const SYNC = 300
const LONGEST = 4096
const priority = 100

function parse (raw) {
  const said = { addrs: [] }
  for (const [num, value] of fields(raw)) {
    if (num === 1) said.type = Number(value)
    else if (num === 2) said.addrs.push(value)
  }
  return said
}
const wrong = what => error('InvalidMessageError', `DCUtR ${what}`)

export const dcutr = /* #__PURE__ */ service('dcutr', ['timeout', 'retries', 'maxInboundStreams', 'maxOutboundStreams'], options => {
  const { timeout = 5000, retries = 3, maxInboundStreams = 1, maxOutboundStreams = 1 } = options
  positive('dcutr.timeout', timeout, 2147483647)
  for (const [key, n] of Object.entries({ retries, maxInboundStreams, maxOutboundStreams })) if (n !== 0) positive('dcutr.' + key, n)
  return node => {
    const { registrar, connectionManager, addressManager, transportManager, peerStore } = node
    const log = node.logger.forComponent('libp2p:dcutr')
    let topology
    const isDirect = ma => !String(ma).includes('/p2p-circuit') && !!transportManager.dialTransportForMultiaddr(ma) && isNetworkAddress(ma) && !isPrivate(ma)
    function dialable (addrs) {
      const found = []
      for (const raw of addrs) try {
        const ma = multiaddr(raw)
        if (isDirect(ma)) found.push(ma)
      } catch {}
      return found
    }
    const own = () => message([[1, CONNECT], ...addressManager.getAddresses().map(ma => [2, ma.bytes])])

    // The one who was called looks first whether the caller has a public address, and then has both dial at the same time.
    async function dialCaller (relayed) {
      const peer = relayed.remotePeer
      const { addresses } = await peerStore.get(peer)
      const addrs = addresses.map(({ multiaddr: ma }) => peerOf(ma) ? ma : ma.encapsulate('/p2p/' + peer)).filter(isDirect)
      if (!addrs.length) {
        log('peer %p has no public addresses, not attempting unilateral connection upgrade', peer)
        return false
      }
      const signal = AbortSignal.timeout(timeout)
      try {
        log('attempting unilateral connection upgrade to %a', addrs)
        const direct = await connectionManager.openConnection(addrs, { signal, force: true })
        if (matches.circuit(direct.remoteAddr)) throw Error('Could not open a new, non-limited, connection')
        log('unilateral connection upgrade to %p succeeded via %a, closing relayed connection', peer, direct.remoteAddr)
        await relayed.close({ signal })
        return true
      } catch (err) {
        log.error('unilateral connection upgrade to %p on addresses %a failed - %e', peer, addrs, err)
        return false
      }
    }
    async function lead (relayed) {
      if (await dialCaller(relayed)) return
      const peer = relayed.remotePeer
      for (let i = 1; i <= retries; i++) {
        const signal = AbortSignal.timeout(timeout)
        let stream
        try {
          stream = await relayed.newStream([multicodec], { signal, runOnLimitedConnection: true })
          const input = messages(stream, LONGEST)
          log('B sending connect to %p', peer)
          const start = Date.now()
          await write(stream, own(), signal)
          log('B receiving connect from %p', peer)
          const { type, addrs } = parse(await input.read(signal))
          if (type !== CONNECT) throw wrong('message type was incorrect')
          const theirs = dialable(addrs)
          if (!theirs.length) throw wrong('connect message had no multiaddrs')
          const rtt = Date.now() - start
          log('A sending sync, rtt %dms', rtt)
          await write(stream, message([[1, SYNC]]), signal)
          log('A waiting for half RTT')
          await new Promise(resolve => setTimeout(resolve, rtt / 2))
          log('B dialing', theirs)
          const direct = await connectionManager.openConnection(theirs, { signal, priority, force: true, initiator: false })
          log('DCUtR to %p succeeded to address %a, closing relayed connection', peer, direct.remoteAddr)
          await relayed.close({ signal })
          break
        } catch (err) {
          log.error('error while attempting DCUtR on attempt %d of %d - %e', i, retries, err)
          stream?.abort(err)
        } finally { await stream?.close({ signal }) }
      }
    }
    const follow = (stream, relayed) => during(stream, async () => {
      const signal = AbortSignal.timeout(timeout)
      const input = messages(stream, LONGEST)
      log('A receiving connect')
      const { type, addrs } = parse(await input.read(signal))
      if (type !== CONNECT) throw wrong('message type was incorrect')
      if (!addrs.length) throw wrong('connect message had no multiaddrs')
      const theirs = dialable(addrs)
      if (!theirs.length) throw wrong('connect message had no dialable multiaddrs')
      log('A sending connect')
      await write(stream, own(), signal)
      log('A receiving sync')
      if (parse(await input.read(signal)).type !== SYNC) throw wrong('message type was incorrect')
      log('A dialing', theirs)
      const direct = await connectionManager.openConnection(theirs, { signal, priority, force: true })
      log('DCUtR to %p succeeded via %a, closing relayed connection', relayed.remotePeer, direct.remoteAddr)
      await relayed.close({ signal })
      await stream.close({ signal })
    })
    return {
      [Symbol.toStringTag]: '@libp2p/dcutr',
      [Symbol.for('@libp2p/service-dependencies')]: ['@libp2p/identify'],
      isStarted: () => topology !== undefined,
      async start () {
        if (topology) return
        topology = await registrar.register(multicodec, {
          notifyOnLimitedConnection: true,
          onConnect (peer, connection) {
            if (matches.circuit(connection.remoteAddr) && connection.direction === 'inbound') {
              lead(connection).catch(err => log.error('error during outgoing DCUtR attempt - %e', err))
            }
          }
        })
        await registrar.handle(multicodec, follow, { maxInboundStreams, maxOutboundStreams, runOnLimitedConnection: true })
      },
      async stop () {
        await registrar.unhandle(multicodec)
        registrar.unregister(topology)
        topology = undefined
      }
    }
  }
})
