# p2p.multi

The self-describing formats every other package builds on. Pure functions, no services, only `std`.

| File | Contents |
|---|---|
| `varint.blood` | unsigned varints (minimal, at most 9 bytes when reading) and length-prefixed frames |
| `base.blood` | multibase: base16, base32, base32hex, base36, base58btc, base64, base64url |
| `base_rare.blood` | base2, base8, base10, z-base-32, base58flickr and base256emoji, which browsers do without |
| `multihash.blood` | identity, sha2-256, sha2-512; any other code is carried but not computed |
| `cid.blood` | CID versions 0 and 1 |
| `addr.blood`, `addr_value.blood` | multiaddr text and binary, and the protocol table |
| `addr_route.blood` | what a dialer asks: host, port, peer, relay, transport |
| `prng.blood` | the ChaCha20 keystream of a 32-byte seed |

## Rules worth knowing

- `Part.value` is the wire value without its length prefix. A peer ID is its raw multihash.
- A `Multiaddr` is always valid. Its bytes are the canonical form, so equality is byte equality.
- Text comes out as go-multiaddr writes it: base58btc peer IDs, base64url certhashes, RFC 5952
  IPv6 with a dotted tail for IPv4-mapped addresses. `/ipfs/` is read and written back as `/p2p/`.
- `peer_id_bytes` answers only when the address ends in `/p2p`, so a relay's own address ending in
  `/p2p-circuit` never passes for the target.
- `take_frame` shifts the buffer on every call. Use `peek_frame` to walk many small frames.
- `Prng` is as secret as its seed. Do not reuse a seed for two purposes; draw a `next_seed`.

## Protocol codes

Checked against the raw protocols.csv on 2026-12-24.

- `plaintextv2` (7367777) is only in go-multiaddr, not in the table.
- `memory` (777) is variable-length in the table. go-multiaddr and rust-multiaddr use a fixed
  8-byte big-endian integer without a length, and this package does the same.
- `unix` text is one percent-encoded segment, as `protocols/unix.md` in multiformats/multiaddr says:
  `/unix/%2Fdir%2Ffile.socket`. go-multiaddr writes `/unix/dir/file.socket`, which is refused here.
  Both give an absolute path the same bytes.

## Limits and gaps

- An unknown protocol code or name is an error for the whole address, as in go-multiaddr.
- Stricter than go-multiaddr: DNS names and zones have to be UTF-8, an identity `p2p` value
  stops at 42 bytes, as in `p2p.peer`, an address read from bytes or text stops at 1024 bytes, and encodings with stray trailing bits are refused
  (except in `garlic32`, where they are dropped).
- `http-path` follows RFC 3986: `+` is a plus sign. go-multiaddr reads a bare `+` as a space, so
  this package always writes `%2B` and `%20`, which both sides read alike.
- Base58 and base36 are quadratic, so decoding stops at 8192 characters.
- `p2p-webrtc-star`, `p2p-websocket-star`, `p2p-stardust` and `ech` are read and written, so that such an address can be kept and passed
  on. Nothing here dials them. The build for browsers doesn't know them.
- Not supported: base45 and proquint, which none of go, rust and js has.
- `put_uvarint` writes ten bytes for a value of 2^63 or more, which `read_uvarint` refuses.
