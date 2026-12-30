# p2p.proto

libp2p's application protocols as state machines without I/O. One namespace each:

| Namespace | Protocol IDs |
| --- | --- |
| `p2p.proto.ping` | `/ipfs/ping/1.0.0` |
| `p2p.proto.identify` | `/ipfs/id/1.0.0`, `/ipfs/id/push/1.0.0` |
| `p2p.proto.relay` | `/libp2p/circuit/relay/0.2.0/hop`, `.../stop` |
| `p2p.proto.dcutr` | `/libp2p/dcutr` |
| `p2p.proto.autonat2` | `/libp2p/autonat/2/dial-request`, `/libp2p/autonat/2/dial-back` |
| `p2p.proto.autonat1` | `/libp2p/autonat/1.0.0` |
| `p2p.proto.perf` | `/perf/1.0.0` |
| `p2p.proto.fetch` | `/libp2p/fetch/0.0.1` |
| `p2p.proto.rendezvous` | `/rendezvous/1.0.0` |

Shared: `p2p.proto` (errors, `Next`, framing), `p2p.proto.addr` (public addresses, `DialPolicy`),
`p2p.proto.window` (rate limits), `p2p.proto.reach` (votes on reachability).

## Driving a stream

After multistream-select has agreed on the protocol, make the object for your side and keep an `rx`
and a `tx` for the stream. Bytes that select read too far belong in `rx`. Then:

1. Call `receive(mut rx, mut tx, now_ns)` when bytes arrive, when `tx` has drained, and at
   `deadline()`. An empty `rx` is fine. It never fails.
2. When the peer closes its side, call `receive` with what is left, then `remote_closed`.
3. At `deadline()` call `receive`, then `expired(now_ns)`.
4. After every call, take events with `poll()` until `.None`, send `tx`, and do what `next()` says:
   - `Open`: carry on.
   - `CloseWrite`: close our side, once, and keep reading.
   - `Done`: close our side and forget the stream.
   - `Raw`: stop calling. `rx` and the stream are now a byte pipe.
   - `Reset`: drop `tx` and reset the stream.

`now_ns` is monotonic and `unix_s` is wall time. Some calls take one argument more: the object that
the node keeps for the protocol, or `unix_s`. `remote_closed` takes the time in `perf` and the `rx`
in `rendezvous.Serve`. If the connection breaks before a stream has finished, drop the stream's
object; where it has `abandon` or `release`, call that first.

## Each protocol

**ping.** Dialer: `Client.new`, then `ping` for each round; `Pong` has the time in nanoseconds.
Listener: `Server.new`. Allow `MAX_INBOUND` streams on each connection.

**identify.** The listener of `PROTOCOL` runs `Sender.start(local.answer(remote_addr), ..)` and the
dialer `Receiver.new(peer, ..)`. For `PUSH_PROTOCOL` it is the other way round. Identify every new
connection, push when addresses or protocols change, and merge a push with `Info.update`.

**relay, as the relay.** Keep one `Relay`, and call `disconnected(peer)` when a peer's last
connection ends. Run a `Hop` on each incoming hop stream. On its `Connect { id, to }`, open a stop
stream on a connection to `to` that exists already (never dial) and run `Stop.start(relay, from)`:

- On `Accepted`, call `hop.accept`. It gives the `Circuit` that joins the two streams.
- On anything else, or without a connection, call `hop.refuse(.ConnectionFailed)`.
- If the hop stream ends first, call `hop.abandon` and reset the stop stream.

For the circuit, call `forward(side, rx of that side, tx of the other)` when bytes arrive and when
that `tx` has drained, `remote_closed(side)`, and `expired`. At the end call `relay.release(id)`.

**relay, as a client.** `Reserve` on a hop stream gives our relayed addresses. Reserve again at
`renew_s`, and keep that connection open. Run `Accept` on stop streams, from relays we reserved with
only, and answer `Incoming` with `accept` or `refuse`. `Connect` dials through a relay. After `Raw`
both ends run the usual upgrade, `Connect` as the dialer and `Accept` as the listener. That handshake
proves who the peer is; the relay's word doesn't. A connection with a `Limit` is for protocols that
can live with it.

**dcutr.** For a relayed connection that a peer opened to us, keep an `Upgrade`, follow its steps, and
tell it `failed` or `connected`. `OpenStream` means an `Initiator` on a new stream. The side that
dialed runs a `Responder` on incoming streams. On `Punch`, dial all addresses at `at_ns` from the
listening port. `role` says who is the dialer in the handshakes, whichever SYN won.

**autonat2, asking.** One `Client` per node, a `Request` per stream, and a `BackIn` on each incoming
dial-back stream. On its `Verified(nonce)`, call `settle` on the request with that nonce. Give the
results to one `reach.Tally` per address.

**autonat2, serving.** One `Server` per node and a `Serve` per stream. On `Dial`, wait until `at_ns`,
dial that address on a new connection from a port we don't listen on, and run `BackOut`. Then call
`dialed`: `DialError` without a connection, `Ok` after `Delivered`, else `BackError`.

**autonat1.** A `Client` per stream; one `Server` per node and a `Serve` per stream. On `Dial`, dial and
call `dialed` with the address that worked. A failure goes out at `deadline()`, from `receive`.

**perf.** A listener does as much work as the dialer asks, up to `max_download`. Leave it off by
default.

**fetch.** The server says `Lookup(key)`; call `respond`. A key that nobody looks up is `NotFound`, as the specification suggests.

**rendezvous.** One `Client` per request; `unregister` has no answer, and so no object. A node that is
a meeting point keeps one `Server` and runs a `Serve` per stream, which has to know the IP address of the peer: a peer ID costs nothing, so
when the store is full, room is shared by address first. Records are of the RFC's kind (`PeerRecord.seal_rfc`) unless `any_record` is set.

## Dialing for others

Whatever a remote peer asks us to dial goes through `DialPolicy`. By default that means a public IP
address and TCP: no private or loopback address, no name, no relay. autonat1 also puts the IP address
the client comes from in place of every other. Set `allow_private` only in tests and closed networks.
Dial exactly the addresses in the event; don't resolve or add others.

## Where the implementations differ

- identify: rust-libp2p reads only the first message, of at most 4096 bytes, so the first one holds
  the key and addresses. go-libp2p accepts nine. A missing key is accepted, as in go-libp2p.
- relay: vouchers have the payload type `03 02`, as in go-libp2p and js-libp2p. Relays that send no
  voucher (rust-libp2p), or addresses without their ID, are accepted.
- dcutr: roles are fixed, as the specification has them. go-libp2p can swap them on the third try.
- autonat2: dials the first address it can, as go-libp2p does; rust-libp2p takes the last.
- rendezvous: cookies have rust-libp2p's layout, and "too many registrations" is `E_UNAVAILABLE`. rust-libp2p
  reads only the RFC's kind of peer record.

## Known gaps

- The tests here are against itself and messages written out by hand from the specifications. `interop/` runs the protocols against the
  other implementations, through the node.
- A relay limits slots per IP address, not per autonomous system.
- autonat2 tests the addresses it is given; it doesn't choose which, or when.
- The rendezvous server answers as many requests as a peer sends, 64 per call. Limit streams per peer, as `p2p.swarm` does, and call again while `Serve.stalled`.
- dcutr covers TCP. For a QUIC address the specification has B send random UDP packets where it would
  dial for TCP; nothing here says so to the swarm.
