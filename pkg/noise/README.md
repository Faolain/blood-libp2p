# p2p.noise

The libp2p secure channel `/noise`: `Noise_XX_25519_ChaChaPoly_SHA256` with a signed libp2p identity.
Sans-I/O, on `std.crypto`. Follows [specs/noise](https://github.com/libp2p/specs/tree/master/noise)
and the [inlined muxer negotiation](https://github.com/libp2p/specs/blob/master/connections/inlined-muxer-negotiation.md).

- `Channel` is the whole protocol: 2-byte framing, identity payload, `expect` check, early muxer choice, `seal` and `open`.
- `Channel.with_options` adds a prologue and WebTransport certificate hashes.
- `Handshake`, `SymmetricState` and `CipherState` are the bare Noise objects, with any prologue.

## Rules it keeps

- One failure ends the channel: keys are wiped and every later call fails `BadState`.
- Message 1's payload is dropped unread, because nothing authenticates it.
- The dialer checks the listener's identity, muxers and certificate hashes before it sends its own identity.
- Peer, key, muxer and hashes are visible only after the handshake is done.
- A muxer list from both sides with nothing in common is a failure; a missing list leaves it to multistream-select.
- More than 100 muxers in a list are ignored, as in go-libp2p.

## Know before use

- `seed` must be fresh random bytes for every connection. A repeated seed repeats every key.
- Call `close` when a connection ends. Dropping a `Channel` doesn't wipe it.
- `std.crypto` is unaudited, and copies in registers or moved stack slots may outlive a wipe.
- `caps: [.Fs]` is only what `p2p.peer` passes on. Nothing here opens a file.

## Gaps

- The XX transcript vectors are self-generated: a second derivation in the tests must agree with the code.
  The published cacophony and snow vectors aren't in the reference repositories.
- Not run against another implementation here; that is `interop`'s job.
