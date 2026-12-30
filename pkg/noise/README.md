# p2p.noise

The libp2p secure channel `/noise`: `Noise_XX_25519_ChaChaPoly_SHA256` with a signed libp2p identity.
Sans-I/O, on `std.crypto`. Follows [specs/noise](https://github.com/libp2p/specs/tree/master/noise)
and the [inlined muxer negotiation](https://github.com/libp2p/specs/blob/master/connections/inlined-muxer-negotiation.md).

- `Channel` is the whole protocol: 2-byte framing, identity payload, `expect` check, early muxer choice, `seal` and `open`.
- `Channel.with_options` adds a prologue and WebTransport certificate hashes.
- `Handshake`, `SymmetricState` and `CipherState` are the bare Noise objects, with any prologue.

## With ML-KEM-768: a draft

`Options.hybrid` runs `Noise_XXhfs_25519+MLKEM768_ChaChaPoly_SHA256` instead, so that someone who records the traffic can't read it later with
a quantum computer. It follows [specs PR 727](https://github.com/libp2p/specs/pull/727), a working draft that no released go, rust or js has. The
protocol ID `HYBRID_PROTOCOL_ID` isn't settled and may change, and then older peers no longer find each other by it. So it is off unless asked for.

- In a node, put `p2p.noise.HYBRID_PROTOCOL_ID` first in `Config.security`. Nothing protects that choice from an attacker on the line, who can make
  both sides settle for `/noise`. To rule that out, leave `/noise` out of the list.
- Message 1 carries no payload, in either direction. Anything after its two keys is refused.
- It adds 1,184 bytes to message 1 and 1,104 to message 2. Identities are still signed classically.
- WebRTC, WebTransport and QUIC don't use it, as they encrypt by themselves. A web page asks for it with [`noiseHFS()`](../../web/README.md#against-quantum-computers).
- [p2p.mlkem](../mlkem/README.md) is unaudited.

## Rules it keeps

- One failure ends the channel: keys are wiped and every later call fails `BadState`.
- The plain handshake drops message 1's payload unread, because nothing authenticates it.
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
