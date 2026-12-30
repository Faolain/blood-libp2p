# p2p.mss

multistream-select 1.0 as a sans-I/O state machine (specs/connections/README.md, "Protocol
Negotiation"). Call `start` once, then `step` whenever bytes arrive, until it returns the agreed
protocol. What is left in `rx` then belongs to that protocol.

- **0-RTT:** `Dialer.start` sends the header and first proposal together. With one protocol, its own
  data may follow in the same `tx` at once.
- **Limits:** messages up to 1024 bytes, as in go (multistream.go:291) and js. rust reads up to
  16383 (length_delimited.rs:32). A listener gives up after 1024 refused
  proposals or 4 `ls` requests. The caller supplies the timeout.
- **Names** match exactly. An empty or overlong name, one with a newline, or `na`, `ls` and the header
  itself fails `BadName`.
- A failed negotiation stays failed: close the stream.

## Known gaps

- The simultaneous-open extension (specs/connections/simopen.md) isn't implemented.
- The dialer never sends `ls`.
- No match functions for listeners, only exact names.
