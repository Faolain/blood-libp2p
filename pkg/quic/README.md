# p2p.quic

The libp2p QUIC v1 transport (specs/quic/README.md, specs/tls/tls.md) as a sans-I/O engine over
libngtcp2 and OpenSSL. One `Endpoint` stands behind one UDP socket and both listens and dials on it.

```blood
let e = Endpoint.new(keypair, Config.default(), seed, now_ns, unix_s)?
let conn = e.dial(Path { local, remote }, .Some(peer_id), now_ns)?
// Whatever happened, then:
while e.poll() is .Some(event) { ... }
while e.transmit(mut out, now_ns) is .Some(path) { /* send `out` to path.remote */ }
// Or e.transmit_train, for many datagrams in one call of the system.
// Sleep until e.deadline(), then e.tick(now_ns), or until a datagram, then:
e.receive(datagram, Path { local, remote }, now_ns)
```

## Rules for the caller

- **`Connected` comes only after the libp2p checks.** The peer sent exactly one certificate, signed
  the handshake with its key, the certificate passed `p2p.tls.verify_peer_certificate`, and the peer
  ID is the one dialed. With `Config.resume` a resumed session may take the place of the certificate: see below. Until then no stream exists. A dialer may report `Connected` one round trip
  before it learns that the listener refused it.
- **Streams work as in `p2p.yamux`**: `Readable` comes again after a partial read, `Writable` after a
  short write, `RemoteClosed` after the last byte. IDs are 62 bits. `reset` takes a code.
- **`Stopped` is not a reset.** The peer reads no more, but its own data still counts. go-libp2p sends
  this whenever it closes a stream (quic/stream.go, `Close`).
- **Read or reset every stream.** Unread data holds the connection's window, and a finished stream
  counts against the peer's limit until it has been read to its end.
- **`InboundFailed`** says a stranger's handshake failed. It is for logs and counters.
- **`path.local`** must name the same address for every datagram of a socket.
- **`held` is memory, `unsent` is data.** `held` counts all that a connection keeps, with ngtcp2's own
  memory: about 27 KB at rest, and 1.2 MB with 250 busy streams. It never falls to 0. Data that arrived
  behind a gap shows only there: no event tells of it, and `stream_held` doesn't count it.
- **Datagrams (RFC 9221) need `Config.datagrams` on both sides.** `send_datagram` answers a number, `Full` when
  a quarter of that many bytes waits already, and `TooLarge` beyond `datagram_room`: 1160 bytes at first and 1404 on a path of 1500.
  On `Event.Datagrams` call `take_datagram` until there is none; what comes while too many wait is dropped and counted.
  `DatagramLost` names one that was given up. It can be wrong: a packet that comes
  much later than those sent after it counts as lost, and may arrive after all.
- An event for a stream may still be queued when you reset it. The stream then gives `NoStream`.

## Choices

- Defaults: 256 inbound streams, no unidirectional ones, no datagrams (unless `Config.datagrams` is set), no 0-RTT, no session tickets
  (unless `Config.resume` is set),
  idle timeout 30 s, ping after 5 s of silence, windows growing to 10 MiB a stream and 15 MiB a
  connection, 1024 inbound connections. With 64 handshakes unfinished, new clients get a Retry.
- With `Config.resume` a listener gives each dialer one ticket once it is accepted, and `dial` uses the newest session of the peer it
  expects. OpenSSL makes and reads the tickets, with a key that the endpoint replaces after an hour or 16,384 used tickets; the one before is
  forgotten at once. Each ticket is good once. Who the peer is stands in the ticket, or beside the session, and passes the same point as a
  certificate. `is_resumed` tells. The ticket follows the handshake, so a connection that ends at once brings none.
- One IPv4 address or IPv6 /64 gets 16 unfinished inbound handshakes: 8 without a Retry and 8 after
  one, counted apart. Loopback is exempt unless `limit_loopback` is set.
- A client whose Retry token does not verify is closed with INVALID_TOKEN (RFC 9000 §8.1.3).
- Packets begin with datagrams and with stream data by turns, and the other kind fills what is left. So neither
  can starve the other, and packets stay of one size, as offload needs them. Both obey the congestion window.
- `punch` sends 64 random bytes at the pace of go-libp2p for five seconds.

## Native code

`p2p_quic_shim.c` is adapted from Anomaly's `quic` package (MIT, `LICENSE.anomaly`). Its header names
the commit and lists the changes, each marked `p2p:`. It needs ngtcp2 1.24 or later with the OpenSSL
backend, and OpenSSL 3.5 or later. macOS: `libngtcp2` and `openssl@4` from Homebrew. Linux: headers in
`/usr/local/include` and libraries in `/usr/local/lib`, known to `ldconfig`, and a C11 compiler.

On Linux `ngtcp2/build` makes an ngtcp2 for this package alone: one release, checked by its SHA-256, with
the patches that lie beside the script, optimised as a whole and linked statically. If it is there the
package takes it, and otherwise the system's, which works as well but costs more for every packet.

## Known gaps

- OpenSSL draws its own randomness, so a run is not repeatable from `seed` alone.
- After a restart, old peers are told with a stateless reset. One that had accepted the connection may still have to wait for
  its idle timeout: a client gives no token for its first ID, and ngtcp2 as a listener stays with that one. quic-go changes to another. `p2p.swarm` ends the
  old connection three seconds after such a dialer is back.
- The peer's transport parameters, frames and TLS messages are parsed by ngtcp2 and OpenSSL. The mutation tests here change
  datagrams, which decryption mostly rejects before that.
- draft-29 (`/quic`) is not here, and of WebTransport only what QUIC has to do for it.
- The certificate clock runs from `unix_s` by `now_ns`; a corrected wall clock is not noticed.
