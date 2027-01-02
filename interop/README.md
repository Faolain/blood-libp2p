# interop

Runs libp2p peers against each other, and collects vectors for the unit tests. go-libp2p,
rust-libp2p and js-libp2p run only inside a virtual machine (ours are at boat.dev), on loopback, as an unprivileged
user with an empty environment. Nothing here runs them on the Mac.

- `vm` talks to the VM from the Mac: push sources, run a command, fetch a file.
- `build` builds the three reference peers in the VM from the committed lock files.
- `run` starts peers in pairs and writes a pass/fail matrix to `out/`.
- `star` joins up to nine mixed peers through one hub and checks that gossipsub messages are passed on.
- `examples` runs the programs of the [guide](../docs/GETTING-STARTED.md) against each other, against go, rust and js, and behind simulated routers.
- `gossip13` tries gossipsub 1.0 to 1.3 in every pair of implementations and versions, partial messages between Blood, go and
  rust, and networks of mixed peers. `gossip13 controls` has networks where Blood's peers have smaller or larger meshes, a topic filter, the peer
  gater, relays and more, and lets go read their traces.
- `redials.py` has a Blood peer with `--resume` and every other one dial each other again and again, and says how many sessions were resumed.
- `bench` measures speed. rust-libp2p resumes the TLS session when it dials a peer again. go never does, and Blood only with `--resume`, so for `connect` over
  TLS or QUIC compare with `rust-full` too, the rust peer without that (`peers/rust-full/build`). A job that opens many connections to one rust peer flatters rust in the same way. `analyze` runs bandage and `blood lint --dead`.
- `quic/turns.py` compares builds with each other, with the jobs of `bench`. `quic/relay.c` with `quic/lossrun.py` and
  `quic/sum.py` does so over paths with delay, jitter and loss, and `quic/crowd.sh` with many connections at once.
- `quic/congestion.py` measures CUBIC and BBR through whole nodes over slow and lossy lines, alone and side by side, with the delay that others feel meanwhile.
  `quic/simtable.py` does the like with `quic/sim.c`, in virtual time.
- `quic/restart.py` kills a QUIC listener, starts it again and takes the time until go, rust, js and Blood notice.
- `quic/comeback.py` does the same for a dialer, over QUIC, TCP and WebSocket, and checks on slow and lossy lines that two live connections of one peer stay.
- `cores/` measures one server with 1 to 8 CPUs under many clients: `load.py`, with `all.sh` to run it in the VM and `prof.sh` for a
  profile. `cores/threaded.sh` runs the test suites of the node with threads, and with `HELPED=1` as if there were helpers.
- `webtransport/` tries WebTransport against go, Chrome and Firefox: see the head of its `run.sh`, and of `datagrams/run.sh` for datagrams. `browser/own.mjs` has a browser that a person opens, such as Safari on a Mac, try it through `browser/tunnel.py`.
- `homepunch/` tells two people whether their homes can be joined directly. It needs no VM and no other implementation.
- `portmap/` puts nodes behind a home router (miniupnpd) that opens ports on request, all in network namespaces, and next to go, rust and js.
- `autotls/` gets web certificates from an ACME test server and p2p-forge, for Blood, go and js, and has all dial each other, with Chrome.
- `http/` has Blood, go, js, node and curl ask each other over HTTP, on streams and over HTTPS, with login by peer ID.
- `soak/` runs Blood nodes for a day under peers that come and go, and says whether their memory levels off.
- `extra/pubdht.py` asks the public DHT through Blood and go at once and compares. It only reads.
- `extra/meet.py` keeps Blood registered at a rust rendezvous point that restarts and freezes.
- `dht/` compares the DHT with go's in a closed network of 2000 servers, all in network namespaces of the VM.
- `lan/trial.py` joins nodes with two DHTs, one for the local network, in go, js and Blood: a house behind a router and servers on an internet, in network
  namespaces of the VM. It also cuts the line, and kills a server that comes back from its file. Its programs are `peers/go/cmd/lanlab`,
  `peers/js/lanlab.js` and `pkg/lanlab`.
- `mlkem/check.py` runs `pkg/mlkem` against NIST's vectors, Wycheproof and OpenSSL, and has Valgrind look for branches on secrets.
  `check.py wasm` and `check.py arm` do the same with builds for WebAssembly and arm64, and `check.py trace` looks for such branches in the one for arm64.
  `mlkem/tls/run.py` connects Blood to OpenSSL over TLS with a choice of key exchanges, and `mlkem/cost.py` measures what the hybrid ones cost.
- `groups.py` says which key exchange Blood agrees on with go, rust and js.
- `metrics` has the real Prometheus and promtool read what a Blood node tells of itself.
- `usage` does the same to a go and a Blood node, and compares what both tell Prometheus of their peers' streams and memory.
- `setup/` installs what the VM needs. `vectors/` holds the data files.

`versions.json` names the exact releases. The references can be wrong: a failed Blood cell that also
fails between two references points away from us, which is why `run` always includes those pairs.

Before a full comparison, `python3 interop/latest` says which reference packages have a newer release, so that we compare with the newest.
Then update the lock in a VM, and `versions.json`.

