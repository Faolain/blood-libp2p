# p2p.sctp

SCTP over DTLS with reliable, ordered data channels: what libp2p's WebRTC Direct needs and no more. It does no I/O and reads no clock.

```blood
let a = p2p.sctp.Association.new(p2p.sctp.Config {}, seed)?
a.connect(is_dtls_client, now)       // both sides do this once DTLS is up
a.receive(record, now)               // what a DTLS record carried
while a.poll_transmit() is .Some(packet) { /* one DTLS record each */ }
while a.poll() is .Some(event) { /* Up, Opened, Readable, Closed, Ended */ }
let id = a.open(now)?
a.send(id, bytes, now)?
```

Five rules for the caller:

- Data counts against the receive window until `release`, not until `recv`. That is the backpressure.
- `send` takes everything. Look at `buffered` and `held` first.
- After `Closed`, call `close` too. Only then is the stream number free again. A peer that doesn't do the same gets 30 seconds.
- When the packets take another way, call `moved(dead, now)`: round trips and the congestion window start anew (RFC 9260 §7.2.1). `dead` says that what was under way is lost, which is then sent again at once.
- `Config.first_window` limits what is really taken until `widen`: for a peer that has yet to prove who it is.

## What it leaves out

Partial reliability, interleaving, several addresses, and a graceful shutdown started by us. It answers a peer's heartbeats and shutdown, and sends a heartbeat only when `probe` is called. A data channel's protocol is ignored, and its label is kept up to 32 bytes.

## Origin

A port of the `sctp` package of [blood-rtc](https://github.com/CapacityLove/blood-rtc) (MIT, see `LICENSE-THIRD-PARTY`), written anew. What differs:

- One type instead of an association with channels on top, so unread data really closes the window.
- Data is handled strictly in order. There is no state per stream for a peer to fill, but a lost packet holds up all channels for a round trip.
- Every fragment and message counts for 96 bytes more than it carries, and at most 4096 numbers past a gap are looked at.
- Closed channels are forgotten, and the number of open ones is limited.
- A loss at the end of a window is found by sending the last fragment again, before the timer (RFC 8985 §7).
- A peer that answers but never confirms new data is given up like a silent one, unless its window is closed (RFC 9260 §6.1).
- Channels that break RFC 8832 §6 are closed: a stream number of the wrong parity, a malformed opening, one on a stream in use, data without any.
- The clock can't run backwards, and no time that a peer sends is used.
