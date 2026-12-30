# p2p.secp_native

secp256k1 ECDSA signing by bitcoin-core's libsecp256k1, for keys worth more care than `p2p.peer`'s own
signer can promise. libsecp256k1 is written, and tested upstream, to be constant-time in the secret key
and nonce, and its context is blinded with the seed you open it with.

```blood
provide { p2p.secp_native.Native } {
    let ctx = p2p.secp_native.Context.open(random_seed)?
    defer ctx.close()
    let sig = ctx.sign(secret, message)?    // DER, low s: the bytes p2p.peer would give
}
```

A dependent needs `Dep { name: "p2p.secp_native", allow_ffi: true }`. Nothing else in the workspace
depends on it.

It binds the C functions itself because Anomaly's `secp256k1` package leaves out signing. Its tests
hold `p2p.peer`'s pure-Blood code and the C library to the same answers over seeded random keys,
messages, signatures, high `s` values, and damaged DER and public keys.

## Building

- macOS: `brew install secp256k1`, then build with `LIBRARY_PATH=/opt/homebrew/lib`. A Blood manifest
  may not name a library directory outside its package.
- Debian and Ubuntu: `apt install libsecp256k1-dev`.

## Know before use

- The caller supplies the seed and wipes its own copy of the secret. Results of a signing call are
  public, so nothing else here is wiped.
- `Context.verify` also reads hybrid public keys (`0x06`, `0x07`), which `p2p.peer` refuses.
- The library is whatever version the system links.