## The peer command line

Every implementation has `peers/IMPL/peer.sh`, called with the same arguments. For Blood, put a binary
at `peers/blood/bin/peer` or set `BLOOD_PEER`. Every option takes a value.

| Option | Default | Meaning |
|---|---|---|
| `--mode` | `listen` | `listen` or `dial` |
| `--do` | `ping` | the behaviour, below |
| `--transport` | `tcp` | `tcp`, `ws` or `quic` |
| `--security` | `noise` | `noise`, `tls` or `plaintext`, which is no security at all. Ignored by `quic`. Blood also has `noise-hybrid`, the draft with ML-KEM-768, and `noise-any`, which offers that and then `noise` |
| `--groups` | the default | key exchanges for `tls`, best first, from `X25519MLKEM768,X25519,P-256` (Blood) |
| `--muxer` | `yamux` | `yamux`, `mplex`, or both with a comma. For checks, go and js take a list such as `other,yamux`, where `other` is yamux under a second name |
| `--seed` | 32 zero bytes | Ed25519 identity seed, 64 hex digits |
| `--identity` | | instead of a seed, a private key of any type: the protobuf of the peer-ids spec, in hex |
| `--listen` | loopback, port 0 | address to listen on, e.g. `/ip4/127.0.0.1/tcp/0` |
| `--peer` | | address to dial, always ending in `/p2p/ID` |
| `--relay` | | listener only: reserve a slot on this relay (address ending in `/p2p/ID`) |
| `--topic`, `--message` | `interop`, `hello` | gossipsub |
| `--key`, `--value` | `/interop/key`, `value` | kad and fetch; for rendezvous the key is the namespace |
| `--ttl`, `--min-ttl` | the implementation's, `7200` | rendezvous: seconds to ask for, and the least that a point takes (Blood and rust) |
| `--gossip-versions` | each its own | gossipsub versions to speak, such as `1.3,1.1`. rust takes one or all four |
| `--test-extension` | `0` | `1` turns on the test extension of 1.3 (Blood and go) |
| `--parts`, `--have` | off, `0` | partial messages, below: `supports` or `requests`, and the parts to start with |
| `--metrics` | | `IP:PORT` on loopback to serve `/metrics` at, which a `metrics` line then tells, or `on` to count only (Blood) |
| `--settle` | `1500` | ms from the first subscriber to our message |
| `--msgid` | `shared` | gossipsub message ID: `shared` is the raw `from` bytes, then the raw 8-byte big-endian seqno, for data and ack messages alike. `default` leaves each implementation its own, and they all differ |
| `--psk` | | 64 hex digits: join a private network (checks only) |
| `--count` | `3` | pings to send, or operations to time |
| `--resume` | `0` | `1` resumes TLS sessions (Blood only) |
| `--threads` | `1` | how many CPUs may help the node (Blood only) |
| `--congestion` | `cubic` | how to send over QUIC and WebTransport: `cubic` or `bbr` (Blood only) |
| `--helpers` | `0` | with `--threads`: threads that write QUIC's packets while the loop goes on (Blood only) |
| `--timeout` | `30` | seconds before the peer gives up |
| `--bench`, `--bytes`, `--streams` | `upload`, `1048576`, `1` | `--do perf` only, below |

Every peer always serves ping (`/ipfs/ping/1.0.0`) and identify (`/ipfs/id/1.0.0`), and identifies as
agent `interop-IMPL`.

| `--do` when listening | What it adds |
|---|---|
| `ping`, `identify` | nothing |
| `gossipsub` | subscribe to the topic; once a peer has subscribed, wait 1.5 s and publish `--message` once |
| `kad` | a DHT server on `/interop/kad/1.0.0` that accepts any record under `/interop/` |
| `rendezvous` | a rendezvous point (Blood and rust; go and js have none that is maintained) |
| `fetch` | answers `--key` with `--value` over `/libp2p/fetch/0.0.1`, and subscribes to `--topic` (all but rust) |
| `relay` | a circuit relay v2 server that reports its loopback addresses in reservations |
| `perf` | the perf responder, and the gossipsub counter, below |

| `--do` when dialing | Done when |
|---|---|
| `ping` | `--count` pings came back on one stream |
| `identify` | the other side is identified (then wait 0.5 s so it can identify us) |
| `gossipsub` | the listener's message arrived; publish `--message` as above, then wait 2 s |
| `kad-put`, `kad-get` | the record `--key` = `--value` was stored on, or read from, the listener |
| `kad-provide`, `kad-find` | the same for a provider record. Its key is the sha2-256 multihash of `--key` |
| `rendezvous-register`, `rendezvous-discover` | the listener has registered us in the namespace `--key`, or has said who is there |
| `fetch-get` | the listener gave the value of `--key`, and said that it has none for `--key` with `-missing` behind it |
| `perf` | the measurement finished |

