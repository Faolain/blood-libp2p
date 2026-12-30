# p2p.webrtc

libp2p's two WebRTC transports as a sans-I/O engine: `/webrtc-direct` to a server with a public address
(specs/webrtc/webrtc-direct.md), and `/webrtc` between two peers behind NATs (specs/webrtc/webrtc.md).
ICE comes from `p2p.ice`, DTLS 1.3 and 1.2 from OpenSSL, SCTP from `p2p.sctp`. One `Endpoint` stands behind one UDP
socket and both listens and dials on it.

```blood
let certificate = Certificate.generate(unix_s)?
let e = Endpoint.new(keypair, certificate, Config {}, seed, now_ns)?
let target = dial_target(address)          // .None: no address of ours
let conn = e.dial(Path { local, remote: target.remote }, target.certhashes, .Some(peer_id), now_ns)?
// Whatever happened, then:
while e.poll() is .Some(event) { ... }
while e.transmit(mut out) is .Some(path) { /* send `out` to path.remote */ }
// Sleep until e.deadline(), then e.tick(now_ns), or until a datagram, then:
e.receive(datagram, Path { local, remote }, now_ns)
```

A `/webrtc` connection begins as a call. The peers are connected over a relay, and one opens a stream of
`SIGNALING_PROTOCOL` to the other:

```blood
let t = call_target(address)                         // RELAY/p2p-circuit/webrtc/p2p/ID: t.relayed, t.peer
let conn = e.call(t.peer, [Base { socket: local, addr: own }], now_ns)?   // who opened the stream
let conn = e.answer(peer, [Base { socket: local, addr: own }], now_ns)?   // who got it. On failure reset it
e.signal(conn, mut rx, now_ns)?                      // what the stream brought
e.signals(conn, mut tx)                              // after Event.Signal: write this to the stream
e.signal_ended(conn, now_ns)                         // the peer closed or reset the stream
```

On `Connected` close the stream, on `Closed` reset it. Everything after that is as for any connection.

## When the path of a call dies

Both sides look for another pair of the addresses that they know, without the program's help. If there is none, or if one has got
new addresses, an ICE restart gives the call new names, passwords and candidates, while DTLS, SCTP and all streams go on:

```blood
// Config.restarts: true. After Event.Quiet, or whenever you know better, with a new signaling stream to the same peer:
e.restart(conn, here, now_ns)?                       // who opened that stream
e.take_restart(conn, peer, here, now_ns)?            // who got it. On failure reset it
```

`signal`, `signals` and `signal_ended` move the bytes as for a call, until `Restarted` or `RestartFailed`.

- **libp2p has no signaling for it**: its stream ends with the call, and js-libp2p takes the next one for a new call. The program
  needs a peer that it knows to take part. Browsers do. `names` tells which of several calls is meant.
- **`Quiet` comes** when no pair answers any more, 3 to 4 seconds after the path has died if data flows and up to 9 if not, and also when checks get through but nothing is
  confirmed for 5 seconds. Firefox 162 keeps to its first path, so when we move alone it goes on sending there. Chrome follows us.
- **The old path stays in use** until the new one works, and stays after a restart that fails. After one that works, nothing
  signed with the old passwords is answered or moves the call.
- **A restart keeps certificate, `mid` and the parts in DTLS.** Whatever says otherwise is refused. Only in an answer the part isn't
  looked at, because Firefox 162 names the wrong one and goes on in the right one.
- **Two restarts at once**: that of the greater peer ID goes on, as with two calls.
- **A peer may begin** five in a row and then one every 30 seconds.
- **Without `Config.restarts`** a call ends 30 seconds after its path has died, or 3 after its stream to a TURN server has broken, if no other
  pair works. With it, it lasts for `idle_timeout_ns` of silence, so that there is time for a restart.

## Rules for the caller

- **A call trusts the relayed connection.** `peer` must be the one whom that connection's own handshake
  has proven, not merely the one an address names. There is no Noise handshake afterwards: the peer's
  certificate must be the one named on the signaling stream, which no relay can change.
- **Private addresses are checked only with `Config.private_addrs`.** A stranger behind a relay could
  otherwise look for hosts in our network. Without it, two peers on one network may not find each other.
- **`here` is told to the peer**, so leave out what a stranger shouldn't know.
- **Over `/webrtc-direct`, `Connected` comes only after Noise.** The prologue ties it to both DTLS certificates, and the peer
  is the one dialed. Streams that come sooner are held back.
- **Streams work as in `p2p.quic`**, but without codes, and every call takes the time. A peer isn't told
  how many streams it may open: those above `max_streams` are closed.
- **Between two peers of this package, streams have credit** (`Config.credit`, 0 turns it off): one that
  isn't read stops its own sender after 256 KiB to 1 MiB, and nothing else. All others:
