# libp2p in Blood

An implementation of [libp2p](https://github.com/libp2p/specs) in [Blood](https://blood-lang.org/), tested
against go-libp2p, rust-libp2p and js-libp2p.

Each protocol is a state machine without I/O in a package of its own. `pkg/swarm` puts them together into a
node, a single-threaded reactor that a program polls for events.

**New here? Start with the [guide](docs/GETTING-STARTED.md)**: installing, and small programs from a first ping to hole punching.
[The node's README](pkg/swarm/README.md) has the details.

**How far is it?** It works with go, rust and js in all our tests, but it is young, and nobody has run it in production yet. The API can still change.
[What was tested, and what wasn't](docs/STATUS.md).

| Need | Package |
|---|---|
| A node | `swarm`, with `engines` for QUIC, WebTransport and WebRTC |
| Addresses, keys, peer IDs | `multi`, `peer` |
| Secure channels, multiplexing | `noise`, `tls` (both with `mlkem` against quantum computers, `noise` as a draft), `pnet`, `mss`, `yamux`; for old peers `mplex`, for tests `plaintext` |
| Transports | TCP in `swarm`, `ws`, `quic`, `webtransport` over `h3`, `webrtc` over `sctp` and `ice` |
| Opening ports on a home router | `portmap` |
| A web certificate from `libp2p.direct` (AutoTLS) | `autotls`, over `h1` |
| HTTP between peers and over HTTPS, and login by peer ID | `http`, `httpauth`, over `h1` |
| Pubsub, DHT, local discovery | `gossipsub`, `kad`, `mdns` |
| A file for what a node should have again after a restart | `keep` |
| identify, ping, relay, hole punching, AutoNAT, perf, fetch, rendezvous | `proto` |
| secp256k1 by libsecp256k1 instead of our own | `secp_native` |
| A node in a web page, through WebAssembly, with nearly all of js-libp2p's browser API | `web`, with the [ES module](web/README.md) |
| Metrics for Prometheus | `metrics` |
| Small programs to learn from | `examples` |
| Test programs | `peerd`, `webrtc_peer`, `kadlab`, `lanlab`, `soak` |

An application can also send datagrams over QUIC and WebTransport (`Config.datagrams`), for which libp2p has no
protocol.

Dependencies are Blood's standard library and Anomaly's packages. `quic` and `webrtc` also link ngtcp2 and
OpenSSL, and `secp_native` libsecp256k1. A node with `NoQuic` links nothing native.

## Trying it

`tools/iso NAME test pkg/swarm` tests a package in a clean copy of the workspace; `check`, `lint` and `build`
work the same way. `interop/run` runs our peer against the others, `interop/bench` compares their speed ([results](docs/SPEED.md)). Both
need the peers of `interop/peers`, and those run third-party code, so use a virtual machine.

## Automatic tests

GitHub runs these on Ubuntu 24.04. They need no secrets, and a newer push stops the run of the one before.

| Workflow | When | What |
|---|---|---|
| `tests` | every push to `main` that changes more than documents, every pull request | type check of all of `pkg/`, all its tests, and the programs of the guide against each other, in jobs side by side |
| `interop` | every Monday, and by hand: Actions, interop, Run workflow | Blood with go, rust and js in every pair, on four stacks, and gossip through a hub |

`tools/ci check`, `tools/ci test GROUP` and `tools/ci examples` do the same as the jobs of `tests`; `tools/ci list` names the groups. For
the native ones and the examples, `interop/setup/native` installs the libraries on Ubuntu.

## Reading on

- [What was tested, and what wasn't](docs/STATUS.md), and [speed](docs/SPEED.md)
- [Where we differ from the spec or the others, and why](docs/DEVIATIONS.md)
- [Rules for working here](CONTRIBUTING.md)
- [Reporting a security problem](SECURITY.md)

## Licence

[MIT](LICENSE), as Blood itself. Parts taken from others are under MIT too and keep their own notices: `LICENSE-THIRD-PARTY` in `pkg/h3`, `pkg/ice` and
`pkg/sctp`, and `pkg/quic/LICENSE.anomaly`.
