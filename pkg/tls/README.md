# p2p.tls

The libp2p TLS 1.3 handshake (`/tls/1.0.0`) and its record layer, for TCP. Pure Blood; it does no
I/O. The caller passes in bytes, a fresh random seed per connection, and the time.

`Channel` is the connection. `Channel.open` cannot send, so call `Channel.flush` after it, also
when it fails: that sends KeyUpdate answers and alerts.

`Identity.generate`, `Identity.cert_der`, `Identity.key_pkcs8` and `verify_peer_certificate` serve
a transport whose own TLS library runs the handshake, such as QUIC. That library must require
exactly one peer certificate and check its CertificateVerify. The caller compares the peer ID.

## Covers

- Certificates as specs/tls/tls.md defines them: made with a P-256 key, and strictly checked.
- X25519MLKEM768 (RFC 10024), X25519 and P-256, best first, from `Options.groups`. A dialer sends shares for the first two at
  once, which makes its hello some 1,500 bytes long. A listener asks a dialer that has the first but sent no share for it to send one.
- HelloRetryRequest, the three AES-GCM and ChaCha20 suites, mutual
  authentication, KeyUpdate, alerts and close_notify.
- Resuming a session (RFC 8446 sections 2.2 and 4.6.1), if `Options.resume` is set: see `resume.blood`. The listener's `Tickets` make and redeem
  tickets, the dialer's `Sessions` keep them. Each is good once, for an hour at most, for one transport, peer and set of protocols, and
  always with a new key exchange. The peer is the one whose certificate was checked when the session began, a day ago at most, and that
  certificate must still be good. `Peer.to_memory` and `resumed_peer` serve transports with a TLS library of their own.
- Early muxer negotiation by ALPN. Without a common muxer, `muxer` is `None`.

TLS primitives (key schedule functions, signatures, DER reading, record framing) come from
Anomaly's `tls`. The handshake is written here because that package's client has no client
certificates and its certificate parser refuses a critical libp2p extension.

## Leaves out

- 0-RTT and post-handshake authentication.
- Certificates with P-521, Ed448 or `id-RSASSA-PSS` keys.
- Server names: none is sent, as in go-libp2p.

## Tests

`hostile_tests.blood` changes every byte of every kind of certificate and handshake message to every
other value. By default the changes that cost a signature check get nine values, not 255. Set
`T_FULL_SWEEP` there and pass `--timeout 900` for all of them.

`interop_tests.blood` holds certificates from go, rust and js with the verdict expected here.

## Known gaps

- Live handshakes with go-, rust- and js-libp2p are not tested here. Certificates they made are.
- `[.X25519MLKEM768]` alone refuses peers without it; the default doesn't. Certificates and signatures are classical.
- Not audited, ML-KEM ([p2p.mlkem](../mlkem/README.md)) least of all. Constant-time behaviour is that of `std.crypto` and Anomaly's `tls`.
- `Channel` and `Identity` hold secrets in ordinary memory and are not zeroed when dropped. Use
  `Channel.wipe`, `Identity.wipe`, `Tickets.wipe` and `Sessions.forget`. A key for tickets that is out of date goes with the next new one.
- A dialer accepts a server that does not ask for its certificate, and is then not known to it.
