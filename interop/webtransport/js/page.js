// The browser's side of the WebTransport trials: js-libp2p dials, with the protocols of main.blood.
import { createLibp2p } from 'libp2p'
import { webTransport } from '@libp2p/webtransport'
import { noise } from '@libp2p/noise'
import { ping } from '@libp2p/ping'
import { multiaddr } from '@multiformats/multiaddr'

const tell = (text) => fetch('/say', { method: 'POST', body: text })
const pattern = (at) => (at * 7 + Math.floor(at / 251)) & 255

async function echo (node, addr, size) {
  const stream = await node.dialProtocol(addr, '/wt/echo/1.0.0')
  let got = 0
  let wrong = 0
  const all = new Promise((resolve) => {
    const see = (e) => {
      for (const b of e.data.subarray()) { if (b !== pattern(got++)) wrong++ }
      if (got >= size) resolve()
    }
    stream.addEventListener('message', see)
    stream.addEventListener('close', () => resolve())
  })
  for (let at = 0; at < size;) {
    const chunk = new Uint8Array(Math.min(16384, size - at)).map((_, i) => pattern(at + i))
    at += chunk.length
    if (!stream.send(chunk)) await stream.onDrain()
  }
  await stream.close()
  await all
  return `echo sent ${size} got ${got} wrong ${wrong}`
}

async function reset (node, addr) {
  const stream = await node.dialProtocol(addr, '/wt/reset/1.0.0')
  const over = new Promise((resolve) => stream.addEventListener('close', (e) => resolve(e.error?.name ?? 'no error')))
  stream.send(new Uint8Array([1]))
  return `reset ${await over}`
}

try {
  const { addr, pings, size } = await (await fetch('/task')).json()
  const node = await createLibp2p({
    transports: [webTransport()], connectionEncrypters: [noise()], services: { ping: ping() },
    connectionGater: { denyDialMultiaddr: () => false }
  })
  const to = multiaddr(addr)
  const conn = await node.dial(to)
  await tell(`connected ${conn.remotePeer} ${conn.remoteAddr} from ${navigator.userAgent.split(' ').pop()}`)
  const times = []
  for (let i = 0; i < pings; i++) times.push(await node.services.ping.ping(to))
  await tell(`ping count ${times.length}`)
  // Like the go program: without a size, the peer needs none of our own protocols.
  if (size > 0) {
    await tell(await echo(node, to, size))
    await tell(await reset(node, to))
  }
  await node.stop()
  await tell('done')
} catch (e) {
  await tell(`error ${e.name}: ${e.message} ${e.cause ?? ''}`)
  await tell('failed')
}
