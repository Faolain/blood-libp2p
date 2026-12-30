# p2p.ws

A WebSocket ([RFC 6455](https://www.rfc-editor.org/rfc/rfc6455)) as a byte stream, for multiaddrs that
end in `/ws` ([specs/websockets](https://github.com/libp2p/specs/tree/master/websockets)). Sans-I/O, on
`std` and `p2p.multi`. It sits between the socket (or TLS) and the libp2p security handshake, which does all the
authentication and encryption.

- `Channel` has the shape of the secure channels, but `open` also takes `tx`, because pings and the
  peer's Close need answers.
- `Config.for_addr` gives the `Host` a dialer asks for.
- Data is a byte stream in binary messages. Message boundaries mean nothing, and data is passed on as
  it arrives, before its frame has ended.

## Rules it keeps

- One failure ends the channel: every later call fails `BadState`. What is in `tx` then (an HTTP error,
  or a Close with a status) is worth one try at sending.
- `open` leaves at most 130 bytes in `rx`: part of a header, or of one control frame.
- Heads are at most 16 KiB with 100 fields, frames 16 MiB, and one `open` takes at most 256 control
  frames. However many pings come at once, only the last is answered.
- Reserved bits, unknown opcodes, wrong masking, misplaced fragments, lengths not in their shortest form,
  and Close statuses that may not be sent are all refused.
- Text messages are refused with status 1003.

## Know before use

- `seed` must be fresh random bytes for every connection, or masking keys repeat.
- The caller sets the time limits, on the handshake and on waiting for the answer to a Close.
- After a Close from the peer, `is_closed` is true: send `tx` and close the connection. The end of the
  TCP stream without a Close is for the caller to notice.
- A listener accepts any path, host and `Origin`.

## Gaps

- No compression, subprotocols, redirects or HTTP/2, and no other HTTP content on the same port.
- `/http-path` after `/ws` isn't understood, because `p2p.multi` doesn't class such an address as WebSocket.
- It sends no pings of its own.
- Not run against another implementation here; that is `interop`'s job.
