# p2p.yamux

`/yamux/1.0.0` as a sans-I/O state machine, for both ends of a connection (specs/yamux/README.md).

```blood
let s = p2p.yamux.Session.new(.Dialer, p2p.yamux.Config.default())
s.tick(now_ns, mut tx)?          // before receive, and at s.deadline()
s.receive(mut rx, mut tx)?       // then drain s.poll()
let id = s.open(mut tx)?
let n = s.write(id, bytes, mut tx)?
```

## Rules for the caller

- **`tx` is yours to bound.** Stop calling `write`, and stop calling `receive`, while a lot of `tx`
  is unsent. Each ping or refused stream from the peer adds 12 bytes to it.
- **Credit follows reads.** A peer gets room to send only when `read` takes data out. A partial read
  brings another `Readable`; a stream you never read just stops.
- **`RemoteClosed` is end of stream**, reported after the last byte has been read. A stream is freed
  once that has happened and `close_write` was called. After that its ID gives `NoStream`.
- **Accepting.** An inbound stream is acknowledged by its first `read`, `write` or `close_write`, or
  by `accept`. Until then it counts against the peer's ACK backlog.
- **After any failure of `receive` or `tick`** the session is dead: flush `tx` and close.
- **After `GoAway`** close the connection too. Both go and rust end the session there.
- Without `tick` there are no keepalives, no round-trip time and no window growth.

## Limits

`Config` bounds streams per direction, unacknowledged streams, the window per stream and the sum of
all windows. That sum is the most unread data a peer can make the session hold.

`peer_max_streams` (512) is what we assume the peer allows in all. rust-yamux counts streams of both
directions, half-closed ones too, and answers one too many with a go-away for the whole connection
(connection.rs:669, 771; lib.rs:90). `open` therefore leaves room for the 256 streams the peer may
have in flight unseen, so by default at most 256 streams are open when we start one. Raise it with
`set_peer_max_streams` once the peer is known not to be rust. It isn't watertight: rust's backlog
doesn't count streams it has already half-closed (stream.rs:551-558), so more than 256 can be unseen.

## Choices where implementations differ

Read in go-yamux, rust-yamux (`yamux/src/`) and js-libp2p (`packages/stream-multiplexer-yamux/src/`,
`packages/utils/src/abstract-message-stream.ts` as "ams"), not observed on the wire.

| Case | Here | go | rust | js |
|---|---|---|---|---|
| Inbound stream over the limit | reset the stream | same (session.go:879-885) | go-away (connection.rs:669, 771) | same (muxer.ts:449) |
| Frame for an unknown stream | ignored | same (session.go:769-778) | same (connection.rs:613-624) | same (muxer.ts:409) |
| SYN for a live stream | protocol error | same (session.go:869-877) | same (connection.rs:665, 767) | SYN ignored (muxer.ts:431) |
| SYN reusing a finished ID | accepted | same; can also send SYNs out of order (session.go:222-241) | same | same |
| SYN with RST | nothing opens | opens, then resets | same (connection.rs:638, 738) | opens, then resets |
| Pong nobody asked for | ignored | same (session.go:812-825) | go-away (rtt.rs:67-81) | error (muxer.ts:375-383) |
| Peer silent after a ping | session error | same (session.go:459-470) | carries on | carries on |
| Data after FIN | kept until the end was reported, then dropped | kept (stream.go:469-486) | kept (connection.rs:702-725) | kept unless the read side closed (ams:362) |
| RST after FIN, data unread | data stays readable | same (stream.go:439) | same (stream.rs:348-368) | same (ams:400) |
| RST without FIN, data unread | data dropped | same (stream.go:105) | data delivered first | data delivered first |
| ACK of an inbound stream | first frame, or `accept` | on accept (session.go:269) | first frame (stream.rs:222-259) | first frame (stream.ts:263) |
| Window exceeded | protocol error | same | same | same (stream.ts:227) |
| Stream frame on stream 0 | protocol error | even like any other, so a client accepts SYN (session.go:847) | same (header.rs:302, connection.rs:925) | same as here (muxer.ts:339) |

Data after FIN is something an ordinary go peer can send: `Stream.write` checks the state
(stream.go:149-164) and queues its frame later (185), so a concurrent close can overtake it. A stream
frame on stream 0 is not: every implementation starts IDs at 1 or 2 and stops before they wrap.

A peer that stops reading may never say so. rust-yamux sends nothing when a stream is dropped after
its write side was closed (connection.rs:572-580), and go's `Close` only sends FIN. If `RemoteClosed`
arrives while a write is waiting for `Writable`, put a timeout on it and `reset`.

## Known gaps

- No way to stop reading while still writing: read and discard, or reset.
- Not run against another implementation from this package. That is the interop suite's job.
