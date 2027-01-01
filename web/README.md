# Blood libp2p for browsers

This ES module runs a Blood swarm in WebAssembly. It has nearly all of
js-libp2p 3.6.2's browser API. Check [the member table](../docs/BROWSER-API.md), which says of each member whether it is the same,
and [what was tested](../docs/STATUS.md#browsers) before migrating.

## Build

Use Blood 0.0.28, LLVM 18 or later with lld (`apt install llvm lld`), Node 24 and npm. From the workspace root run

```sh
blood pkg lock
(cd web && npm ci --no-fund --no-audit)
sh web/build.sh
```

Serve the top-level files `web/*.js` and `web/*.wasm` together over HTTPS
or localhost. A page loads `libp2p.wasm` always, and `libp2p-gossipsub.wasm`,
`libp2p-kad-dht.wasm` or `libp2p-autonat.wasm` only once it creates a node with that service.
`libp2p-transports.wasm` is for nodes with relays, WebRTC, WebTransport or AutoNAT, and `libp2p-tools.wasm` for `noise()` used without a node and
`keyStretcher`. `libp2p-mlkem.wasm` is for nodes with [`noiseHFS()`](#against-quantum-computers). `libp2p-keys.wasm` comes with the first RSA or ECDSA key that a page signs or checks with, its own or a peer's. Serve it in any case:
without it such peers can't connect.
`libp2p-ed25519.wasm` is for nodes that use GossipSub, relays, WebRTC or WebTransport, or that have addresses to announce, and for all of them
where the browser has no Ed25519 of its own (old versions, and pages without HTTPS). The module loads its wasm relative to `index.js` with top-level
await. It has no runtime npm imports. The declarations use types from the pinned
libp2p and multiformats packages. Browser WebAssembly, SIMD, bulk memory, Web
Crypto and permission to compile wasm under the page's CSP are required.

## Ping

Pass the complete listener address including its peer ID. An HTTPS page
normally needs a secure WebSocket address ending in `/wss/p2p/<peer-id>`.

```js
import { createLibp2p, webSockets, noise, yamux, identify, ping, multiaddr } from './web/index.js'

export async function pingPeer (address, options = {}) {
  const node = await createLibp2p({
    transports: [webSockets()],
    connectionEncrypters: [noise()],
    streamMuxers: [yamux()],
    services: { identify: identify(), ping: ping() },
    ...options
  })
  try {
    const opts = { signal: AbortSignal.timeout(10000) }
    const conn = await node.dial(multiaddr(address), opts)
    return await node.services.ping.ping(conn.remotePeer, opts)
  } finally {
    await node.stop()
  }
}
```

To try it with a node on the same machine, start the first program of the
[guide](../docs/GETTING-STARTED.md) on a WebSocket address and open the page from
localhost. Plain `/ws` and private addresses are refused unless the page allows them:

```sh
blood run p2p.examples.node.main -- node.key /ip4/127.0.0.1/tcp/4001/ws
```

```js
await pingPeer('/ip4/127.0.0.1/tcp/4001/ws/p2p/<peer-id>', {
  connectionGater: { denyDialMultiaddr: () => false }
})
```

## Move an application from js-libp2p

Point the imports of js-libp2p at `index.js` in the bundler. It exports the names
of all the packages it replaces, so the application's own source can stay as it
is. [swap.mjs](test/swap.mjs) has the list and a plugin for esbuild:

- `parts` build the node: `libp2p`, the transports, Noise, yamux, identify, ping,
  Fetch, DCUtR, AutoNAT, bootstrap, GossipSub and the DHT, also under their
  `@chainsafe` names. Swap all of them or none, and in dependencies as well.
- `values` are peer IDs, keys, multiaddrs, the logger and `@libp2p/interface`.
  They work from either side. Swapping them too makes the download smaller.
  One thing needs it: `err instanceof NotFoundError` with the class of
  `@libp2p/interface`. Comparing `err.name` works without.

```js
import { alias, parts, values } from './web/test/swap.mjs'
const names = [...parts, ...values]
// Vite. Its default target refuses top-level await.
export default { resolve: { alias: [alias(names)] }, build: { target: 'es2022' } }
// Next.js 14, in webpack (config):
//   for (const name of names) config.resolve.alias[name + '$'] = entry
```

Vite and Next.js find and copy the wasm files by themselves. With esbuild
put `web/*.wasm` next to the bundle.

Tried with two of js-libp2p's examples (chat over floodsub, private to private
WebRTC), its delegated routing example, Helia 7.2 with its default configuration,
and universal-connectivity's js-peer after moving that from libp2p 2 to 3. Each
did in Chrome what it does with js-libp2p, and all but the delegated routing also
in Firefox: both pages swapped, or only one of them. `@libp2p/floodsub`,
`@libp2p/pubsub-peer-discovery`, the delegated routing client, and Helia's
keychain, HTTP and mplex ran unchanged on our node. What to expect:

- `webRTC()` asks the same four public STUN servers as js-libp2p's, unless
  `rtcConfiguration` names others or `iceServers: []`.
- Helia lists `mplex()` as a second muxer. Ours has to stay the first.

`node web/test/apps.mjs` repeats the two examples and Helia.

## Against quantum computers

Noise is all the encryption there is over WebSocket and through a relay, and its key exchange could be broken later by somebody who records the traffic today and
has a quantum computer then. `noiseHFS()` agrees on a key with ML-KEM-768 as well. The name is that of js-libp2p's
[draft](https://github.com/libp2p/js-libp2p/pull/3761).

```js
import { noiseHFS, noise, NOISE_HFS_PROTOCOL_ID } from './web/index.js'

connectionEncrypters: [noiseHFS(), noise()]  // prefers it, and takes peers without it
connectionEncrypters: [noiseHFS()]           // refuses peers without it

connection.encryption === NOISE_HFS_PROTOCOL_ID  // whether this connection has it
```

- **It is a draft, and off unless you ask for it.** The [specification](https://github.com/libp2p/specs/pull/727) isn't settled, and neither is the
  protocol ID, so a later version may no longer find older ones by it. No released go, rust or js has it. Our ML-KEM is [unaudited](../pkg/mlkem/README.md).
- **With `noise()` next to it, a man in the middle can take it away.** The peers agree on the encrypter in the clear. Who can change the traffic strikes the
  proposal out, and both go on with `/noise` as if the other didn't have it. He can't read or change that connection today, or pretend to be the peer. But he can
  record it for his quantum computer. `connection.encryption` then says `/noise`, on both sides, and nothing tells why.
- **With `noiseHFS()` alone that is impossible:** the node neither offers nor accepts `/noise`, and such a connection fails. The relays you use must have it too then.
  Behind a relay without it, two pages with both kinds still have it between them.
- **It doesn't cover WebTransport and WebRTC**, where the browser encrypts and Noise only proves who the peer is, if it takes part at all. `connection.encryption`
  is `native` there. To rule them out leave out those transports.
- Identities are still signed classically, which is no use to somebody who comes later.
- It adds 2,288 bytes to a handshake, half a millisecond or so to both sides together, and a file of 9 KB to the download. Without that file the node doesn't start, or, where the page carries the
  connections itself, they fail, whatever else is in the list.
- It works with `noiseHFS({ crypto })` and other muxers as well, where the page carries the connection itself. ML-KEM is Blood's then, too: `kem`, with which the draft
  takes another one, is refused.

## Scope

- `createLibp2p` takes the options of js-libp2p 3.6.2, and what a page plugs in
  gets the same components: transports, encrypters, muxers, peer discovery,
  routers, services, metrics, a connection protector and a `datastore`, which
  keeps the peer store over a reload. The
  [inventory](../docs/BROWSER-API.md) compares member by member, and says why
  each difference stays.
- With our `noise()` or `noiseHFS()` and `yamux()` as the first encrypter and muxer, Blood
  carries the connections. With others, or with `noise({ crypto })`, the page
  carries them itself. All services work there except AutoNAT, with which a page
  only answers others anyway. For GossipSub the page then fetches one more
  small script.
- The default gater rejects insecure WS and private IP addresses. Chrome tests
  include trusted DNS WSS.
- An idle stream stays open unless you set `inactivityTimeout`, on the stream or
  in `yamux({ streamOptions })`. js-libp2p has the option but doesn't enforce it.
- `stop()` ends dials at once, and a stopped node refuses new ones.
- WebTransport dials IP addresses with pinned certificate hashes where the
  browser provides WebTransport. As in js-libp2p, an address without a hash
  isn't dialed. WebRTC Direct defaults to version 2. Use
  `webRTCDirect({ dialerVersion: 1 })` for the tested Rust listener.
- For relay signaling use `webSockets()`, `circuitRelayTransport()` and
  `webRTC()` in transports. Without `iceServers` in its `rtcConfiguration` a
  page asks four public STUN servers for its address on every such call, as
  with js-libp2p: those of Google, Twilio, Cloudflare and Mozilla, which see
  its IP address. `iceServers: []` turns that off, and other servers replace
  them. A receiver listens on `['/p2p-circuit', '/webrtc']` and takes any relay
  that it meets, or names one with `relayAddress + '/p2p-circuit'`. The browser
  cannot serve a WS, WebTransport or Direct socket.
- A `webRTC()` call goes on when its path dies, for example because the phone has
  changed networks: the page restarts ICE, and open streams lose nothing. It takes
  a Blood peer that has it too: another page of this module, or a native node with
  `Config.webrtc_restart`. Both need `identify()`, and the relay has to be reachable
  again. Expect some seconds of silence: 4 to 9 s on an Android phone,
  and 9 to 10 s in three changes on an iPhone. It is
  quickest if both have a slot at the relay (`/p2p-circuit`). If no new path is
  found within some seconds, the call ends as it would without this, and the page
  can dial anew. So does every call with js-libp2p, which has no restart.
  [More on this](../docs/DEVIATIONS.md)
  `webRTC({ iceRestart: false })` turns it off.
- The services take js-libp2p's options: identify, identifyPush, ping, fetch,
  bootstrap, gossipsub, kadDHT, autoNAT and dcutr. The [comparison](../docs/BROWSER-API.md)
  says for each option whether it does the same. One that nobody knows, such as
  those of an older js-libp2p, is ignored as there, with a warning on the console.
  A wrong value throws InvalidParametersError. A page can serve the DHT with `clientMode: false`,
  with its own validators and selectors. The peer store is in memory and supports tag expiry and filtered queries. The default private
  key is a new Ed25519 key. No insecure random
  fallback is provided.
- GossipSub's callbacks for validation, IDs, transforms and scores run in the
  page and have ten seconds each. Message IDs have 1–1024 bytes. `metricsRegister`
  gets js-libp2p's metrics about messages, meshes, peers and scores.
- The DHT keeps records and providers in the node's `datastore`, in the format of
  js-libp2p, so either can go on with what the other stored.
- A page can't listen, so AutoNAT only answers others, and DCUtR moves a relayed
  connection to a direct one if the caller has an address that a page can dial.
- A DNSADDR dial uses the configured DNS object or HTTPS queries to
  Cloudflare and Google. Resolved destinations still pass through the gater.
- A WebRTC stream that isn't read stops its sender after 256 KiB to 1 MiB, for
  as long as you like, if the peer is a Blood one of this version. go, rust,
  js peers can't be stopped, since the browser gives no way to
  hold back data. The page keeps up to 16 MiB of a stream
  (`maxReadBufferLength`), then resets it with `StreamBufferError`. The
  connection and other streams go on.
- All that a page keeps unread, for all nodes and transports, is at most 64 MiB. Beyond
  that the peer that holds the most, over all its connections, loses its
  fullest stream, or a connection if that is a WebSocket.
- Use trusted dial addresses. Private-address DHT operation is opt-in for closed
  test networks. Browser DNS can hide the resolved IP.
- A `connectionGater` is asked at every stage at which js-libp2p asks one. It refuses if it throws, rejects or
  doesn't answer in time.
- What peers can make a page hold is bounded. Unless told otherwise a page keeps 100 connections, dials 50 peers at once and
  lets 10 upgrade at once from outside. A connection has at most 512 streams, a swarm holds 32 MiB beside the 64 MiB above, and the peer store
  4096 peers. If the module's own memory comes to 256 MiB the node stops with an error.
- Our own tests run peers against a page that stall, flood it, and send broken data at every layer, some of it at random. An honest peer
  was answered all along, and nothing was left afterwards. That is no audit: nobody outside of this project has reviewed the
  code, and Blood's cryptography hasn't been audited either. Don't rely on it yet where an attack would do real harm.
