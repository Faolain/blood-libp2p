import './env.mjs'
import { defaultLogger } from '@libp2p/logger'
import encryption from '@libp2p/interface-compliance-tests/connection-encryption'
import muxer from '@libp2p/interface-compliance-tests/stream-muxer'
import discovery from '@libp2p/interface-compliance-tests/peer-discovery'
import { noise, yamux, bootstrap, generateKeyPair, peerIdFromPrivateKey } from '../index.js'

discovery({
  async setup () {
    const peer = peerIdFromPrivateKey(await generateKeyPair('Ed25519'))
    return bootstrap({ list: ['/ip4/127.0.0.1/tcp/1234/ws/p2p/' + peer], timeout: 10 })({
      logger: defaultLogger(), peerStore: { merge: async () => {} }, connectionManager: { openConnection: async () => {} }
    })
  },
  async teardown () {}
})

encryption({
  async setup (components) { return noise()(components) },
  async teardown () {}
})
muxer({
  async setup (opts) { return yamux(opts)() },
  async teardown () {}
})
