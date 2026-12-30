// What applications rely on around a relay: listening on '/p2p-circuit' without naming one, addresses from 'self:peer:update',
// topologies on limited connections, and services that name what they depend on.
import { withPages } from './pages.mjs'
import { circuitRelayServer } from '@libp2p/circuit-relay-v2'
import { createLibp2p, noise, yamux, webSockets, identify, ping } from './reference.js'
import { faultOf, watchFaults } from './trace.mjs'
import assert from 'node:assert/strict'

const startRelay = () => createLibp2p({
  addresses: { listen: ['/ip4/127.0.0.1/tcp/0/ws'] },
  transports: [webSockets()], connectionEncrypters: [noise()], streamMuxers: [yamux()],
  services: { identify: identify(), ping: ping(), relay: circuitRelayServer() }
})
const addressOf = relay => String(relay.getMultiaddrs()[0])

async function scenario ([module, first, second]) {
  const api = await import(module)
  const signal = AbortSignal.timeout(25000)
  const until = async (what, check) => {
    while (!check()) {
      if (signal.aborted) throw Error('Waiting for ' + what)
      await new Promise(resolve => setTimeout(resolve, 20))
    }
  }
  const idOf = address => address.split('/').at(-1)
  const make = (listen, services) => api.createLibp2p({
    addresses: { listen }, connectionGater: { denyDialMultiaddr: () => false },
    transports: [api.webSockets(), api.webRTC({ rtcConfiguration: { iceServers: [] } }), api.circuitRelayTransport()],
    connectionEncrypters: [api.noise()], streamMuxers: [api.yamux()], services: { identify: api.identify(), ...services }
  })
  const dependent = (...names) => () => ({ [Symbol.for('@libp2p/service-dependencies')]: names, ready: true })
  const result = {}

  result.unmet = await make([], { extra: dependent('@example/absent') }).then(() => null, err => err.name)
  let registrar
  const a = await make(['/p2p-circuit', '/webrtc'], { extra: dependent('@libp2p/identify') })
  const b = await make([], { inspect: components => { registrar = components.registrar; return {} } })
  result.met = a.services.extra.ready
  try {
    let own = []
    a.addEventListener('self:peer:update', ({ detail }) => { own = detail.peer.addresses.map(x => String(x.multiaddr)) })
    result.before = a.getMultiaddrs().length
    await a.dial(api.multiaddr(first), { signal })
    await until('an address', () => own.some(x => x.includes(idOf(first) + '/p2p-circuit')))
    result.withOwnId = own.some(x => x.endsWith('/p2p/' + a.peerId))

    const calls = { all: [], direct: [] }
    const protocol = '/example/topology/1.0.0'
    await a.handle(protocol, () => {}, { runOnLimitedConnection: true })
    for (const [name, notifyOnLimitedConnection] of [['all', true], ['direct', false]]) {
      await registrar.register(protocol, {
        notifyOnLimitedConnection,
        onConnect: (id, conn) => calls[name].push(['connect', id.equals(a.peerId), conn.limits != null]),
        onDisconnect: id => calls[name].push(['disconnect', id.equals(a.peerId)])
      })
    }
    const find = kind => a.getMultiaddrs().find(x => String(x).includes('/p2p-circuit/webrtc') === kind)
    const relayed = await b.dial(find(false), { signal })
    await until('the relayed connection', () => calls.all.length === 1)
    result.relayed = structuredClone(calls)
    const direct = await b.dial(find(true), { signal })
    await until('the direct connection', () => calls.direct.length === 1)
    result.limits = [relayed.limits != null, direct.limits != null]
    const name = text => text.replaceAll(String(b.peerId), 'caller').replaceAll(idOf(first), 'relay').replace(/\/tcp\/\d+/, '/tcp/port')
    const answered = a.getConnections(b.peerId)
    result.answered = answered.map(c => [name(String(c.remoteAddr)), c.direct, c.limits != null]).sort()
    // Applications call back with the address of a connection.
    await b.handle('/example/back/1.0.0', () => {})
    const back = answered.find(c => c.limits == null).remoteAddr
    result.back = await a.dialProtocol(back, '/example/back/1.0.0', { signal }).then(stream => stream.protocol, err => err.message)
    await relayed.close()
    await until('one connection', () => b.getConnections(a.peerId).length === 1)
    result.oneLeft = calls.direct.map(call => call[0])
    await direct.close()
    await until('the end', () => calls.all.at(-1)[0] === 'disconnect' && calls.direct.at(-1)[0] === 'disconnect')
    result.ended = [calls.all, calls.direct].map(list => list.filter(call => call[0] === 'disconnect').length)

    await stopFirst()
    await until('no address', () => !own.some(x => x.includes(idOf(first) + '/p2p-circuit')))
    await a.dial(api.multiaddr(second), { signal })
    await until('the next address', () => own.some(x => x.includes(idOf(second) + '/p2p-circuit')))
    result.moved = a.getMultiaddrs().some(x => String(x).includes(idOf(second) + '/p2p-circuit/webrtc'))
  } finally { await Promise.all([a.stop(), b.stop()]) }
  return result
}

await withPages(async (browser, open) => {
  const samples = []
  const sample = async (module, more = 5) => {
    const relays = [await startRelay(), await startRelay()]
    const page = await open(browser, watchFaults)
    try {
      await page.exposeFunction('stopFirst', () => relays[0].stop())
      samples.push(await page.evaluate(scenario, [module, ...relays.map(addressOf)]))
      console.log(browser, module, JSON.stringify(samples.at(-1)))
    } catch (err) {
      // js-libp2p gives up closing a call after a second, and `faultOf` counts a channel after two.
      await new Promise(resolve => setTimeout(resolve, 1500))
      const known = more && browser === 'webkit' && module === '/reference.js' && await faultOf(page)
      if (!known) throw err
      console.log('KNOWN', browser, module, err.message, '|', known)
      await sample(module, more - 1)
    } finally { await Promise.all([page.close(), ...relays.map(relay => relay.stop())]) }
  }
  for (const module of ['/reference.js', '/index.js']) await sample(module)
  assert.deepEqual(samples[1], samples[0])
  assert.equal(samples[1].unmet, 'UnmetServiceDependenciesError')
  assert.ok(samples[1].moved)
})