- **Read every stream at once, or reset it.** WebRTC has one window for the whole connection. When unread
  data has filled it, nothing arrives on any other stream, not even the answers to our own requests. We
  can still send. So take data out as `Readable` comes, limit it per stream in the application, and reset
  a stream that goes over. Don't stop reading a stream to wait for something on another one of the same
  connection, nor for a peer to read what we write (as an echo might). As a last resort, streams that
  nobody has read for `stall_timeout_ns` (10 s) are reset, the fullest first, while they hold half of the
  window. Other connections are never affected.
- **Keep the certificate** (`to_der`, `from_der`) for an address that outlives a restart: its hash is
  part of the address. The key is as secret as any TLS key. The certificate is valid for ten years.
- **`InboundFailed`** says a stranger's handshake failed. It is for logs and counters.
- **`Closed` is the last thing told of a connection.** What it had received can be read for one second more,
  since a peer's last data and its goodbye often come together. Nothing else works on it any more.
- **A socket shared with QUIC** works by `is_ours(datagram)`. With TURN servers ask `e.is_from_relay(path)` too, as
  what they pass on may begin like QUIC.

## Choices for calls

- **No STUN server unless configured.** js-libp2p asks four public ones by default. Without one, a peer
  behind a NAT gets through only to a peer that can be reached, unless the program knows how the NAT shows this very
  socket and says so with `Base.outside`. `p2p.swarm` does if the relay is reached over QUIC from the same socket.
- **A TURN server is a last resort**, and only if `Config.turn_servers` names one. Each call then has an address
  there from the start, as an agent would otherwise lose time, and uses it only if nothing direct works. All
  calls of a socket share one address, which is given back when the last call has ended or found another path. A
  server that fails is left alone for one to ten minutes. The server learns who talks to whom, but not what is said.
- **TURN over TCP and TLS** is for networks that let no UDP out. Such servers are asked only if none over UDP has
  answered within 500 ms, or at once if there are no others. Then all get a stream, and an address over TCP comes
  before one over TLS. When a stream breaks, the call that used it has three seconds to find another pair or be restarted, and the
  server may be asked again after two seconds.
- **Nothing but calls comes in over a TURN server.** `/webrtc-direct` isn't served there.
- **Checks have a price**, since a peer chooses where they go: 16 addresses for each call, in all 200 a
  second, and to one host 64 and then 5 a second. An answer pays its check back. Questions to STUN servers count too.
- **Strangers have few places**: two unfinished calls for each peer, and a quarter of `max_pending` in all.
- **Two peers calling each other at once** keep the call of the one with the greater ID, in byte order.
  The spec says nothing about this. The other call ends as `Busy`, or `answer` fails with `Calling`.
- **We offer `actpass` and answer `active`**, as browsers do, so whoever answers is the DTLS client.
- **The channel `init`** is opened and closed by the caller, as the spec says, and never shown.
- A peer's candidates count only when they hold an IP address and UDP. Browsers hide theirs behind
  `.local` names, but they check ours, and that is enough.

## Choices for `/webrtc-direct`, and for both

- **Both versions are served** on one port, told apart by the server's ufrag. We dial version 2, as the
  spec asks. Our name as a client is then the server's name again, so that a server which knows only
  version 1 (rust-libp2p 0.57) ends up with the right names too. `Config.version` can force 1.
- **DTLS 1.3 with X25519MLKEM768** with everybody who has it, 1.2 with the others, and nothing to configure.
  `Endpoint.dtls` tells what a connection uses. As a client we send a key for the hybrid only: a server that
  can choose, as Firefox does, may prefer plain X25519. One without the hybrid asks again, which takes another
  round trip. Certificates are still P-256, so this protects what is recorded today, not against forgery.
- **The server asks back**, although the spec wants an ICE Lite agent that sends no checks. DTLS 1.3's cookie needs the
  whole hello, and hybrid ones come in two datagrams, so a cookie would mean keeping something for anybody (RFC 9147 §5.1
  lets ICE do its work). With the answer to a stranger's check goes one of ours, whose number
  is an HMAC of the address and a secret. Whoever repeats it is there, for 15 s and one handshake. Until then
  nothing is kept, nothing is computed but HMACs, and at most three times as much is sent as came. A hello for 1.3 from
  anybody else is answered with another such check only, one for 1.2 with DTLS's own cookie as before.
- **Only a signed answer counts.** The client's password signs it, and a plain STUN server, which repeats the number of any request, has none.
- **The proof is of an address, not of a hello.** Until the client's own arrives, one round trip or so, somebody who knows its port and the
  moment can send a forged one in its place, and that dial fails.
- **Our check says that we are controlled** (RFC 8445 §7.1.1), as a server is, and a server doesn't answer a check that says so. A
  client never does, so another libp2p server, whose address somebody forged, doesn't prove it by accident.
- **A dialer's second check comes after 50 ms**, the usual time between checks. go-libp2p doesn't answer the first
  one from a socket whose last connection has just been closed.
- **A ClientHello may come in fragments**, as from all that offer post-quantum keys. Collecting starts only with a
  first fragment that has the cookie, or from an address that is proven: up
  to 8 KiB, for 5 s, one for each address, and counted as an unfinished handshake.
- **Frames are at most 4 KiB**, where the spec allows 16. go-libp2p 0.55 and rust-libp2p 0.57 can't read
  longer ones that arrive as one message.
