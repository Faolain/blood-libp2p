# p2p.homepunch

A program that tells two people whether their networks can be joined directly, over QUIC, TCP and WebRTC, with a relay
only to arrange it. How to use it: [interop/homepunch](../../interop/homepunch/README.md).

- `relay.blood`: the machine in the middle. A relay, a second node that sees and knocks (AutoNAT), and a STUN server.
- `nat.blood`: what kind of router we are behind, from where these two see one port of ours.
- `talk.blood`: the two programs agree on what to try, in lines of plain words over a relayed connection.
- `trial.blood`: one attempt, with a new node, key and port on both sides. It counts only if 1 MB went there and back
  over the direct connection. The relay cuts a connection off at 128 KiB, so that can't have been relayed.

Gaps: IPv6 is used if both have it, but the kind of router is found out for IPv4 only. Whether a router keeps one port
for all partners is judged from two ports of one machine, so a router that goes by IP address alone looks easy.
