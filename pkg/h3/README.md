# p2p.h3

The part of HTTP/3 ([RFC 9114](https://www.rfc-editor.org/rfc/rfc9114)) that one libp2p WebTransport session
needs, for clients and servers. Sans-I/O, on `std` only. A port of `h3` from blood-net, much reduced; see
`LICENSE-THIRD-PARTY`.

`Conn` owns no streams. The caller opens the QUIC streams, reads as much from each as `want` says, and does
what `poll` says. Once a stream turns out to belong to the session, `Event.Stream` hands it over and `Conn`
never touches it again, so the application's data doesn't pass through here.

## Rules it keeps

- On a stream that may yet be handed over, `want` never asks for a byte past the current item. What `want`
  doesn't ask for stays in QUIC, whose windows then hold the peer back.
- A connection holds at most 4 field sections of 8 KiB, one control frame and one capsule of 1 KiB each,
  and 16 streams that wait for their session. Unknown frames, capsules and bodies are dropped as they come.
- Whatever is allowed but of no use to libp2p, such as unknown frames, ordinary requests or streams of no
  session, is put up with 256 times. After that the connection ends with H3_EXCESSIVE_LOAD.
  The same goes for 1024 DATA frames and capsules in an open session, a number that starts anew with each
  stream of the peer's. Of these only the one capsule that closes the session is of use, but the drafts have
  others. go, Chrome and Firefox send none of them to a peer that sets no limits.
- We offer no QPACK table, so a peer that tries to fill one ends the connection. We don't open the two
  QPACK streams at all, which RFC 9204 §4.2 allows.
- A server reads no request before the client's settings are there.
- One session per connection. When it is over, so is the connection: the caller closes it.
- A datagram (RFC 9297) names its session by a quarter of the stream's number. Up to 16 of them, 16 KiB in all, wait for
  a session that may yet open. Others of no session are dropped without a count, because they leave nothing behind. One
  whose number is cut short or too large ends the connection with H3_DATAGRAM_ERROR.

## Which draft

Settings of drafts 2, 7, 13 and 15 are all sent, because peers look for different ones. A client asks for
`webtransport-h3` if the server speaks draft 15, else for `webtransport` as in draft 2. A server takes both.
Limits on a session's streams and data count only if both sides set them (draft-15 §5.1). We set none and
ignore the peer's, so QUIC's own limits are the only ones. With one session per connection nothing is lost, and
a deadlock is avoided: a peer raises such a limit on the session's stream, which can't get through once data
that we don't read, because our own writes wait for that limit, has filled the connection's window.

## Gaps

- No DATAGRAM capsules, unidirectional WebTransport streams, pushes, priorities, or ordinary HTTP requests: a
  server answers those with 405.
- GOAWAY is checked but not acted on.
- Header fields are sent without Huffman coding.
