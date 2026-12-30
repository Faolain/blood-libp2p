# p2p.webrtc_peer

A test program for `p2p.webrtc`: one UDP socket and one thread. Options and JSON lines are those of
interop/README.md, for `--transport webrtc-direct` and `webrtc`. For the latter, a node of `p2p.swarm` holds the
relayed connections and carries the signaling (`relay.blood`); the UDP socket stays outside of it.

- `--do ping`: `/ipfs/ping/1.0.0` on one stream, `--count` times.
- `--do echo`: `--count` streams one after another. Each sends `--bytes` random bytes, closes its
  writing half and compares what comes back. `--do slow-echo` has the answer sent 2.5 s later, which
  shows whether the half-closed stream lasts.
- `--every MS`: a pause between rounds, for idle connections.
- `--version 1|2`: the connection flow a dialer uses. A listener takes both.

- `--transport webrtc`: a listener takes a slot at `--relay ADDR` and prints its `/webrtc` address, which is
  a dialer's `--peer`. `--listen /ip4/IP/udp/PORT` is the own address of either side, `--stun IP:PORT` a STUN
  server, `--turn USER:PASSWORD@IP:PORT` a TURN server, and `--private 1` allows checks of private addresses.

- `--transport bare`: a call without libp2p around it, whose signaling a script carries, for restarts with browsers. Commands come on
  standard input (`bare.blood` lists them). Both sides send numbers at `--rate` bytes a second and check what they get.

The listener serves ping, echo and slow-echo.