- **A server waits up to 10 ms after the handshake** before it opens streams, unless the client opens one first. rust-libp2p 0.57
  otherwise loses a stream that comes just after the handshake, with webrtc-rs 0.17.5 too.
- **FIN_ACK waits** until we have finished writing too, or one second. rust-libp2p 0.57 doesn't know the
  flag and gives up the stream that brings it.
- **STOP_SENDING is answered with a FIN**, if ours hasn't gone yet. js-libp2p says it as soon as it has read
  enough, and keeps its stream until a FIN comes.
- Defaults: 1024 inbound connections, 256 unfinished ones and 16 for each IPv4 address or IPv6 /64 (not
  loopback), 256 streams, 1 MiB of unread data (with credit, 1 MiB a stream and 16 MiB a connection), idle timeout 30 s, a check every 5 s from the dialer.
- STUN answers don't keep a connection alive, because a server may answer checks for a connection it
  has forgotten, as ours does after a restart. After a quarter of the idle timeout without a word over
  DTLS, either side asks for one with an SCTP heartbeat.
- **An address belongs to whoever proves to be there.** A client's checks may come from several addresses, and
  the peer of a call may name some. Anybody can forge a source, so these are only claims: the owner of
  such an address can connect to us and we can dial it.
- A client keeps its connection when its address changes. DTLS proves the data from there, but not the address, or a
  client could have us send to somebody else. So we ask there for a number, in an SCTP heartbeat, and move
  once it has come back.
- Cookies, and the numbers of our checks, are good for one to two minutes: the secret changes every minute, and the one before still counts.
- Until Noise has proven the peer, it may fill 64 KiB, and then the whole window. SCTP's first message names the
  whole window all the same, because pion and usrsctp start their congestion control from that.
- A new handshake from the address of a live connection replaces it only after 8 s of silence.

## Driving it from p2p.swarm

For calls, the swarm has to:

- handle `SIGNALING_PROTOCOL` on relayed connections, open it there for a `/webrtc` address, and move
  bytes as shown above. `call_target` splits the address;
- give `answer` and `call` the authenticated peer of that connection;
- give them its own addresses as `Base`s. `0.0.0.0` is none, so a socket bound to it needs one for each
  interface, and `outside` for an address that is known by other means;
- advertise `call_address(relayed)` for each relay on which it has a slot;
- prefer the new connection to the relayed one for new streams, and need no DCUtR for that peer;
- take `private_addrs` from the same setting as its own dial policy, and STUN and TURN servers from its user;
- with TURN servers over TCP or TLS, open and close the streams that `poll_line` asks for, after every call that isn't
  a question. `line_receive` takes what comes, `line_transmit` gives what should go, best only when the stream has
  room, and `line_lost` tells that one couldn't be opened or broke. TLS and its certificates are the program's part;
- limit streams of the signaling protocol for each peer, and count calls among the dials.

`pkg/webrtc_peer/relay.blood` does most of this in small. For the engine itself:

`p2p.swarm` needs a service like its `Quic`, with a `NoWebRtc` layer that starts no engine. The layer
with this package belongs in the program, as `p2p.peerd` does it for QUIC. Then only programs that want
WebRTC link OpenSSL's DTLS. The calls map one to one, with these differences:

- `start` also takes the certificate, and there is a call for its hash: `listen_address` needs it, and
  the listening address is known only once the socket has a port.
- `dial` also takes the certificate hashes of the address.
- `open`, `write`, `read`, `close_write` and `reset` take `now`.
- There is no `punch`, no `room` and no fault code. `Reason` maps to the faults of QUIC: `Noise` with
  `PeerMismatch` is the peer mismatch.
- After any call that isn't a question, drain `poll` and `transmit` and ask for `deadline` again.
- Security and muxer are the transport's own, as for QUIC: nothing is negotiated.
- A listener may share the socket of `/quic-v1`: ask `is_ours` and `is_from_relay` first, and give the rest to QUIC.
- Advertise the address with `/certhash`. An observed address without one is of no use to others.

## Native code

`p2p_webrtc_shim.c` is ours. It gives OpenSSL one datagram at a time from memory, and holds no sockets.
It needs OpenSSL 3.0 or later: `openssl@4` from Homebrew on macOS, `/usr/local` on Linux. DTLS 1.3 came with 4.1;
built against an older one, everything goes on with 1.2.

## Known gaps

- Calls: without a TURN server, two NATs that take a new port for every destination can't be
  passed. No TCP, and no `.local` names.
- RESET ends both directions of a stream, though the spec's framing speaks only of the sender's. go, js and rust
  do the same, and send it only when they give up the whole stream.
- No path MTU discovery: datagrams have up to 1200 bytes.
- One connection for each pair of addresses, as DTLS packets carry no other name.
- rust-libp2p 0.57 goes on answering, heartbeats too, after it has closed a connection without a word.
  Only the application notices: a ping there gets no answer.
- OpenSSL's handshake timer runs on the real clock, and its randomness is its own.
