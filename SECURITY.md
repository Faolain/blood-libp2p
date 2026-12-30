# Security

**Please don't open a public issue for a security problem.** Use *Security → Report a vulnerability* on this repository's GitHub page; only the maintainers see it.

Say which version or commit, what an attacker can do, and how to show it. A small test or program helps most.

The newest commit on `main` is the only one that gets fixes; there are no releases yet.

What we want to hear about above all: a peer that passes for another one, anything that a remote peer can send to crash a node or make its memory grow without end,
a way around `block`, `allow_only`, private networks or the rules for which addresses are dialed, and faults in the C code (`pkg/quic`, `pkg/webrtc`, `pkg/secp_native`).

A fault in go-libp2p, rust-libp2p, js-libp2p, ngtcp2 or OpenSSL belongs to that project, privately as well.
