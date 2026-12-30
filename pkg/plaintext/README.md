# p2p.plaintext

`/plaintext/2.0.0` (specs/plaintext/README.md): both sides say who they are, and nothing proves it. **There is no encryption, and anybody can claim to be any
peer.** It is for tests, for instance to read the traffic of a node with a network monitor.

```blood
let how = p2p.plaintext.no_encryption_no_identity()
let n = Node.new(Config { key, insecure: .Some(how) }, seed)?
```

It can't come on by accident:

- Only that function makes a value of `Insecure`, and `Config.insecure` takes nothing else. The protocol's name in `Config.security` does nothing. A program
  that doesn't call the function doesn't contain the name, so it can't agree on this with anybody.
- With it, a node offers nothing else over TCP and WebSocket, so nobody in the middle can talk two nodes with real security down to this. QUIC, WebTransport and
  WebRTC keep their own security.
- A private network refuses it, and so do connections through a relay, where the relay would be the one in the middle.
- Block lists, allow lists and gates still apply, but to the ID that a peer claims. Only those that go by IP address mean something here.
- `Connection.security` says `/plaintext/2.0.0`. The peer ID there is only what the peer claims.

If we dialed a peer by its ID, the claim must match. An `Exchange` is limited to 4096 bytes, which has room for every type of key; rust takes 100, so with it only
Ed25519 and secp256k1 keys work.
