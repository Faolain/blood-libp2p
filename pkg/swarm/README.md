# p2p.swarm

The node: listens, dials, upgrades connections, runs streams and the protocols every node speaks.

`Node` is one single-threaded reactor, which can have [other CPUs help](#several-cpus). `Node.poll` waits for sockets and timers and answers one
`Event`; everything else only queues work, so a node makes progress only while it is polled. A
program provides `HostSockets` next to the usual `std.sys` layers, and a layer for `Quic`. A function that polls
needs the bundle `NodeIo`, which names them all.

The engines of QUIC, WebTransport and WebRTC are native code, so they aren't in here. This package has the sockets, timers
and limits, and asks for the rest through the service `Quic`. The layer `QuicEngines` of `p2p.engines` answers it with
`p2p.quic`, `p2p.webtransport` and `p2p.webrtc`; with `NoQuic` nothing native is linked, and none can be used.

Covers TCP, WebSockets with and without TLS (`/ws`, `/wss`), QUIC, WebTransport and WebRTC over IPv4 and IPv6, names in addresses, Noise and TLS, yamux with early muxer negotiation, mplex if `Config.muxers` names it, dialing several addresses
of a peer with staggered attempts, identify, inbound identify push, ping, perf (off unless
`Config.serve_perf` is set), streams for the application, a time limit on every stage, idle close and
an orderly shutdown.

`Node.listen` and `Node.dial` don't take `/unix` and `/memory` addresses. `Node.attach` takes any connected, non-blocking stream socket, so two nodes can meet over a
unix socket (`std.sys.Unix.listen`, `accept` and `connect`), or within one process over the two ends of `std.sys.Unix.pair_nonblocking`. The address given with it is only a label, such
as `/unix/%2Frun%2Fnode.sock`.

## Limits of a node

`Limits` bounds connections, upgrades, dials, streams and buffers. A connection over a limit is
closed as soon as it is accepted, and a stream over one is reset. Streams of ours that the peer has no
room for wait until it has, for as long as `Config.stream_timeout_ns`.

When dials of ours wait for a place among the connections, those that have been idle longest close, and at least three
seconds, until an eighth is free. A peer that connects to us gets no place that way.

Once `Limits.backlog` bytes wait to be sent on a connection, its streams give it no more until the
peer takes them. It is read on until answers to what came, such as acknowledgements, have added two
`Limits.stream_buffer`: two nodes that both send much must not wait for each other to read. A
connection that fails, stalls or misbehaves is closed alone.

One IPv4 address, or one IPv6 /64, gets at most `per_ip` inbound connections and `upgrading_per_ip`
unfinished ones. Loopback is exempt unless `limit_loopback` is set. Hosts behind one NAT share an
address, so a public server for many of them needs a higher `per_ip`.

Data that waits to be read or sent counts against `conn_memory` and `memory`. Over the first, the
connection's largest stream is reset. Over the second, the peer that holds the most pays, all its
connections taken together: its largest stream is reset, or the connection closed if no stream holds
anything. The receive windows of a whole connection leave room for more than that, so streams that nobody reads
don't hold up the others. A stream of ours over QUIC waits, instead of queueing more, once its connection holds a quarter of
`conn_memory` that the peer has yet to take. A connection that is still more than 2 MiB over its limit once all its
streams are reset is closed; what we send doesn't count for that. What a peer says of itself in identify, up to
80 KB, counts as well. Between counts, each made after
256 KiB of new data or every 10 ms on QUIC, the books show at least what TCP connections hold.

Only the data itself counts, so buffers don't stay when they are empty: large ones go after the stream's turn, the others
within ten seconds, and a closed connection leaves nothing in its place. `Node.counts` says how many of everything
the node keeps; a number that goes on growing while peers come and go is a leak. `p2p.soak` watches it for hours.

UDP sockets ask for 7 MiB of buffer each way. Linux grants at most `net.core.rmem_max` and
`net.core.wmem_max`, so raise those for fast transfers over QUIC. On Linux, datagrams of one size for one
receiver go out many in a call (UDP segmentation offload), and those that arrive that way are taken many in a call
(receive offload). If the socket refuses an option, or a device refuses to send that way, they go one by one. The
two take up to 64 KB of buffer each for every UDP socket, of which only what was used is real memory.

Unfinished QUIC handshakes are limited by the engine: `upgrading_per_ip` goes for each UDP socket, and
half of it is kept for clients that proved their address with a Retry.

A listener that can't accept for lack of file descriptors rests for 200 ms at a time.

## Who may connect

```
n.block(Who.parse("203.0.113.0/24")?)     // a peer ID, an address or a subnet
n.allow(Who.parse("10.0.0.0/8")?)
n.allow_only(true)                        // from now on nobody else
```

All of it can be changed while the node runs, and the next `poll` closes what doesn't fit any more, with `Reason.Blocked`. The lists hold for every
transport and both directions, each at the first moment when it is known who or where:

- A TCP client from a blocked address is closed before a byte is read, and its datagrams are dropped before QUIC or WebRTC see them. A blocked peer gets as far as the end of
  the handshake, which proves who it is, and the application never hears of it. The same goes for clients of our web server, by address and by login.
- An address is looked at right before it is dialed, wherever it comes from: a name in DNS, the DHT, a hole punch, a peer that wants its address tested.
  `dial_peer` to a blocked peer fails with `Error.Blocked`.
- A connection through a relay counts by its peer only, because nobody knows its address, and a call by where it leads as well. To keep an address out that comes through relays, there
  is nothing to go by.

Blocking goes before allowing, and `unblock` takes back one entry, not what other entries say. IPv4 inside IPv6 is IPv4, whether mapped or, for blocking, behind NAT64 or 6to4. An IPv6 host
usually has a whole `/64`, so block that. With `allow_only`, a connection is fine if its peer or its address is on the list; relays and members of the DHT have to be on it too. The
servers in `Config` for DNS, STUN and TURN, the router, and web servers that the application asks aren't held to `allow_only`.

Finding an entry takes one lookup for a peer, and for an address one for each length of prefix in use, however long the lists are. An entry takes about 100 bytes.

What lists can't say, the application can decide itself: after `judge_first`, the node sends `Event.Judge` before it dials an address, takes a client, or
opens a connection to a peer that has proven itself, and waits for `Node.judge`. Only that one connection waits, for at most `Config.stage_timeout_ns`; no answer is a no.
Those who wait take places among the unfinished ones, so answer soon.

## Whom to keep

- **`protect`** a peer, and its connections aren't closed for being idle or to make room. Each reason is taken back by itself with `unprotect`. Protect a subnet, and clients from there are also
  spared all limits on inbound connections but the total.
- **`tag`** and `bump` give a peer a weight, which can fade by half-lives or end. A member of our pubsub meshes weighs 20 more, a holder of a slot at us as a relay 10, and a server in our DHT table 5.
- **`trim_at(.Some(Watermarks { low, high }))`** closes connections once there are more than `high`, until `low` are left: the lightest first, then those without streams, those the other side opened, and
  the youngest. It is gentle: what is queued still goes out. Protected connections aren't counted. Nor are those younger than `grace_ns`, a minute, so a crowd of newcomers pushes out nobody who was
  there before. Set `high` well below `Limits.inbound`, which refuses newcomers without looking at anybody's weight.
- **`keep`** a peer to stay connected to it: it is protected, and dialed again whenever it is gone, after one second at first and up to ten minutes, for as long as it takes.

Relays that hold a slot for us and peers of `add_gossip_peer` are never trimmed. With weights, a dial that needs a place takes that of the lightest idle peer rather than the one idle longest.
Nothing that a peer does protects it, and protection is no way around `block`, the rules of a protocol, or the memory limits.

The browser module leaves all of this and the section before out, since a page has a gater and a connection manager of its own; calling it there is a trap.

[`guard.blood`](../examples/guard.blood) is a node that takes such rules from a file while it runs.

## Addresses

A listener on `/ip4/0.0.0.0` or `/ip6/::` is advertised with the addresses of this machine, public ones first,
at most 16, without link-local IPv6. The node looks every 5 seconds whether they have changed. If so it makes
an `AddressesChanged`, pushes the new ones to its peers and renews its relay slots.

An IPv6 socket takes IPv6 only, so both families can listen on the same port, over TCP and QUIC: listen on
each. If the system refuses that option, `/ip6/::` may hold the port for IPv4 as well, and listening
there fails; use two ports then.

## WebSockets over TLS

`/wss` and `/tls/ws` are the same: ordinary TLS 1.3 with web certificates, and the libp2p handshake inside.

To dial, set `Config.web_roots`: `WebRoots.system()` has the authorities that this machine trusts,
`WebRoots.only(pem)` just those it is given, for tests and closed networks. Without them the dial fails, for
a certificate is never taken unchecked. It has to be for the name in the address: the one after `/sni`,
or the host name, or the IP address.

To listen, call `Node.serve_wss` with a certificate chain and its key, and again with new ones before the
old run out; renewing them is up to the application, or see below. The addresses of such a listener have IP addresses.
If the certificate is for a name, tell peers with `add_external("/dns4/NAME/tcp/443/tls/ws")`.
The certificate says nothing about the peer, whose ID the inner handshake proves.

### A certificate from AutoTLS

`Node.start_autotls` gets a certificate for `*.ID.libp2p.direct` from Let's Encrypt, with the help of the broker that the libp2p project
runs, and renews it. `ID` is the peer ID. It is off unless called, and `p2p.autotls.Config` can name another authority, broker and domain.

    n.listen("/ip4/0.0.0.0/tcp/4001")
    n.listen("/ip4/0.0.0.0/tcp/443/tls/ws")
    n.start_autotls(p2p.autotls.Config { saved: from_last_time })

- The node needs `Config.web_roots`, and a listener over TCP or `/ws` that others can reach: the broker dials it. The one for `/tls/ws` comes on a port
  of its own. Nothing is asked of anybody before AutoNAT says that the node can be reached, so a node behind a NAT stays silent.
  Three connected peers have to say so. The public bootstrap peers don't offer AutoNAT (December 2026), but the peers met by joining
  the public DHT do: with `start_kad` and the bootstrap peers, nine new nodes on IPv6 and nine on IPv4 had their three after 15 to 30 seconds. Without the DHT, connect to
  peers that offer it. Peers connected over the same version of IP as the address are asked first, for many others can't dial it.
- Until there is a certificate, connections to `/tls/ws` are closed and the address isn't told to anybody. After that, peers learn
  `/ip4/IP/tcp/PORT/tls/sni/NAME/ws`, or with `short` `/dns4/NAME/tcp/PORT/tls/ws`.
- A new certificate counts for new connections. Open ones go on.
- Keep what the event `SaveCertificate` brings in a file that only the node can read, and give it to the next run as `saved`. Let's Encrypt
  signs few certificates a week for the same name.
- `CertificateObtained`, `CertificateRenewed`, `CertificateFailed` and `CertificateExpired` say how it goes. A failure is tried again after 2 minutes,
  and later after up to 6 hours.
- **The certificate is on public record for good, and so is the peer ID in it.** The broker learns the node's addresses. By using
  Let's Encrypt you accept its terms.

## WebTransport

`/udp/PORT/quic-v1/webtransport` listens on a port of its own, or on one with QUIC and WebRTC. What `listen` and
`addresses` answer ends in the hashes of two certificates. They follow from the node's key and the date, so there
is nothing to store. Every two weeks the next certificate takes over: then an `AddressesChanged` comes, and peers
are told. An address works for two weeks at least, and open connections go on.

With `Node.serve_webtransport(chain, key)`, both PEM, the node shows a certificate from an authority instead, and its addresses have no hash.
Call it again with a new certificate before the old one runs out; the addresses stay the same. Such a certificate is
for a name, so listen on `/ip4/0.0.0.0/udp/443/quic-v1/sni/NAME/webtransport`, or tell peers `/dns4/NAME/udp/443/quic-v1/webtransport` with `Node.add_external`.
**go-libp2p 0.55 and js-libp2p 3.6 don't dial addresses without a hash**, nor do our own web pages, so do this only if those who dial are native nodes
of ours. For the same reason `start_autotls` leaves WebTransport alone. An application that wants its certificate there can pass it on.

To dial an address without a hash, set `Config.web_roots`, as for `/wss`. The server's certificate then has to lead to one of these authorities and be for the name
in the address, or for its IP address if it has no name. Without the roots the dial fails with `NoRoots`, and with a bad certificate with
`Authority` and the reason. An address with a hash is held to it, whatever the roots say. [More](../webtransport/README.md#with-or-without-a-certhash).

Limits are those of all transports together, and a peer can send 64 KiB before it has proven who it is.

After `Node.shutdown`, poll while `Node.is_busy`, or let `Node.stop` do both: a closed connection takes up to half a second to tell its peer.

## Datagrams

With `Config.datagrams`, `Node.send_datagram` sends bytes to a peer over QUIC or WebTransport that are encrypted, but
neither repeated nor put in order, and `Event.Datagram` brings those of the peer. Off by default. libp2p has no protocol
for them, so nothing says which one a datagram belongs to: begin them with a mark of your own if there can be several.

- `Node.datagram_room` is the longest that fits: 1160 bytes at first, up to 1404 after a second or so, one byte less over
  WebTransport. go and the browsers take less, 1024 bytes and up. TCP, WebRTC and relayed connections have none (`NoDatagrams`).
- 64 KiB may wait to be sent on a connection; then `Limit` says that the network is slower than you. 256 KiB may wait
  to be taken by `poll`; what comes beyond is dropped.
- `Event.DatagramLost` names one that probably didn't arrive. One that arrived but was dropped there isn't told.
- The peer must have them on as well. Over QUIC `datagram_room` is 0 if it hasn't. **Over WebTransport it can't be
  known**: everybody announces them there, because go refuses who doesn't.
- They count as use of a connection, so one that carries datagrams alone doesn't close as idle.
- go-libp2p gives out the `quic.Conn` and the `webtransport.Session` below a connection (`conn.As`), on which its
  applications can do the same. js-libp2p doesn't.

## Lines that lose packets: CUBIC or BBR

`Config.quic_congestion` decides how fast the node sends over QUIC and WebTransport. CUBIC, the default, takes every lost packet for a sign that the
line is full, and slows down. `.Bbr` measures what the line carries and sends at that pace, as long as less than about 2% is lost.

```
Config { key, quic_congestion: .Bbr }
```

It goes for all such connections, dialed or accepted, and only for what this node sends. So set it on the side that sends, or on both. The peer needn't
know: go and rust take it like any other sender. It changes nothing for TCP, where the operating system decides, nor for WebRTC, which has rules of its own.

One stream from Blood to Blood over a line without a speed limit that loses packets at random, in Mbit/s (medians of 5 runs, uploads):

| Round trip, loss | CUBIC, 10 MB | BBR, 10 MB | BBR, 100 MB |
|---|---|---|---|
| 20 ms, none | 333 | 383 | 1274 |
| 20 ms, 0.1% | 74 | 361 | 996 |
| 20 ms, 1% | 7.1 | 301 | 411 |
| 20 ms, 3% | 3.8 | 54 | 16 |
| 100 ms, 1% | 1.6 | 78 | 212 |

Downloads, and go and rust as receivers, are much the same. BBR's single runs differ widely, now and then by six times.
[`congestion.sh`](../../interop/quic/congestion.sh) measures all of this again.

- **Use it** where packets get lost though the line isn't full, as on radio links and some long ones, and where the line is yours or has room to spare.
- **Don't use it** for a node that shares a busy line with others, or as a default for programs that run on other people's networks. Beside one CUBIC connection on a line
  of 100 Mbit/s with a short queue it was 1.4 to 1.6 times as fast in our tests, and with the shortest queue three times as many packets were dropped as with two CUBIC
  connections. With a very long queue it is the other way round: CUBIC fills it, and BBR gets little more than a third.
- From about 2% loss on it takes the losses for a full line too. The longer the transfer, the slower it gets, down to four times CUBIC's speed at 3%.
- On a full line without loss it is no faster, but it leaves the queue almost empty: pings took 21 ms instead of 107 on a line of 20 ms with room for 1000 packets.

Measure on your own line before you choose. `peerd` has `--congestion bbr` for that, and [`congestion.py`](../../interop/quic/congestion.py) makes such lines on one machine.

## WebRTC

`/udp/PORT/webrtc-direct` listens like any address, also on the port of a QUIC listener. What `listen` and
`addresses` answer ends in the hash of a certificate that the node makes. Store what
`Node.web_certificate` gives and pass it on as `Config.web_certificate`, or the address changes with every start.
The key is as secret as any. There is no rotation: a certificate is good for ten years, and a new one is a
new address. Limits are those of all transports together.

A dial to such an address gets a UDP socket of its own, which closes with the connection, up to 64 at a time. After
that dials share the node's one, from which rust-libp2p's listener takes only the first connection. Calls, QUIC and
WebTransport always share.

`/webrtc` is for peers that can't be reached. With `Config.webrtc`, a node with a slot at a relay
advertises `RELAY/p2p-circuit/webrtc` too, and peers may call it there. A dial to such an address connects through
the relay first, which makes a `Connected` with `relayed` set, and then directly, which makes the next. If only
the second fails, `DialFailed` says so, unless the same dial was given the plain relayed address too.
New streams go over the direct connection, and the relayed one ends once nothing uses it. While a call is
under way there is no hole punching with that peer.

- Calls look for private addresses only with `punch_private`, so two peers in one network may not
  find each other.
- **Without a STUN server, reach the relay over QUIC.** `Config.stun_servers` is empty by default. Calls share the socket
  of QUIC, so a relay reached over QUIC (or WebTransport) sees where a NAT lets the peer in, and a call names that address.
  Neither a slot nor a listener is needed for it. Three other peers that agree about a QUIC listener will do as well. A
  relay reached over TCP or WebSocket sees only a TCP port, from which nobody can tell the one for UDP. If that is true of
  either side, the call works only to a peer that can be reached from anywhere, so name a STUN server on both.
- The relay is believed as in hole punching. If it lies, the peer sends a few checks to a public address, within the limits
  that hold for any address a peer names.
- Two NATs that take a new port for every destination are passed only over a TURN server. `Config.turn_servers` names
  yours, with user and password; it is used if nothing direct works. It is asked for an address whenever a
  call begins, sees who talks to whom, but can't read it.
- `TurnServer.via` is `.Udp`, `.Tcp` or `.Tls(name)`, and a server may be named once for each. TCP and TLS are for
  networks that let no UDP out, and are tried only when no server over UDP answers. TLS is 1.3, and needs
  `Config.web_roots` as `/wss` does: the certificate has to be for `name`, a host name or an IP address. The server's
  own address is always an IP address. A server that can't be reached, or has a bad certificate, looks like none.
- A call that we take counts like a punch, of which a peer gets only a few in ten minutes.
- If two peers call each other at once, the call of the one with the greater ID goes on, and both dials end with it.
- **`Config.webrtc_restart` lets calls outlive a change of network**, a router that starts anew or a TURN server that goes, if the
  other node has it on too. When a path is dead, or an address of this machine is gone, the caller connects to the peer through
  the relay again, and both agree on a new path over `/blood-libp2p/webrtc-restart/0.0.1`. The connection keeps its `ConnId`
  and its streams, and `CallRestarted` tells of it. It is off by default and a protocol of our own: libp2p has none, others refuse it, and calls with them
  end 30 seconds after their path has died. It also closes TCP connections that began at an address which this machine doesn't have
  any more. The relay must still be reachable, and the one called must have its slot there.
  If the caller has one there too, the one called may begin, which is quicker when it is the one that has moved.
- A WebRTC connection has one receive window for all streams. A stream that nobody reads while the
  window is full is reset after 5 seconds, so read every stream, or reset it.

## Peers on the local network

`Node.start_mdns` finds peers by mDNS and lets them find this node. It is off unless called. `PeerFound` and
`PeerExpired` tell of them; the node dials none unless `MdnsConfig.dial` is set, and then only addresses on
the network where it heard of them. Anybody on the network can answer, so take what they say for a hint.
It works on every interface that can multicast, on up to 16 of them, and each is told only the
addresses that belong to it. In a private network the service name comes from the key, so that nodes
with other keys don't see each other.

## Names

`Config.dns_servers` are asked for `/dns`, `/dns4`, `/dns6` and `/dnsaddr` over UDP, two rounds with two
seconds each. `dns_servers_of` reads them from the text of `/etc/resolv.conf`. Each question has a random
ID and a random port, and only the reply that matches it counts. One dial looks up at most 32 names, and
follows `/dnsaddr` four deep; the dials to its relays share these limits and its deadline. A `/dnsaddr` that names other peers than the one dialed is skipped.

Replies aren't cached, there is no DNS over TCP (of a reply cut short, the whole records are used),
no DNSSEC, and `/etc/hosts` and search domains are ignored. `localhost` is always the loopback address.

## Pubsub

`Node.start_gossip` turns on `p2p.gossipsub`; then `subscribe`, `publish` and,
if messages are to be judged, `validated`. Each peer has one stream of ours, on any of its connections.
When that is lost, another is opened. RPCs for a peer that takes them
too slowly are dropped once 4 MiB wait, and the router is told. `GossipPeer` suggests peers to dial, but the
node dials none of them by itself, except those of `keep_gossip_peer`: direct peers, which it connects to and whose
connection it restores whenever it is lost.

`relay_topic`, `configure_topic`, `publish_with`, `publish_batch`, `block_gossip_peer`, `set_topic_score`, `topics_of` and `take_gossip_trace` are the
router's [finer controls](../gossipsub/README.md#finer-controls), and its `Config` has the topic filter, the peer gater and the replay guard:

    let g = p2p.gossipsub.Config { key, gater: .Some(p2p.gossipsub.GaterConfig {}), filter: .Some(p2p.gossipsub.TopicFilter { patterns: ["/chat/*"] }) }
    g.topics.insert("/chat/big", p2p.gossipsub.TopicConfig { mesh: .Some(p2p.gossipsub.MeshSize { d: 8, d_low: 6 }) })

`set_partial`, `offer_partial`, `partial_peers`, `send_partial` and `judge_partial` are the router's functions for
the partial messages of gossipsub 1.3, which `Config.partial` turns on; `GossipPartial` brings what peers send. `gossip_protocol`
says what version our stream to a peer speaks.

A refused stream says little: a peer may turn pubsub on a moment later. The node tries again when identify
or a push lists a pubsub protocol, or the peer opens a stream itself, at most once per heartbeat and with
growing pauses while the peer refuses. In the same way it follows peers that start or stop serving the DHT,
and it pushes its own changes to everybody connected. A peer that resets a push gets it again, up to six times within some minutes:
go-libp2p takes only so many from one network at a time.

## DHT

`Node.start_kad` turns on `p2p.kad` under a protocol name of the application's choice. `Node.ask_kad` starts a query and an `Event.Kad` with the same number ends it. The node dials
the peers a query leads to. `Provided` names the peers that closed the stream after an announcement, which
is the only sign that they have handled it. Private addresses that peers send are ignored unless `private_addrs` is set, and names
or relays that lead to one aren't dialed. When you dial an address that others named, such as a provider's, use
`Node.dial_public`, which has the same rule; `dial_peer` goes wherever it is told.

To announce more than a few keys, give them to `Node.announce_kad`, which needs far fewer searches and messages than a `Provide` for each and
repeats them for as long as the node runs:

    n.announce_kad(keys)?                  // multihashes; .Kad(.Announced) when all are out
    save(n.announcements())                // now and then: each key, and when it was last announced
    n.resume_announcing(saved)?            // after a restart, instead of the first line

`Node.announcing` says how far it is, and `Node.stop_announcing` ends it for some keys. With `Config.optimistic_provide` a single
`Provide` ends in about a third of the time and finishes the rest unseen. `pkg/kad` explains both.

The DHT gets at most three quarters of `Limits.dials`, and what it asks beyond that waits. When a query is over, so are
the dials that nobody else wants.

### A second DHT for the local network

`Node.start_lan_kad`, after `start_kad`, adds one among the peers next door, as go-libp2p's dual DHT and js-libp2p with two DHTs have it
(`p2p.kad.LAN_PROTOCOL`). It needs somebody to begin with, for example from `start_mdns`.

    n.start_kad(p2p.kad.PROTOCOL, p2p.kad.Config { server: false }, false)?
    n.start_lan_kad(p2p.kad.LAN_PROTOCOL, p2p.kad.Config { server: true })?

- Its table has the peers that we see at a private address or in the network of one of our interfaces. The wide one then only has peers that name
  a public address.
- Only private addresses, and those of our networks, go into it and are taken from it. The wide one gets our public addresses only. Whoever is in this DHT can so have the
  node dial inside the network it shares with them. Others that ask are
  refused.
- `ask_kad` asks both, and one event ends the query. A value from the wide DHT is taken at once; otherwise the better of the two. Providers, peers and
  addresses are put together. Records and announcements go to both. `ask_kad_in` asks only one.
- `serve_lan_kad`, `lan_kad_peers`, `lan_kad_nearest` and `add_lan_kad_seed` are for this one alone; `limit_kad`, `stop_providing` and `watch_kad` for both.
- `announce_kad` announces in both. `announcing` and `lan_announcing` tell how far each is.
- Without the internet, what the local DHT has found is the answer after two seconds without a word from the internet. If it has found nothing, a query
  waits until the peers of the wide DHT are given up, 10 seconds or so, unless it's asked in the local one alone.

## Known peers

`Node.start_known` remembers whom the node has met: addresses, key, protocols and agent, by default of 1024 peers for a week. `known` and
`known_peers` read it. `dial_known` goes back to a peer: wherever we have reached it before, and at addresses that it only claims to have if they are public.
A peer that we have dialed never makes room for one that only dialed us.

## After a restart

What the DHTs hold and the known peers come out as entries for a storage, by `state_changes` and `state_entries`, and go back in by `restore_state`, as the README of
[`p2p.kad`](../kad/README.md#after-a-restart) says. [`p2p.keep`](../keep/README.md) has a file for them. The node's own key isn't among them.

## Rendezvous

Peers of an application find each other at a point that all of them know, under a namespace that they agree on
(`/rendezvous/1.0.0`). All of it is off unless called.

    n.register_at(point, addrs, RegisterConfig { ns: "my-app" })
    n.search_at(point, addrs, SearchConfig { ns: "my-app", every_ns: 60_000_000_000, dial: 8 })

- `register_at` stays registered until `unregister_at`: the node registers again after three quarters of the time that the point gives, and
  when its addresses change, at most every 10 seconds. It also does so 10 seconds after the point has closed the connection, for the point
  may have restarted and forgotten us; if that goes on, the pause grows to 15 minutes. After a failure it waits 10 seconds, and up to
  10 minutes later. It dials the point when it has to, so give its addresses.
- Only addresses that strangers can use are registered: public IP addresses, names, and relays that have one, at most 16. Without any,
  `RendezvousFailed` says `NoAddress`, and the node registers as soon as there is one. Before `Node.shutdown`, call
  `unregister_at` and go on polling for a moment, or others find us until the time is up.
- `search_at` asks once, or every `every_ns` and then only for what is new, page by page. A peer that renews is new again. With `dial` it keeps
  that many of the peers it has found connected, from the 256 newest, within a quarter of `Limits.dials`.
- Anybody can register anything. Private addresses are left out of what a search tells, and aren't dialed, unless `private_addrs` is set.
  Each record is signed by its peer, and checking that takes about 0.1 ms, which is why a page has 100 by default.
- `serve_rendezvous` makes this node a point. The store is bounded by number and bytes and is never written to disk. When it is full, the IP
  address (or IPv6 /64) with the most registrations gives one up, then the peer with the most. Nobody can hold more than others who ask,
  but with enough addresses anybody can push others out sooner than they expect.
- There are two kinds of signed records. A point takes only the RFC's by default, the only one that rust-libp2p reads: see
  `any_record` in `p2p.proto.rendezvous.Config`. Our registrations go out as that one, and as go's if the point wants that.

## Fetch

`Node.fetch` asks a connected peer for the value of a key (`/libp2p/fetch/0.0.1`), and `Fetched` or `FetchFailed` follows. `Node.serve_fetch`
answers others for the key prefixes that it is given: every question makes a `FetchAsked` with the longest prefix that fits, and
`Node.answer_fetch` sends what the application has found, at once or later. Other keys get `NotFound` without asking the application. A peer may
have 32 questions open, all of them 256; beyond that they hear an error, `busy`. Values have at most 1,048,000 bytes, which go
takes too. Nothing proves that a value is right, so sign what matters.

## HTTP

Handlers by path, and requests to peers, each on a stream of its own (`/http/1.1`), or over HTTPS to and from those that have no libp2p.
Off unless started.

    n.start_http(HttpConfig {})
    n.http_serve(p2p.http.Mount { protocol: "/my-app/1.0.0", who: .Peers })
    let id = n.http_ask(peer, "/my-app/1.0.0/items?x=1", HttpAsk {})

- For the server, `HttpEvent.Asked` brings a request, `http_read` its body after a `Readable`, and `http_answer` answers, before or after the body has
  come. The client gets `Answered`, `Readable` and `Ended`. Both sides can send a body whole, or piece by piece with `http_write` and `http_finish`; after a short write, `Writable` says
  when to go on. `http_cancel` drops a request or an answer, and the other side sees that it isn't whole.
- An application that never reads or never answers holds a place until `Limits.idle_ns` or `total_ns` is over. Limits, and what a stranger can cost, are in [`p2p.http`](../http/README.md).
- Everybody can read which protocols are served, at `/.well-known/libp2p/protocols`. `p2p.http.read_listing` reads such a list of others.

**Over HTTPS** the node asks with `http_ask_at`, for a `p2p.http.Place` such as `https://example.org/a` or `/dns4/example.org/tcp/443/tls/http/http-path/a`. That needs
`Config.web_roots`. To serve, call `serve_wss` with a certificate, or `start_autotls`, and listen on `/ip4/0.0.0.0/tcp/443/tls/http`. That address isn't told to peers, who would dial it as
libp2p. HTTP without TLS is refused, as the spec has it.

**Login by peer ID.** On a stream both sides know each other, so `Request.peer` and `Answered.server` are set without one, and `HttpAsk.login` is only for servers that insist. Over HTTPS, a client
logs in with `HttpAsk.login`, or without being asked if the place ends in `/p2p/ID`; the server has to be that peer, and gets the body only once it has proven that. Later requests to the same
server under the same name use the login again while the server takes it, and `Answered.server` is empty then, for only a full login proves who a web server is. With `/p2p/ID` each
request makes a full login, one round trip more. A server only lets clients log in under `HttpConfig.names` and its name from
AutoTLS, so **set `names`** if you have a name of your own, or nobody can. A server has one secret for its logins, made at the start, so they end with the process.

A body written piece by piece has to wait for `Writable` when there is a login, and `.Sized` and `.Pieces` log in anew each time, because they couldn't be sent again if an old login had run out.

## Relays

`Node.serve_relay` lets others connect through this node (circuit relay v2). `Node.reserve` takes a slot at
a relay that we are connected to, and keeps it; `RelayReserved` tells the addresses.
A relay that keeps changing them, or gives only seconds, is asked again once a minute at most. A dial to
`RELAY/p2p-circuit/p2p/ID` connects to the relay first if need be. A relayed connection runs the same
upgrade over a stream, and `Connection.limit` says what the relay allows it. Pubsub and the DHT leave such
connections alone, and `dial_peer` with a direct address still works while only a relayed one exists.
One relay behind another isn't supported.

## Dialing the same peers again

`Config.tls_resume` makes that cheaper over QUIC, and over TCP, WebSocket and relays with TLS: the listener gives out tickets, and with one of them
neither side sends a certificate. Both nodes need the setting; rust-libp2p does it by itself, and go-libp2p not at all. `Connection.resumed` tells.
It doesn't help with first contacts, nor with Noise.

- The peer is the one whose certificate was checked when the session began: a day ago at most, and the certificate must still be good.
  `block`, `allow_only` and the limits hold as for any connection.
- Each ticket works once and for an hour at most, and at the node that made it until that stops. In all other cases there is a full handshake.
- Who can read a node's memory gets tickets with their keys, and can pose as that node to the peers they are from: with each for an hour, and by way of
  the tickets that follow for a day.
  They can also pose as those peers to that node, and with a listener's key for tickets as anybody to that listener. Of these two the host key alone allows neither.
- A ticket travels in the clear and begins with the name of its listener's key, the same for all tickets of an hour or so. Whoever is at the address that is
  dialed, or looks on, and has a ticket from the same listener can tell by it which peer is meant, also if somebody else answers there. Without tickets
  that stays hidden.

## Behind a NAT

`Node.check_reach` asks connected peers whether our addresses can be reached (AutoNAT v2, or v1 for the
node as a whole), and `Event.Reach` tells what they said, or `ReachUnknown` that one gave no verdict. That is one peer's word. The node goes on
advertising the same addresses, so an application that believes it calls `add_external`. Its `reached` is the address where the peer got through.
With v1 that can be one that the node doesn't know, such as the router's. It comes from that peer alone, which could name any address, also somebody
else's: announce it only if several peers that you don't think work together name the same.
A NAT or firewall that remembers QUIC traffic to that peer lets its test in for a while, and the answer is
then yes although strangers can't connect.

`Config.port_mapping` has the home router pass our ports on (PCP, NAT-PMP or UPnP), so that others get in without a relay:

    Config { key, port_mapping: .Some(p2p.portmap.Config {}) }

It is off by default, for it opens the router to the whole internet at these ports. It covers every
listener except those on loopback, over TCP and UDP, also in a private network, where the key keeps strangers out. The node asks
only the router that the system sends through. The routing table says which that is (`SockCalls.gateway` and `gateway6`), and reading it sends nothing.

- **Over IPv4** it asks for a port of the router's, if our own address isn't public.
- **Over IPv6** nothing is translated, but most home routers drop what comes in unasked. So it asks for a hole (PCP, or UPnP's WANIPv6FirewallControl)
  for our own address, if that is public. Of several it takes the one that the system keeps, not a temporary one, which
  would be gone within days. If the address changes, a hole for the new one follows within seconds, and the old one's lease runs out.

The two go side by side and know nothing of each other. `PortMapped`, `PortUnmapped` and `NoPortMapping`, which names the family, tell how it goes, and
`addresses` has the new addresses, so peers, AutoNAT and hole punching learn of them. A mapping is only what the router says:
`Node.check_reach` finds out whether it's true, over IPv6 too. After `Node.shutdown` poll while `Node.is_busy`, `p2p.portmap.STOP_NS` (5 seconds) at most, or the
ports stay open until their lease ends, an hour by default. [Its README](../portmap/README.md) has the rest.

`Node.serve_autonat` answers others. In version 1 it dials only the IP address that the peer is seen at. In
version 2 it may dial another one, after the peer has paid for it by sending data. Both dial public
addresses only unless told otherwise, and limit the work per peer and in total.
Dials for the sake of others get at most a quarter of `Limits.dials` and of `Limits.attempts`.

`Config.hole_punching` turns a relayed connection into a direct one (DCUtR) and says `Punched` or
`PunchFailed`. A peer can have us dial only a few times in ten minutes, however it asks. The relayed connection then ends once nothing uses it. TCP dials come from the port we listen
on, which takes `SO_REUSEPORT` on the listener. The addresses offered are those other peers have seen us at: connected ones at three different IP addresses (or IPv6
/64s), or the relay that we use.

## Private networks

With `Config.psk`, only nodes with the same key connect, over TCP, WebSockets and relays. QUIC addresses
are refused, as go-libp2p does.

## Several CPUs

A node uses one CPU. To let it use more, put two layers on top of the usual ones and a pool around them:

```
provide { std.tasks.PoolTasks } {
    provide { p2p.swarm.SockCalls.Threaded(4), p2p.engines.QuicThreads(4) } { run()? }
}
```

The program needs `caps: [.Scheduler]` for the pool. The number is how many CPUs may work at once, the loop's own included;
it is never more than the machine has. With 0 or 1, or without the layers, everything is as if they weren't there.

The loop stays alone in charge. It only has the work that one connection needs for itself done side by side with that of others:
reading and writing its TCP socket, handshakes, encryption, yamux, and QUIC's packets. Then it waits until all of it is done
(`crew.blood`, `crew_udp.blood`). So no application code, limit, count or timer ever meets another thread, and events come in the same order.
Streams, gossipsub, the DHT and all other protocols run on the loop, as do `/wss`, WebRTC and connections through relays.

It pays for bulk data over ten connections or more and for many handshakes. Over TCP, with rust's clients on the same machine, 4 CPUs moved 2 to 2.8 times as much as one,
for 2.6 to 3.2 times the CPU time, and 2 CPUs 1.5 times as much down and twice as much up. That is level with go and rust.
It does nothing for a single connection or for small messages, where the loop is what takes the time. More than 4 threads gained nothing on the machine we had.
`interop/cores/load.py` measures all this.

### Helpers for QUIC

With the layers alone the loop stands still while others work, and QUIC downloads use about 2 of 4 CPUs. To have it go on, run the node in `with_helpers`, with one helper less than there are threads:

```
provide { std.tasks.PoolTasks } {
    provide { p2p.swarm.SockCalls.Threaded(4), p2p.engines.QuicThreads(4) } { run_helped()? }
}

priv fn run_helped() needs { std.sys.Net, std.sys.Poll, std.sys.Clock, std.sys.Random, p2p.swarm.SockCalls, p2p.swarm.Quic, std.tasks.Tasks } fails { MyError } {
    let end: Result<(), MyError> = p2p.engines.with_helpers(3) { try run() }
    end?
}
```

A QUIC connection with 12 KB or more to send then leaves the loop: a helper reads what has come for it, writes its packets and sends them, and brings it back
(`pkg/engines/helpers.blood`). The loop serves the other connections meanwhile, and does a helper's work itself when it has nothing else to do. All that was said above
still holds: whatever the loop wants to know of a connection that is away waits until it is back, so limits, counts and block rules go for it as for any other.
Connections in their handshake, WebTransport, WebRTC and TCP stay as they were. Make the nodes inside of `with_helpers` and end them there, and call it in a function of its
own, as above: Blood can't have it right inside of `provide` yet. Several nodes may share the helpers.

Where the system can't cut trains (UDP segmentation, which the node uses only on Linux), such as on macOS, no connection leaves and helpers bring nothing.

With 4 CPUs helpers made downloads over 10 connections 1.4 times as fast to go's clients and twice as fast to rust's. Over 100 it was 1.1 and 1.3 times, which is
within the spread. All four are level with rust or better ([figures](../../docs/SPEED.md#quic-downloads-on-several-cpus)).
Uploads, small messages, new connections and TCP stay as they were.

While there is much to do the node keeps up to 10 MB more in buffers, and each busy connection up to 256 KB of its own for sending, or half of that once all of them together could
take a quarter of `Limits.memory`. Empty buffers are not part of `Limits.memory`, and the node gives them back within ten seconds.

Peer rules, limits and metrics are those of the one node: there is one block list, one count of connections and one total of each metric, whatever the number of threads.

## Metrics

`start_metrics` has the node count for Prometheus, `serve_metrics` serves `/metrics` from inside `poll`, on loopback unless told otherwise, and `metrics` answers
the same as families for programs that export on their own. All are off until called, and cost nothing until then. [`p2p.metrics`](../metrics/README.md#what-a-node-tells) has the rules, the
names and how they map to those of go, rust and js. `Node.counts` works without all that.

## Protocols that the program answers itself

`served: false` in the rules of identify, its pushes or ping leaves the protocol to the program, which `handle`s it like one of its own. What it reads from an
identify stream it gives to `identified`, which checks and learns it like our own reading. `gossip_counts` tells what GossipSub has counted, by topic after `count_gossip`.
The browser build uses all three.

## Tests

`rogue_tests` and `world_tests` run whole nodes over a simulated network, against peers that stall,
damage, flood or vanish. After every step the node's counters are compared with a recount. Simulated
sockets take any amount of data, so tests of backpressure on the socket need real ones.
`interop/cores/threaded.sh` runs the whole suite, and that of `p2p.engines`, with threads.
The suite takes over a minute of CPU time: on a busy machine give it `--timeout 300`.

## Known gaps

- No rule about which of its peers a relay connects to which. `block` and `allow_only` say whom it serves at all.
- A peer that is protected by its ID gets no place beyond the limits: until the handshake is over nobody knows that it is the one.
- No hole punching over WebSockets.
- A call looks for the peer over IPv4 only, or over IPv6 only on a machine without IPv4.
- `/wss` has no TLS 1.2 and no client certificates.
- A UDP listener on every address answers from the one the system picks, which on a machine with
  several may not be the one it was asked at. Listen on each address then.
- No backoff after failed dials, except for peers of `keep`. `dial` and `dial_peer` have no rules about private addresses.
- Events the application hasn't taken are not counted as memory.
