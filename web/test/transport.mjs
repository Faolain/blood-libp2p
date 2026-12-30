import './env.mjs'
import { registerHooks } from 'node:module'
import { webSockets as jsSockets } from '@libp2p/websockets'
import { noise as jsNoise } from '@libp2p/noise'
import { yamux as jsYamux } from '@libp2p/yamux'
import { WebSockets } from '@multiformats/multiaddr-matcher'
import { webSockets, noise, yamux } from '../index.js'

// The published suite hard-imports libp2p in transport/utils. Substitute only
// that import. A browser cannot listen, so use the fixture's JS server.
registerHooks({
  resolve (name, context, next) {
    if (name === 'libp2p' && context.parentURL?.includes('/interface-compliance-tests/dist/src/transport/')) {
      return { shortCircuit: true, url: new URL('./transport-nodes.mjs', import.meta.url).href }
    }
    return next(name, context)
  }
})
const { default: transport } = await import('@libp2p/interface-compliance-tests/transport')
transport({
  async setup () {
    return {
      dialer: { transports: [webSockets()], connectionEncrypters: [noise()], streamMuxers: [yamux()] },
      listener: {
        addresses: { listen: ['/ip4/127.0.0.1/tcp/0/ws', '/ip4/127.0.0.2/tcp/0/ws'] },
        transports: [jsSockets()], connectionEncrypters: [jsNoise()], streamMuxers: [jsYamux()]
      },
      dialMultiaddrMatcher: WebSockets, listenMultiaddrMatcher: WebSockets
    }
  },
  async teardown () {}
})
