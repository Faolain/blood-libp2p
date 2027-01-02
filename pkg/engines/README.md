# p2p.engines

The layer `QuicEngines` answers the service `Quic` of `p2p.swarm`, so that a node can listen and dial over
QUIC, WebTransport and WebRTC:

```
provide { std.sys.Host, p2p.engines.HostLibraries, p2p.engines.QuicEngines } {
    let node = p2p.swarm.Node.new(p2p.swarm.Config { key }, seed)?
    node.listen(p2p.multi.Multiaddr.parse("/ip4/0.0.0.0/udp/4001/quic-v1")?)?
}
```

`HostLibraries` stands for the native code and the sockets. The engines can't be in it, for they are built on it.

This links ngtcp2 and OpenSSL. It is a package of its own so that the swarm and everything above it can do
without them. [`p2p.examples`](../examples) has small programs that use it.

One UDP socket serves all three: the first byte of a datagram tells WebRTC from QUIC, and the protocol agreed on
in TLS tells WebTransport from `/quic-v1`. `Hub` runs WebTransport on a `p2p.quic` endpoint; a program without
the swarm can drive it as `p2p.webtransport` describes.

With `Config.datagrams` of the node, `Hub` also carries datagrams, over plain QUIC and WebTransport alike.

The limits come from the node, and so does the congestion control (`Config.quic_congestion`), for WebTransport as for QUIC. A WebTransport client has 10 seconds after the QUIC handshake to prove who it is.

`QuicThreads(n)` on top of `QuicEngines` has up to `n` CPUs work on QUIC connections. See "Several CPUs" in
[`p2p.swarm`](../swarm). `with_helpers(n)` around the node lets its loop go on meanwhile, which makes downloads to many
peers faster.
