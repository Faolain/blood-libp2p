# p2p.mlkem

ML-KEM-768 (NIST FIPS 203) in pure Blood, for the hybrid key exchanges of `p2p.tls` and `p2p.noise`. It
needs nothing native, so it works wherever Blood does.

**Unaudited.** It is a port of a draft that Anomaly has not merged: `std/crypto/mlkem768.blood` in
[pull request 2605](https://github.com/anomalyco/blood/pull/2605) at commit `d6a9bd9`, under the MIT licence in
`LICENSE.anomaly`. The head of `mlkem768.blood` lists our changes. Names are theirs, so that this package can
go once `std.crypto` has them.

## Know before use

- Randomness is a parameter: 64 fresh secret bytes for a key pair, 32 for each encapsulation. FIPS 203 wants them
  drawn inside the module, by an approved generator. Our callers derive them with HKDF from the seed of the connection.
- A changed ciphertext is no failure: the secret is then another one, as FIPS 203 demands. What is encrypted next tells.
- `mlkem768_decaps` and the checks of keys refuse wrong lengths.

## Constant time

Nothing branches on a secret, looks it up in a table or divides it. That was looked for in what the compilers made of it, each time in key
generation, encapsulation and decapsulation, with ciphertexts that fit and others:

- **x86-64:** Valgrind followed the secrets (`interop/mlkem/check.py taint`) and found one such branch: whether a decapsulation key given to `from_bytes`
  is well formed. The handshakes don't call that. In key generation it also names the sampling of the matrix, whose seed is public.
- **WebAssembly, the file that pages load:** an interpreter followed the secrets (`web/test/secrets.mjs`, on each run of the browser tests). It found one branch,
  which every handshake took: giving out the public key first checked that the secret one wasn't all zeros. That is gone. It counts `select` as a branch too,
  as engines may make one of it.
- **arm64 Linux:** the same instructions and the same addresses for 50 secrets each, in an emulator (`interop/mlkem/check.py trace`), and no division.

What that can't promise:

- **In a browser nothing is certain.** The engine compiles the file once more, with rules of its own, and WebAssembly has no way to ask for constant time. We know of
  nothing in our code that would tempt it, but it may do otherwise in any version, and other code of a page can measure time.
- A program that Apple's or a newer compiler builds may differ from those above. arm64 on a Mac wasn't looked at by itself.
- Processors may take longer to multiply some numbers, as small 32-bit ones do.
- Nothing is known about power or radiation, nor that no copy of a secret stays in a register or on the stack after it has been wiped. A page's JavaScript
  and the engine may keep copies as well.

## Cost

Between two nodes on one machine (4 virtual CPUs, x86-64), median time from the dial until streams can open, and the bytes that both sides sent until
the first pong: `interop/mlkem/cost.py`.

| | Classical | With ML-KEM-768 |
|---|---|---|
| TLS | 0.69 ms, 2,920 bytes | 0.97 ms, 5,229 bytes |
| Noise | 0.47 ms, 1,691 bytes | 0.76 ms, 4,053 bytes |

## Tests

`vector_tests.blood` has NIST's ACVP vectors: all 25 for keys, and a few of the others, which are long. `interop/mlkem/check.py` runs all of
them, Wycheproof's, and random keys against OpenSSL in both directions, with a build for this machine, for WebAssembly or for arm64.
