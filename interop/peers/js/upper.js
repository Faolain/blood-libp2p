// The protocol of pkg/examples/upper.blood on js-libp2p, for interop/examples: `upper.js serve`, or `upper.js ask ADDRESS TEXT`.
import { identify } from '@libp2p/identify'
import { noise } from '@libp2p/noise'
import { tcp } from '@libp2p/tcp'
import { yamux } from '@libp2p/yamux'
import { multiaddr } from '@multiformats/multiaddr'
import { createLibp2p } from 'libp2p'

const PROTOCOL = '/guide/upper/1.0.0'
const [what, address, words] = process.argv.slice(2)
const node = await createLibp2p({
  addresses: { listen: what === 'serve' ? ['/ip4/127.0.0.1/tcp/0'] : [] },
  transports: [tcp()],
  connectionEncrypters: [noise()],
  streamMuxers: [yamux()],
  connectionGater: { denyDialMultiaddr: () => false },
  // js accepts 5 connections a second from one host by default.
  connectionManager: { inboundConnectionThreshold: 1e9 },
  services: { identify: identify() }
})

const all = async stream => {
  const parts = []
  for await (const part of stream) parts.push(part.subarray())
  return Buffer.concat(parts).toString()
}
const send = async (stream, text) => {
  stream.send(new TextEncoder().encode(text))
  await stream.close()
}

if (what === 'serve') {
  await node.handle(PROTOCOL, async stream => { await send(stream, (await all(stream)).toUpperCase()) })
  console.log(node.getMultiaddrs()[0].toString())
} else {
  const stream = await node.dialProtocol(multiaddr(address), PROTOCOL)
  const answer = all(stream)
  await send(stream, words)
  console.log(await answer)
  await node.stop()
}
