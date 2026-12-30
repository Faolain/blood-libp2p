# p2p.mplex

`/mplex/6.7.0` as a sans-I/O state machine (specs/mplex/README.md), for peers that have no yamux. The spec calls it deprecated, because it has
no flow control. A node speaks it only if `Config.muxers` names it, and prefers yamux even then.

```blood
let s = p2p.mplex.Session.new(p2p.mplex.Config {})
s.tick(now_ns, mut tx)?          // before receive, and at s.deadline()
s.receive(mut rx, mut tx)?       // then drain s.poll()
let id = s.open(mut tx)?
let n = s.write(id, bytes, mut tx)?
```

The calls and events are those of `p2p.yamux`, and so is most of what its README says. The differences:

## Nobody reads

A peer can't be told to stop sending on one stream. So once a stream holds `max_unread` bytes that nobody read (1 MiB), or the session holds
`max_total` (16 MiB), `receive` takes nothing more and `is_held()` is true: **stop reading the socket then**. All streams of the
connection wait, which is what the spec advises. Reading makes room, and so does resetting; `is_released()` then asks for another call of `receive`,
as the rest may be there already. After `hold_ns` (5 s, as in go) `tick` resets the stream that is in the way, or the one that holds the most.

A session therefore never holds more than `max_total` and one frame of up to 1 MiB, of which it stores only what fits.

## Limits

- Streams of the peer over `max_inbound` are reset at once.
- `open` keeps to `max_outbound`, and to `peer_max_streams` (128) in both directions together: a default rust peer closes the connection over a
  stream too many. `set_peer_max_streams` raises it for others.
- A default js peer closes the connection if we open more than five streams within a second (seen with 12.0.44). Nothing here holds streams back for that.
- A frame over 1 MiB, a flag above 6 or a second stream with a live ID ends the session. Frames for unknown streams are skipped.
- With both muxers on both sides, js as the dialer picks by the listener's order and everybody else by the dialer's. If the two orders differ, the connection fails.
  So with js in the network, list `yamux` first there too, or offer it only mplex.
- There are no pings, so a dead peer shows only in the protocols above.

## Choices where implementations differ

Read in go-mplex 0.7.0, libp2p-mplex 0.44.0 (rust) and @libp2p/mplex 12.0.44.

| Case | Here | go | rust | js |
|---|---|---|---|---|
| Nobody reads a stream | wait 5 s, then reset it | same | waits without end | resets at 4 MiB |
| Too many streams | reset the new one | the resource manager decides | reset, then closes the connection | resets, then closes the connection |
| Longest frame sent | 16 KiB | 4 KiB | 8 KiB | 1 MiB |

The name a stream is opened with is empty and that of the peer is ignored, as the spec says it carries no meaning.