A kad dialer is a DHT client, and it also listens, because provider records must carry an address. So does one for rendezvous.
go can fetch only through the value store of `go-libp2p-pubsub-router`, which asks peers in the topic `/record/` + base64url of the key. So the
topic has to be that one, and go asks for no missing key.
A relayed peer is dialed as `RELAY/p2p-circuit/p2p/ID`, and ping must work over that connection.

A gossipsub listener dials the addresses in `--peer` too, with commas between them, so that peers can form a network.

### Partial messages: `--parts`

Blood, go and rust, whose peer needs `cargo build --features partial`. That build is a second one, because the feature
changes what rust does without `--parts`, too. There is one group, named `group`, with eight parts; part i, from 0, is 512 bytes of value
i + 1. Metadata is one byte with a bit for each part that its sender has. It wants all others. Parts travel as such a byte and
then the parts it names, in order.

### Output

One JSON object per line on stdout, flushed at once, and nothing else there. Logs go to stderr. Each
has `event` and `impl`. Extra fields are welcome.

| `event` | Fields |
|---|---|
| `listening` | `peer`, `addr` (with the real port, ending in `/p2p/ID`). One per address, never the relayed one |
| `connected` | `peer`, `direction` (`inbound`, `outbound`), `addr`, `relayed` |
| `disconnected` | `conn`, which `connected` names too, and `why` (Blood) |
| `identify` | `peer`, `protocol_version`, `agent_version`, `protocols`, `listen_addrs`, `observed_addr`, `signed_record` |
| `ping` | `peer`, `rtt_us` (integer) |
| `reservation` | `relay`, `addr` (the full relayed address to dial) |
| `subscribed` | `peer`, `topic` |
| `published` | `topic`, `data` |
| `gossip` | `peer`, `protocol`: what our gossipsub stream to it speaks (Blood and go) |
| `test_extension` | `peer`, which has shown the test extension |
| `parts` | `peer`, `got` and `have`: the parts in a partial message, and all we have now |
| `message` | `from` (the signer, not the forwarder), `topic`, `data`, `seqno` (16 hex digits) |
| `kad` | `op` (`put`, `get`, `provide`, `find`), `key`, then `value` or `providers` (peer IDs) |
| `rendezvous` | `op` (`register`, `discover`), `key`, then `ttl` or `peers` and `addrs` |
| `fetch` | `key`, `value`, which is null or not there if the listener has none |
| `perf-start`, `perf` | below |
| `error` | `stage`, `message` |
| `done` | the dialer succeeded |

A dialer ends with `done` and exit code 0, or `error` and exit code 1. Refusing the listener's
identity is `error` with stage `dial`, before any `connected`. A listener stays until SIGTERM or
`--timeout`, then exits 0. For something not built yet, print `error` with stage `unsupported` and
exit 1: the matrix then says `n/a` instead of `FAIL`.

### Speed: `--do perf`

The listener answers `/perf/1.0.0` as in specs/perf/perf.md: read a big-endian u64, read to the end
of the stream, then send that many bytes and close. The bytes are zeros.

The dialer connects, runs the job once at a tenth of its size as a warm-up, prints `perf-start`, runs
the job, prints `perf`, then `done`. Work is fixed, so CPU time can be compared.

| `--bench` | The job | `ops` and `bytes` in the result |
|---|---|---|
| `upload` | `--streams` parallel perf streams, each sending `--bytes` and asking for 0 back | streams, total sent |
| `download` | the same, sending 0 and asking for `--bytes` | streams, total received |
| `streams` | `--count` perf streams that carry nothing either way, `--streams` at a time | streams, 0 |
| `reqres` | `--count` perf streams sending and receiving `--bytes` each, `--streams` at a time | streams, total both ways |
| `ping` | `--count` pings one after another on one stream | pings, 64 each |
| `connect` | `--count` times: connect including security and muxer, then close; one at a time | connections, 0 |
| `redial` (Blood) | as `connect`, with a ping before each close, so that a ticket for the next one can arrive. `resumed` says how often that was used | connections, 0 |
| `gossip` | `--count` gossipsub messages of `--bytes` on `--topic`, windowed, below | messages, total sent |
| `crowd` (Blood) | `--streams` dialers at a listener with `--do gossipsub`: each publishes `--count` messages and gets those of the others | messages, total received |
| `kad` (Blood) | `--count` questions to a listener with `--do kad` for records it doesn't have, `--streams` at a time | questions, 0 |

`perf` has `bench`, `ops`, `bytes`, `seconds` (first operation started to last one finished, a
float) and, except for `upload`, `download` and `gossip`, `latency_us` with `min`, `median` and `p99`.

A `connect` operation starts at the dial and ends when the connection is usable by a stream. The next
one starts only after the previous connection is closed locally. The warm-up connection does not count.

`gossip` needs a window, because implementations drop messages when a peer's queue is full. Both
sides subscribe to `--topic` and to `TOPIC-ack`. The listener publishes the text `ack` on `TOPIC-ack`
after every 8th message it receives on `--topic`. The dialer keeps at most 16 messages unacknowledged
and finishes at the ack for the last one, so `--count` must be a multiple of 80 (the warm-up is a tenth).
The first 8 bytes of each message are a counter, so that no two are equal.
