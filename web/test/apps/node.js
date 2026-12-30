// An application that imports the js-libp2p packages by name. A page makes a node with every part that has its own wasm file.
import { noise } from '@libp2p/noise'
import { yamux } from '@libp2p/yamux'
import { gossipsub } from '@libp2p/gossipsub'
import { identify } from '@libp2p/identify'
import { kadDHT } from '@libp2p/kad-dht'
import { ping } from '@libp2p/ping'
import { webSockets } from '@libp2p/websockets'
import { createLibp2p } from 'libp2p'

globalThis.start = async parts => {
  const node = await createLibp2p({
    transports: [webSockets()], connectionEncrypters: [noise()], streamMuxers: [yamux()],
    services: { identify: identify(), ping: ping(), ...parts && { pubsub: gossipsub(), dht: kadDHT({ clientMode: true }) } }
  })
  const status = node.status
  node.services.pubsub?.subscribe('topic')
  const topics = node.services.pubsub?.getTopics()
  await node.stop()
  return { status, topics }
}
