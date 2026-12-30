# p2p.pnet

Private networks: every byte of a connection encrypted with XSalsa20 under a pre-shared key.
Sans-I/O. Follows [specs/pnet](https://github.com/libp2p/specs/blob/master/pnet/Private-Networks-PSK-V1.md).

- `Psk.parse` reads a `swarm.key` file in base16, base64 or binary; `to_key_file` writes base16.
- `Psk.fingerprint` is the one go-libp2p and rust-libp2p print, safe to log.
- `Channel` swaps nonces (`start`, `handshake`), then `seal` and `open` carry bytes with no framing.

## Know before use

- It goes under the security handshake, before multistream-select.
- Don't wait for `handshake` before calling `seal`: go-libp2p sends its nonce only with its first write.
- There is no integrity and no error for a wrong key: the layer above just reads noise.
- `seed` must be fresh random bytes for every connection. A repeated nonce repeats the keystream.
- XSalsa20 is written here because `std.crypto` lacks it. It is unaudited and scalar, not tuned for speed.
- Our own nonce coming back is refused as `ReflectedNonce`.
- Call `close` when a connection ends.

## Gaps

- `LIBP2P_FORCE_PNET` belongs to whoever reads the environment, not to this package.
- Not run against another implementation here.
