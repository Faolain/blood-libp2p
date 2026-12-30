# p2p.peer

libp2p identity: keys, peer IDs, signed envelopes and peer records, following `specs/peer-ids`,
RFC 0002 and RFC 0003.

```blood
let key = p2p.peer.Keypair.ed25519(seed)
let id = key.peer_id()                                  // "$id" is 12D3KooW...
let sig = key.sign(message)?
assert key.public_key().verify(message, sig)

let raw = p2p.peer.PeerRecord { peer: id, seq, addrs }.seal(key)?.to_bytes()
let record = p2p.peer.PeerRecord.open(raw)?             // signature, domain, type and peer all checked
```

> Unaudited, on top of `std.crypto` and `tls`, which are early pre-alpha and unaudited too.

## Keys

| Type | Public key read | Private key read | Signature |
|---|---|---|---|
| Ed25519 | 32 bytes | 64 bytes, or the old 96 | RFC 8032 |
| secp256k1 | 33 bytes, or 65 uncompressed | 32 bytes | ECDSA, SHA-256, RFC 6979, DER, low `s` |
| ECDSA | PKIX; P-256, P-384 or P-521 | SEC 1 `ECPrivateKey` | ECDSA, SHA-256, RFC 6979, DER |
| RSA | PKIX, 2048 to 8192 bits, 65537 <= e < 2^33 | PKCS#1, 2048 to 8192 bits | PKCS#1 v1.5, SHA-256 |

- **One encoding per key.** A key message must be deterministic, as the spec asks of encoders: both
  fields, in order, minimal, nothing else. go, rust and js also read sloppier messages and normalise
  them, though none writes one. An uncompressed secp256k1 key is normalised to its compressed form.
- **High `s`.** A secp256k1 signature with a high `s` is refused, as BIP 62
  has it. The ECDSA curves have no such rule. For ECDSA the DER must be strict.
- **P-384 and P-521** are read by go-libp2p; rust-libp2p and js-libp2p can't connect to such a peer. Take one only for an identity that
  exists already. The signature is over SHA-256 on every curve, as go has it. go also reads P-224, which nothing else does: refused here.
- **Browsers** get none of what is new here: P-384, P-521, and private RSA keys over 4096 bits are left out of that build.
- **Making an RSA key**: `Keypair.generate_rsa(bits, seed)` takes 0.2 s for 2048 bits, 1 to 2 s for 4096 and about 10 s for 8192, and blocks
  meanwhile. For a new identity use Ed25519.
- **RSA import** proves both primes probable, which is slow in a dev build.
- **Two kinds of peer record.** RFC 0003 names the domain `libp2p-routing-state`, and rust-libp2p signs
  with it in identify and rendezvous. go-libp2p and js-libp2p use `libp2p-peer-record` and the codec
  0x0301. `PeerRecord.open` reads both; `seal` writes the second and `seal_rfc` the first. `open_rfc` reads
  only the first, and only if every address in it parses, as rust-libp2p does.
- **Envelopes and records** may carry unknown fields in any order, because those formats can grow. A
  record skips addresses it cannot parse, as go-libp2p does, and is refused above 1024 addresses.

## Secrets

`Show` on a `Keypair` prints the peer ID and never the secret. `Keypair.zeroize` wipes one copy;
it cannot sign afterwards. Nothing wipes a pair that is just dropped, and each clone and `to_proto` result is another copy.

What to know about side channels:

- **secp256k1, P-521 and RSA signing are this package's own code.** They are written without secret-dependent
  branches, bounds or addresses: fixed window counts, whole-table reads, masks through
  `std.crypto`. That is by construction only. No timing measurement or check of the generated
  machine code has been done.
- **Partly wiped.** Scalars, nonces, primes, exponents and RSA scratch are wiped. secp256k1 and P-521 field
  temporaries, and copies the compiler makes in registers or on the stack, are not.
- **No blinding.** `sign` takes no randomness, so neither scheme is blinded. Power and
  electromagnetic attacks are out of scope. An RSA signature is checked before it is returned,
  so a fault cannot give away a factor.
- **RFC 6979 retries.** A nonce candidate outside 1..n is thrown away visibly. It happens once in 2^128
  signatures and says nothing about the nonce used.
- **Ed25519, P-256 and P-384 signing** rely on what `std.crypto` and `tls` promise.
- **RSA key generation** isn't constant-time: the search shows how many candidates it threw away, and dividing by small numbers takes a time
  that depends on them. Make a key where nobody can measure it.
- **Verification** is variable-time, on public data. The dearest signature a stranger can have checked is one on P-521: 1.3 ms, against 0.4 for
  secp256k1, 0.5 for RSA with 8192 bits and 0.07 for P-256.

`p2p.secp_native` signs with libsecp256k1 instead. Use it for a secp256k1 key worth protecting.

## Checked against

The vectors in `specs/peer-ids`, fixtures from go-libp2p and js-libp2p, and the keys, IDs, signatures and
envelopes in `interop/vectors` that go, rust and js made and judged. P-384 and P-521: RFC 6979, Wycheproof
(`wycheproof_tests.blood`) and keys and signatures of go-libp2p. RSA over 4096 bits: OpenSSL.

The exhaustive tests in `hostile_tests.blood` are slow on a busy machine in a dev build: pass
`--timeout 500` there.

## Left out

- ECDSA on P-224, which only go-libp2p reads.
- Public RSA exponents below 65537.
- RFC 0002 allows an empty domain; this package refuses it, as go-libp2p does.

## Dependents

`tls` declares `.Fs` for its system trust store, so the `Dep` here grants it. Nothing in this package
reads a file.
