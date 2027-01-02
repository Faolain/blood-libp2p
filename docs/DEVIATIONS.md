# Where implementations and the spec disagree

Rules for handling these are in [CONTRIBUTING.md](../CONTRIBUTING.md). Each entry says whether the
behaviour was observed in a run or only read in the source. "Summarised" means it was read through a
tool that summarises web pages, so treat it as a lead to confirm, not as evidence.

## Multiaddr

### memory (777): size

- **Spec:** `protocols.csv` gives a variable size, "arbitrary".
- **go:** fixed 64 bits, no length prefix (`go-multiaddr/protocols.go:286-292`, read).
- **rust:** 8 bytes big-endian (summarised). rust-libp2p uses the value as a `u64`
  (`core/src/transport/memory.rs`, `parse_memory_addr`, read).
- **js:** variable size (summarised).
- **Ours:** fixed 8 bytes, as go and rust do. These addresses only have meaning inside one process.

### unix (400): text form

- **Spec:** `multiaddr/protocols/unix.md`: one percent-encoded segment, raw path bytes in binary.
- **go:** takes the rest of the text as the path (`protocols.go:230-237`, read; its tests accept
  `/unix/a/b/c/d/e`). Its binary form needs a leading `/` and no trailing `/` (summarised).
- **rust:** one segment without percent-encoding (summarised).
- **js:** percent-encodes, as the spec says (summarised).
- **Ours:** the spec. go's form is refused because it is ambiguous: `/unix/a/tcp/80` could be one path
  or two components. The binary form of an absolute path is the same everywhere.

### http-path (481): a bare `+`

- **Spec:** `http-path.md`: `+` is an ordinary character in a segment.
- **go:** decodes `+` as a space (summarised).
- **Ours:** `+` stays `+`. We always write `%2B` and `%20`, which both readings decode the same way.

### garlic32: unused trailing bits

- **Spec:** silent.
- **go:** accepts non-zero unused bits (accepted list in `multiaddr_test.go`, read).
- **Ours:** accepts them and writes the canonical last character.

### Stricter than go by choice

DNS names, SNI and IPv6 zones must be UTF-8. `/p2p` values are capped at 512 bytes, because base58
decoding is quadratic. Stray trailing bits in multibase and garlic64 text are refused. No upstream
test case we ported hits any of these.

- **Size limit:** addresses over 1024 bytes are refused, and identity peer IDs in them stop at 42 bytes. Only that address is dropped, not what it came in.

## Gossipsub

All read in source, not observed in a run.

- **Default message ID:** the three implementations differ. Ours is go's, `from` + seqno bytes,
  and `IdScheme` offers the others. Interop runs must set one scheme on both sides.
- **What is signed:** we leave out `signature` and `key`, as all three do, although the spec text
  names only `signature`. Unknown fields are kept and signed.
- **Trimming the mesh:** above `D_high`, as the spec and js do; go and rust also trim at `D_high`.
- **Peer exchange:** go's rule: only in answer to our own recent GRAFT, once per topic, and at most 128
  peers per heartbeat. With scoring on, the sender's score must pass the threshold as well.
- **PRUNE from a peer outside the mesh** is ignored, unless we grafted it in the last 10 s or it has a
  backoff. Otherwise passing strangers could fill the list of backoffs.
- **GRAFT for one of our topics that the peer never announced** gets a PRUNE, once per RPC.
- **Bad signatures:** after 32 from a peer, its other messages stay unread until the next heartbeat.
- **Graylisted peers:** we still read their subscriptions, as go does; the spec ignores the whole RPC.
- **Grafting on subscribe:** at once when the mesh is below `D_low`, as rust and js do; go waits for
  the heartbeat.
- **Flood publishing:** on by default, as in the spec, rust and js; off in go.
- **PRUNE backoff from a peer:** capped at one hour, as in rust and js.
- **Control data we send:** at most 16,384 bytes per RPC, so that rust accepts it.
- **Scoring details:** the opportunistic-graft median takes the middle element and time in mesh counts
  whole quanta, both as go does. One IWANT promise is tracked per request, as go does.
- **Topic filter:** patterns with `*` and a function instead of go's and rust's regular expressions. A topic that it leaves out can't be joined
  either, as in go and rust; js's `allowedTopics`, which concerns only what peers say, is `allowed_topics`.
- **Peer gater:** go's, with its numbers. IPv6 addresses count by their /64, and a peer without an address, behind a relay, by itself. What
  a gated peer had promised to send isn't held against it.
- **Replay guard:** go's validator refuses every message below the highest number of its author, and so loses those that others overtook on the
  way. Ours lets them pass for a while, as `seen` still knows them. Both are off by default.
- **Traces** are go's `TraceEvent`s, all but `SEND_RPC_COMPLETED`.
- **Subscriptions are repeated** when a peer opens a second inbound stream, because go may have
  forgotten them.

### gossipsub 1.3

Compared with go-libp2p-pubsub v0.20.0 and rust-libp2p 0.57.1, which both offer 1.3 by default. js-libp2p stops at 1.2.

- **Offered only with an extension:** 1.3 without extensions is 1.2, and offering it costs one more round trip with a
  peer that has only 1.2.
- **Extensions on older streams are ignored** without penalty, like any unknown field, because rust sends them on
  streams of every version. So are flags in subscriptions and partial messages.
- **Late and repeated Extensions** are ignored and cost P7, as the spec suggests and go does; rust only logs them.
- **Several streams:** a peer's extensions are those named on any of its open streams, because rust with two connections
  names them on one only. They are forgotten with the stream, and we name ours on every new one.
- **Both flags:** a subscription that asks for parts also says that we can send them. The spec says that the one
  implies the other, but rust doesn't read it so.
- **Parts we didn't ask for** are dropped without P7. The spec would have the peer's score suffer, but rust 0.57 sends
  parts to whoever can send some, asked or not. `PartialConfig.blame_unasked` follows the spec, with a minute's grace after a change of mind.
- **Metadata from peers outside the mesh** reaches the application, as the spec demands, except from peers below the
  gossip threshold.
- **Metadata as gossip:** go and rust ask the application at each heartbeat. We send what it last offered.
- **The numbers of messages, bytes and groups** that one peer can send are limited; the spec leaves that open.

## Noise and private networks

- **Bad signature:** we stop before sending our own identity, as the spec requires.
- **All-zero X25519 results** are refused. The libp2p spec doesn't ask for it.
- **Early muxer choice:** always the dialer's order, and no muxer in common ends the handshake.
- **Message 1 payload:** ignored, as go and js do; rust is reported to refuse a non-empty one.
- **The draft with ML-KEM-768** is `/noise-mlkem768-hfs/0.1.0`, as in [specs PR 727](https://github.com/libp2p/specs/pull/727) and rust's draft (6481). The branch that follows js's draft
  (3761) says 0.2.0 for the same messages, so the two don't meet until one of the names is settled. With js's renamed to ours, both ways work.
- **pnet:** we send our nonce at once and don't wait for the other side's. An over-long key is
  an error. Our own nonce sent back to us is refused.

## Small protocols

- **identify:** the key and addresses go in the first frame, within 4096 bytes, so rust sees them.
  A missing key is accepted, a mismatched key fails, and a bad signed record is ignored in favour of
  the unsigned addresses.
- **relay v2:** a missing voucher is accepted; one that is present must verify. Its payload type is
  the raw bytes `03 02`. Whoever comes through a relay has to be the peer that the relay named, or the handshake fails, as in js.
- **DCUtR:** roles never swap. Over TCP and QUIC, as the others.
- **autonat v2:** dials the first allowed address only, and asks for data when the IP differs.
- **autonat v1:** every requested IP is replaced with the requester's own.
- **Dialing on request:** only public IP addresses over TCP by default; no names, private, loopback
  or relayed addresses.
- **relay fairness:** one source peer gets at most a quarter of a target's circuits, and one IPv4
  address or IPv6 /64 half.
- **rendezvous:** cookies use rust's layout; TTLs are capped at 72 hours. A Discover answer has at most
  256 KiB, and the cookie gets the rest. When full, by number or by bytes (16 MiB), the IP address with the most entries
  gives up its oldest, then the peer with the most at the newcomer's own address. A point takes only the RFC's kind of peer record by default. We register
  with the RFC's kind, and with the other if the point refuses it or just closes the stream. A node registers public addresses only.
- **Streams that a peer may open to us** count for each connection with ping (2), identify, its pushes (8 each), AutoNAT 1 and DCUtR (32 each), as in
  js and rust: every connection needs its own, they hold little, and a peer has at most eight connections (`Limits.per_peer`). The ping spec says two for each peer, and go
  counts all of these for the peer. But js and rust ping every connection by itself, and js ends one whose ping is refused, so
  a third connection to one peer didn't last. What costs more counts for the peer, over all its connections, so that opening more
  of them brings nothing: kad, fetch, HTTP and rendezvous (32 each), gossipsub (4), relay hop (32) and stop (128 for a relay), calls (2), and each
  protocol of the application (128). js counts these for each connection too, and go for the peer. In a page the protocols of the application follow
  js: the handler's `maxInboundStreams` on each connection.
- **fetch:** a key without a lookup is `NOT_FOUND`, as the spec suggests; js answers `ERROR`.

## yamux

- **Outbound streams:** by default we open one only while fewer than 256 exist in total, because a
  default rust peer drops the whole connection above 512. The swarm may raise it for other peers.
  This doesn't fully protect us: rust can have streams in flight that we can't see yet.
- **Data after FIN:** accepted until we have reported the end of the stream, then dropped. go can send
  it by accident.
- **Stream frames on stream 0:** a protocol error, as in js; go and rust clients accept them.
- **RST without FIN:** unread data is dropped, as in go; rust and js deliver it first.
- **A pong nobody asked for:** ignored, as in go.

## mplex and plaintext

Both are off unless the config asks for them.

- **mplex, a stream that nobody reads:** the connection waits up to 5 seconds, then the stream is reset, as in go. The spec advises just that and leaves the time
  open. rust waits without end, and js resets the stream at 4 MiB.
- **mplex, streams at a time:** we open at most 128 in both directions together, because a default rust peer closes the connection beyond that.
- **plaintext:** a node that has it offers nothing else over TCP and WebSocket, where go, rust and js can offer it beside noise. Relayed connections and private
  networks refuse it.

## DHT

- **Quorum:** we stop at Q responses, as the spec says; go needs one more.
- **End of a lookup:** the k closest peers must have answered (spec, rust). go stops at the nearest 3,
  then asks the rest.
- **FIND_NODE for a known target:** returned first, even if it is us or the requester, as in go and js.
- **ADD_PROVIDER keys:** any key of 1 to 80 bytes, as in go, because the spec contradicts itself.
- **Search for a peer:** ends when that peer itself has told us its addresses, as in go. Otherwise it gives what others
  said, even if nobody could reach the peer; go then says "not found".
- **IPNS:** no validator built in, as in js; go has one. A DHT server on the public network has to add one
  (`pkg/pubdht/ipns.blood`), or it refuses IPNS records.
- **Two DHTs, one for the local network:** records and announcements go to both, as in js with two DHTs. go gives them only to the wide one once
  that has a peer, so that what a node behind a NAT provides is found nowhere. An answer waits for both, except a value from
  the wide one, as in go. But what the local one
  has found is the answer after two seconds if nobody on the internet has said anything by then.
- **Addresses in the local DHT:** private ones and those in the networks of our own interfaces, without loopback and names. go also passes on public ones, js loopback
  ones and `localhost`.
  Peers that we don't see at such an address are refused; go and js answer everybody, so a stranger can ask them for the
  addresses inside a house.
- **After a restart:** the peers of the table are asked before they come back into it, as in go; js doesn't save its table. We also save records and the addresses of
  providers for the rest of their time. Which records were ours is kept, but they aren't published again.
- **Provider addresses:** kept 30 minutes, then only the ID; go keeps them 24 hours.
- **`clusterLevelRaw`:** not sent; the spec marks it unused but all three send it.
- **Record namespaces without a validator:** refused, as in go and js; rust doesn't check by default.
- **Message size:** we answer within 16 KiB where possible, for rust, and read up to 4 MiB.
- **Eviction:** after two failures in a row; go drops a peer on the first. A silent peer that a search ended without has
  failed too.
- **Stores:** one peer may hold 128 records, 2048 provider keys and 4 MiB of each. When a store is full,
  the key farthest from our ID goes. Our own entries don't count.
- **Silent peers:** a lookup asks only the 20 nearest that haven't failed, as the spec says, and goes on without a peer
  that is silent for longer than others take: the mean and four times the deviation of earlier answers, as TCP
  reckons (RFC 6298), but at least an eighth and at most a third of its 10 s. rust waits the full 10 s and asks farther
  ones meanwhile. A late answer still counts. At most 60 requests are under way, and 20 to peers that aren't slow.
- **Providers:** at most 1000 for each query. Peers known only through a relay aren't asked in a lookup.
- **Lookups:** at most 512 requests each. Addresses that several peers name come first, and a peer's
  own addresses beat what others say of it.
- **Peers per IP range:** two from one /16 (IPv6 /32) in a bucket and three in the table, as in go. Where
  go keeps the first to come, we keep the nearest to us, so that a node doesn't miss its own neighbours
. The price: someone in the same /16 can push honest peers of that /16 out with nearer IDs.
- **Only peers with a direct connection** enter the routing table.
- **Known limit:** someone with many peer IDs can still fill the stores share by share.
- **Announcing many keys:** go's sweeping provider explores whole regions of the key space with made-up keys. We search only for
  our own keys and use what is found for their neighbours. A key counts as announced once 10 of its 20 peers have closed the stream;
  go counts what it has sent.
- **Optimistic announcing:** go ends its search early and leaves it at the peers it guessed. We go on with the search
  and tell those that are missing.
- **A peer that failed one request is named last** in our answers, and dropped after the second failure.

## mDNS

- **PTR target:** the spec's form; we match TXT records by whatever name the PTR gives.
- **TXT records:** sent as additional records, read from either place.
- **Addresses:** no loopback, relayed or non-`.local` DNS addresses, either way.
- **Responses:** at most one a second for each kind of query.

## QUIC

- **Built on** ngtcp2 and OpenSSL through a changed copy of Anomaly's shim, not their package, because
  libp2p needs both sides to present a certificate.
- **STOP_SENDING** is reported on its own and never treated as a reset.
- **A reset** ends both directions, as in the other libp2p muxers.
- **Our own pacing** (`bq_pace` in the shim), not ngtcp2's, except with BBR. ngtcp2 1.27 works its pace out again only
  when an acknowledgement finds the congestion window full (`ngtcp2_cc.c`). Light traffic never fills
  it, so a connection keeps the pace of its handshake, whose round trip includes the peer's certificate
  work. Some connections to rust and js ran ten times slower for their whole life. Ours follows the
  current round trip, with the same gains, and allows the burst of RFC 9002 section 7.7.
- **A gap in an acknowledgement reaches ngtcp2 only after an eighth of a round trip** (RFC 9002 6.1.2),
  because its packet threshold falls to 3 when little is in flight, and reordered packets then count as
  lost. The shim remembers what the peer has, and rewrites a later acknowledgement to say all of it once the gap is
  closed or old. After a false loss the time grows to what that packet needed, at most twofold each time and up to a round
  trip, and falls back after 16 round trips with real losses only, as in RACK (RFC 8985).
- **Packet numbers take at least two bytes** (RFC 9000 section 17.1, as in go), where ngtcp2 sends one if fewer than 129 packets are
  out. A packet that 127 later ones overtake can't be read otherwise. The shim puts the byte in after ngtcp2.
- **Acknowledgements name packets that ngtcp2 has read but no longer remembers.** It keeps the newest 33 ranges, and never acknowledges what
  comes below them. The shim keeps up to 256 ranges of its own, only of packets that ngtcp2 has read, and adds up to 64 to a frame, each
  packet three times. RFC 9000 section 13.2.3 leaves the choice to the receiver. The bytes added to a packet that also has other
  frames, a few hundred at most, are not in ngtcp2's count of bytes in flight. Nothing is added while a path is being validated.
- **On a path where packets change places we pace by the window that flow control lets us use**, if that is less than the
  congestion window. It only makes us slower than the pace above.
- **An Initial without the start of the ClientHello** is kept for a second instead of being answered with
  a Retry. Up to 32 packets that overtake the end of the handshake are kept as well; ngtcp2 keeps 4.
- **Stateless resets** have tokens made from the host key, as go-libp2p's, so a restarted node can end its old connections. The key is also bound to the local address, as RFC 9000 section 21.11 asks that no other endpoint with the same key can be made to give a token away. Ours are 42 bytes, as quic-go's, or 21 for packets up to 42 bytes, which quic-go doesn't answer; RFC 9000 section 10.3 recommends one byte less than such a packet. At most 256 a second are sent. What comes late from a peer that has closed gets none, for three probe timeouts. One that we hear ends the connection as if the peer had closed it with code 0. A listener built on ngtcp2 can't notice one from a restarted dialer, because a client gives no token for its first ID. Instead it asks the old connection for a sign of life once that dialer is back, over every transport, and ends it after three seconds of silence, or later if its socket was still getting rid of data. New streams use the new connection meanwhile. No spec asks for this.
- **`held` includes ngtcp2's own memory** (about 27 KB at rest), counted through its allocator, because data behind a gap never reaches us until the gap closes.
- **A late sender may catch up by more than RFC 9002's burst on very fast paths:** by what the pace sends in 0.1 ms, up to 64 KiB, instead of 10 packets. Below about 145 MB/s nothing changes.
- **Our QUIC server picks AES-256 for rust-libp2p's clients**, which name ChaCha20 first, if our own processor has instructions for AES: ChaCha20 took about five times as long per packet, and rust sends that list on every machine. Only exactly rust's list counts. Any other client that prefers ChaCha20 gets it. A rust client on a processor without such instructions pays more for each byte.
- **We resume TLS sessions only if told to** (`Config.tls_resume`), over QUIC and TCP. go never does, rust always when it dials, and the libp2p TLS spec doesn't mention it. A resumed handshake has no certificate, so the peer is the one proven when the session began, at most 24 hours ago, and that certificate must still be good. Each ticket works once and for an hour at most, and there is no 0-RTT data. Off by default, because a ticket shows others which peer is being dialed, and stolen memory allows more with it ([details](../pkg/swarm/README.md#dialing-the-same-peers-again)).
- **QUIC under random loss is 10 to 20% slower than go's** from 0.5% loss up. We keep RFC 9438's growth after a loss; go grows faster than that.
- **CUBIC by default, BBR on request** (`Config.quic_congestion`, over QUIC and WebTransport). Where queues are short, BBR can take about 1.5 times the speed of a CUBIC connection beside it. From about 2% loss it slows down. [When to use it](../pkg/swarm/README.md#lines-that-lose-packets-cubic-or-bbr).
- **Datagrams (RFC 9221) are off by default**, where go-libp2p announces them on every QUIC connection and uses none.
- **Packets begin with datagrams and with stream data by turns**; the RFC leaves the order to us. quic-go fills every packet with datagrams first, and with streams what is left.

## TLS

- **ECDSA host keys:** accepted, as in the spec's own test vector; js refuses them.
- **P-384 with SHA-256:** accepted, as in go; rust refuses it.
- **No ALPN from the other side:** we continue, as go does.
- **A server that never asks for our certificate:** we continue as dialer, as go does. We still
  check the server's identity in full.
- **Key exchange:** X25519MLKEM768 (RFC 10024) first, then X25519 and P-256. A dialer sends shares for the first two at once, both with
  the same X25519 key, as go does. A listener asks a dialer that lists the hybrid group but sent no share for it to send one, which costs
  that dialer a round trip. No SecP256r1MLKEM768 or SecP384r1MLKEM1024.
- **Randomness for ML-KEM:** the key seed of 64 bytes and the 32 bytes of an encapsulation come from the connection's one fresh seed of 32
  bytes through HKDF, or HMAC in Noise, like every other key here. FIPS 203 wants them straight from an approved generator.
- **ML-KEM is unaudited:** it is Anomaly's draft with small changes, checked as [its README](../pkg/mlkem/README.md) says.

## Settled by the reference vectors

- **Duplicate yamux SYN:** ends the session, as in go and rust; js ignores it.
- **yamux window update near 2^32:** accepted and capped, as in go and js; rust ends the session.
- **Multiaddrs:** empty names, a `/` inside a binary DNS name, `//` and an empty address are refused
. Leading zeros in a port are accepted and dropped, as in go and rust.
- **Relay messages:** we read the optional addresses in `Peer` but neither keep nor send them.

## Keys, peer IDs and signed records

- **ECDSA** keys are PKIX, as the spec's test vector has them. P-256, P-384 and P-521 are read, as in go; rust reads P-256 only. P-224,
  which go also reads, is refused, and so are P-384 and P-521 in browsers.
- **RSA** keys have at least 2048 bits.
- **Key messages** must have the one deterministic encoding. go, rust and js also read four odd forms
  and normalise them. The spec's rule is for writers, so no conforming peer is affected.
- **Signed peer records:** we read both formats in use and write go and js's. The payload type
  settles which domain must have been signed.
- **An address we can't parse** in a record is skipped, as in go.

## WebSocket

- **Written on `std`**, not Anomaly's `http` package, which would need network, file, process and
  clock access for what is pure framing.
- **Text messages** are refused; go, rust and js are reported to take them as bytes. All of them send
  binary, so this affects no libp2p peer.
- **Largest frame:** 16 MiB accepted, 64 KiB sent.
- **Gap, same as go and rust:** an address without `/tcp` should default to port 80 or 443, and
  `/http-path` should set the path. We don't dial either yet.

## Delivery, AutoNAT and hole punching

- **A provider announcement counts as delivered only once the peer has closed its side.** The spec gives `ADD_PROVIDER` no answer. go, rust and js close after handling it. A reset, or no close within 5 s, counts as failed.
- **A reset after the AutoNAT v2 number has gone out counts as the answer**, because rust drops that stream without closing it.
- **Hole punches are limited**, which the spec leaves open: 3 dials for each relayed connection, 8 for each peer and 512 for the node in 10 minutes. A peer could otherwise make us dial addresses of its choice without end.
  A WebRTC call over a relay counts among them for 30 s. It counted for 10 minutes at first, so a phone on a network that lets no call through was refused after eight tries, also when it was back on a good one.
- **The ordinary dial before the first hole punch takes 3 s at most.** The spec names no limit. A peer whose IPv6 address is behind a firewall otherwise delays the punch by a whole dial timeout.
- **No verdict is a result of its own.** An AutoNAT server that never answers is set aside for 2 minutes and never counts as "unreachable".

## WebRTC Direct

- **We dial v2 and serve both flows.** Our v2 client name repeats the server's name, so a server that knows only v1 (rust) accepts the same dial.
- **Our server sends ICE checks**, where the spec wants an ICE Lite agent that only answers. The repeated number proves the client's address, which DTLS 1.3's own cookie can't do without keeping something for strangers: it covers the whole hello, and one with a post-quantum key comes in two datagrams. RFC 9147 §5.1 allows ICE instead. go, rust, js, Chrome and Firefox answer, and js's server checks its clients too. A client that doesn't answer still gets DTLS 1.2 if it doesn't offer 1.3; if it does, it can't connect.
- **A server doesn't answer a check that says ICE-CONTROLLED**, where RFC 8445 §7.3.1.1 has roles that clash repaired. A client is the controlling side, so such a check comes from another server like ours, to which somebody has sent a check with our address as its source.
- **We send frames of at most 4 KiB**, where the spec allows 16. go and rust can't read larger ones that arrive as one message. We accept 16 KiB.
- **`FIN_ACK` goes out once our own side has finished, or after 1 s.** rust gives up a stream when it gets one.
- **A server waits up to 10 ms after the handshake before it uses the connection**, or until the client opens a stream. Otherwise rust loses a stream that comes early. We no longer wait before the first Noise message: rust with webrtc-rs 0.17.4 or older fails about 1 dial in 20 without that, and 0.17.5 fixes it.
- **Every dial uses a UDP socket of its own**, up to 64 at a time. rust never again answers an address it has had a connection with, and go answers late. If the system hands out a port that a rust process has seen before, that dial still times out.
- **A dialer's second check comes after 50 ms**, as a new transaction at the RFC's default pace, because go doesn't answer the first from a socket whose last connection has just closed. RFC 8445 §14.3 wants 500 ms before the same request is retransmitted.
- **`STOP_SENDING` is answered with a FIN** if ours hasn't gone yet; the spec only says not to answer with a RESET. js keeps its stream until a FIN comes.
- **Unread streams are reset** once they have held half of the shared receive window for 10 s. WebRTC has no window for each stream, so one that nobody reads would stop all the others.
- **Two Blood peers give each stream credit**, which the spec leaves out ("not concerned with flow-control"). Each says in the Noise payload, extension 45325 from the range for experiments, or in SDP as `a=blood-libp2p-credit-offer` and `a=blood-libp2p-credit-answer`, how much the other may send on a new stream at first (256 KiB). A message with field 45325 then raises the total, up to 1 MiB ahead of the reader. Field and credit are used only if both sides named one, so other peers never see the field. The two names in SDP differ because js-libp2p in Node copies lines it doesn't know into its answer. Going over it resets that stream.
- **A page keeps up to 16 MiB of a stream that nobody reads**, where js has 4, and 64 MiB for all connections of the page together, over any transport. Beyond that the peer that holds the most, counting all its connections, loses the fullest stream of the largest, or that connection if it is a WebSocket. Connections whose peer isn't proven yet count as one peer. So if N peers hold something, one with less than 64 MiB / N never pays; but IDs are free, and somebody with many of them makes that part smaller. What comes through a relay counts for the relay. go, rust and js can't be told to stop, and 4 MiB is soon full.
- **The handshake's channel stays open** as long as the connection, as in js. A page used to close it after 10 s. The browser then gave its number, 0, to the next stream, and rust rarely answers on that one.
- **A RESET ends both directions**, as in go, js and rust; the spec speaks only of the sender's part.
- **A connection moves to a new address only once proven there**, by a random number in an SCTP heartbeat.
- **A stranger gets a 64 KiB window** until Noise has proven who it is, though our INIT announces the full one, because pion and usrsctp take their first congestion window from it.
- **We don't repeat a SHUTDOWN ACK**, since DTLS says goodbye right after it.
- **SCTP sends its last packet again after about two round trips without a report** (at least 10 ms, and 200 ms more if it is the only one), once, as RFC 8985 §7 has it for TCP. A report about it counts as three for everything sent before. RFC 9260 knows only the timer, 400 ms with us, and that ran out several times in a transfer when Chrome's small socket buffer lost the end of a window.
- **Liveness is an SCTP heartbeat** after 7.5 s of silence. STUN answers don't count, because a restarted server still gives them.

## WebTransport

- **The address is `/quic-v1/webtransport`**, as in go and js; the spec still writes `/quic/`.
- **We announce drafts 2, 7, 13 and 15**, and a server takes both forms of the request. A client that doesn't announce WebTransport is let in on its request alone, because go v0.43 forgets to.
- **Every certificate hash in the address must be confirmed by the server**, where the spec is content with the one used.
- **An address without `/certhash` is dialed**, with `Config.web_roots`, and its server needs a certificate from one of these authorities for the name in `/sni` or `/dns`, or for the IP address if there is no name.
  The spec allows such addresses, and doesn't say what the certificate has to be for. go 0.55 has code to dial and to serve them, but refuses to use it
  ("can't dial webtransport without certhashes", "static TLS config not supported on WebTransport"), and js 3.6 doesn't connect to them either. So this goes beyond the others and closes no gap,
  and for now it is only of use between nodes of ours. An address with a hash never falls back to this, not even if it has only hashes that we don't know.
  In the Noise handshake such a server has to name its certificate's hash too, as the spec demands of all.
- **`start_autotls` doesn't change WebTransport's certificate**, since go, js and web pages couldn't dial the node any longer.
- **Our certificate has a keyUsage extension.** Chrome refuses one without any extension.
- **We don't use WebTransport's own flow control**, only QUIC's. We announce no limits for a session, which turns it off for both sides (draft 15, 5.1). Announcing "no limit" turned it on and could deadlock.
- **A connection ends after 256 useless items** (unknown frames, ordinary requests, streams of no session, 1xx answers), with H3_EXCESSIVE_LOAD. On the session's own stream it is 1024 DATA frames or capsules, counted anew with each stream the peer opens.
- **A peer can send 64 KiB in all** until Noise has proven who it is.
- **A session whose request is never answered ends after 10 s**, though Noise alone makes it `Connected`, as the spec says.
- **We don't insist that a server announces HTTP/3 datagrams and reset_stream_at**, as draft 15 wants. libp2p sends no datagrams, and without the second only the header of a stream that is reset early can be lost. go does insist, so our listener announces both.
- **We announce HTTP/3 datagrams even where they are turned off**, and drop what comes, because go refuses clients and servers that don't. With `Config.datagrams` the application gets them.
- **DATAGRAM capsules on the session's stream are skipped** (RFC 9297, 3.5). Peers that speak draft 15 must have QUIC's own datagrams.
- **Up to 16 datagrams (16 KiB) wait for their session, and as many again for Noise.** The drafts leave the number open.
- **Any Origin is allowed**, as in go: Noise proves who dials, no cookies are involved, and any page may be a libp2p node.
- **ngtcp2 1.27 lacks RESET_STREAM_AT.** Our shim announces it, because go v0.55 insists, and turns incoming ones into RESET_STREAM. The data such a frame still promises is given up.

## WebRTC between private peers

- **When two peers call each other at once**, the call of the peer with the greater ID (byte order) stays. The spec has no rule.
- **We accept candidates written `a=candidate:...`** and a null `sdpMLineIndex`, as js in Node sends them.
- **No STUN server is asked unless configured**. The browser build is the exception: `webRTC()` there uses js-libp2p's four public servers unless the page names others or none.
- **A call names the address at which its relay sees us**, if we reach that relay over QUIC or WebTransport from the socket that the call uses. The spec depends on STUN, because a browser takes a new port for each connection; ours doesn't. What the relay sees over TCP or WebSocket is never used, nor what it says on another connection, nor private addresses unless they are allowed.
- **A peer's candidates are held to the dial policy**: public addresses only unless private ones are allowed, at most 16 used, ports below 1024 refused except 80 and 443, and checks limited per host and in all.
- **TURN only with servers from the configuration**, over UDP, TCP or TLS. Every call borrows an address at the start and uses it only if nothing direct works. Calls on one socket share it, and it is given back after the last. Without a server, two NATs that both change ports per destination can't be passed.
- **TURN over TCP and TLS is a fallback.** Such a server is asked only if none over UDP has answered within half a second, and its addresses count less. When its stream breaks, the calls over it end after three seconds, unless another pair works or a restart brings a new path, and the server is asked again after two seconds.
- **TURN over TLS is TLS 1.3 only**, checks certificate and name as `/wss` does, and offers no ALPN (RFC 7443). coturn 4.6.1, as in Ubuntu 24.04, has no TLS 1.3 and can't be used that way; 4.19.2 can.
- **A TURN server is configured by IP address**, with the name for its certificate beside it. We look up no names or SRV records for it (RFC 8656 §3.1, RFC 5928).
- **Data for a TURN server over a stream is dropped** once 256 KiB wait, as a full link would do, so that SCTP slows down.
- **Only calls come in over a TURN server**, never `/webrtc-direct`.
- **A TURN server that fails is left alone** for 1, 2 or 10 minutes, depending on why.
- **A call whose path has died moves to another pair of the same ICE session.** RFC 8445 §8.1.1 lets the controlling side nominate only once, and leaves the rest to a restart, which no libp2p peer can take part in. We nominate again only when the path hasn't answered for about 2.5 seconds. Chrome follows such a nomination.
- **ICE restarts between two nodes of ours go over a protocol of our own**, `/blood-libp2p/webrtc-restart/0.0.1`, on a relayed connection between the two, and only with `Config.webrtc_restart`, which is off in a native node and on in a page (`webRTC({ iceRestart: false })` turns it off). The spec has none: its signaling stream ends with the call, and js-libp2p takes every new one for a new call. A peer that doesn't name the protocol in Identify is never asked, so nothing changes for others. For those that do, a page waits up to 10 s for a new path once the browser has seen the old one die. So it notices 1 to 9 s later than before if such a peer is gone for good. The one who called connects for it; the one who was called does too, but only through the relay that the call came over, and only if the caller says that it has a slot there. Its first message is `OURS:THEIRS`, the ICE names of the call, framed by a varint. Then come the messages of `/webrtc-signaling/0.0.1`.
- **What a restart can't do:** a call with js-libp2p still ends when a side changes networks, and has to be dialed anew. The same goes for any other peer without this protocol, and we know of none that has it. Between two of our pages the call goes on, but not without a break: on an Android phone with Chrome 159 it was silent for 4 to 9 s in 21 of 22 changes between Wi-Fi and mobile data. Once it was lost and dialed anew after 25 s. On an iPhone with Safari 27, which changed between Wi-Fi and another phone's hotspot, it was 8.9 to 9.9 s in 3 of 3 changes, tested by a peer. Where the 7 to 8 s to Wi-Fi went, on 31 December 2026:

  | Part | Whose | Time |
  |---|---|---|
  | Until the page is told that the network has changed | browser | up to 0.9 s |
  | Until the two are connected through the relay again | ours | 2 s |
  | Until they have agreed on a new path | ours | 0.6 s |
  | Until the new path is used, once the old one is reported as disconnected | Chrome | 3 to 3.5 s |
  | Until the test's next answer | the test | 0.5 to 1.6 s |

  In 1 s of our part the one who was called leaves the first try to the caller. We tried to do without when it has moved itself, and took that back: on the phone Chrome then held on to the old path for longer, and changes to Wi-Fi took 8.8 s on average instead of 7.3 s. See [Speed](SPEED.md).
- **When both sides restart at once**, the restart of the peer with the greater ID (byte order) goes on, instead of the 491 and random waits of SIP.
- **A second call from a peer whose first still looks alive is taken**, as whoever calls has no direct connection any more and may know sooner than we do. Then we ask the old one for a sign of life, and it ends after three seconds without any. A third call has to wait. The old connection never goes just because a new one is there.
- **A relay connection ends if it says nothing for three seconds after we asked**, when a call that came through it has lost its path: whoever has changed networks has usually lost both, and TCP would wait for minutes.
- **The DTLS role in the answer to a restart isn't looked at.** RFC 8842 §5.3 wants the role that stands. Firefox 162 answers `active` to every `actpass` and goes on in the old role.

## Addresses, mDNS and closing

- **A peer's addresses are tried by cost**, not in the order given: QUIC, TCP, WebSocket, WebTransport, WebRTC Direct, then relays.
- **Addresses from the DHT:** on a public node, a name or relay that leads to a private address is not dialed. Applications use `Node.dial_public` for addresses that others named.
- **Relays behind names:** a dial to a relay shares the name limit (32), the `/dnsaddr` depth (4) and the deadline of the dial it serves.
- **Observed addresses:** three connected peers at different IPv4 addresses or IPv6 /64s must agree, or one relay that we use. A peer's word ends with its last direct connection. One IP can bring in at most 4 places alone.
- **Relay slots** are renewed at most once a minute when a relay keeps changing its addresses or gives very short slots.
- **A wildcard address is announced as the interfaces' own**, at most 16 of them, without link-local IPv6.
- **mDNS is off by default**, believes only sources on the same link, and dials only such addresses by itself.
- **`/wss` is TLS 1.3 only** and never skips the check of certificate and name.
- **Port mapping asks PCP and NAT-PMP, and UPnP after them.** It is off by default, as in the three libraries. IPFS programs built on them (Kubo, Helia) turn it on.
  go asks NAT-PMP and UPnP at once and takes the first that answers, rust and js know only UPnP, and none of the three knows PCP.
- **Only the default gateway may map ports**, and its UPnP description has to be on its own address, as a number. UPnP allows a device
  anywhere on the network, and names.
- **We ask for holes in an IPv6 firewall**, by PCP and then UPnP. Of the others only js does, by UPnP. We open one only for a public address that the system keeps, and only at the default gateway.
- **A pinhole is renewed with `AddPinhole`, not `UpdatePinhole`**, and before `DeletePinhole` its number is asked for again, because a number may belong to somebody else once the router has started anew.
- **A mapping lasts an hour** and is renewed after half of that; go asks for 60 seconds and renews every 20. RFC 6886 recommends two hours. A node that ends in the normal way takes its mappings back.
  After a crash the port may stay open until the hour is over, unless the node runs again and takes them up. `Config.lease_s` sets another time.
- **No mapping without an end** unless `Config.permanent` is set: UPnP version 1 allows them, and go falls back to them.
  A node behind a router that knows only such mappings needs a relay or hole punching to be reached.
- **A mapped address is told to peers at once**, as go does, not only once somebody has got through. AutoNAT is asked separately.
- **An identify push restarts a hole punch** only if it brings new addresses.
- **A push that the peer resets goes out again**, after 5 to 7.5 seconds and then with growing pauses, seven times at most in all. go-libp2p resets pushes beyond ten at once from one /24 of IPv4, and doesn't repeat its own (read, 0.55.0).
- **Closing doesn't wait for identify or ping**, only for data of the application.
- **The QUIC receive window of a connection is far larger than go's or rust's**, so that unread streams can't stall the others. What bounds memory is `conn_memory`, which resets the largest stream. A QUIC connection still more than 2 MiB over it, not counting what we send, is closed. Identify data counts as memory.

## Who may connect, and who stays

No spec covers this. The others were read in go-libp2p v0.55.0, rust `allow-block-list` 0.7.0 and `connection-limits`, and js-libp2p's connection manager.

- **There are lists, and a question to the application only on request.** go and js call a gater for every connection and leave the lists to it (go's `conngater` has them for peers, addresses and subnets,
  and goes through all subnets for each connection). rust has lists of peers only.
- **Blocking closes what is open**, as in rust. go's `BlockPeer` says that active connections stay (read).
- **An address counts wherever it turns up**, also as datagrams, behind DNS names, and as the end of a call.
- **Only connections past their grace period count towards the number to close.** go counts the young ones as well (read).
- **Mesh members, DHT servers and holders of a slot have a weight and aren't protected.** go protects its mesh and its nearest DHT peers. Relays that we have a slot with, and peers of an agreement, are our choice and are never trimmed.
- **No tag for delivered messages.** go adds one for each first delivery. The score decides who stays in the mesh, and the mesh has its weight. `Node.bump` can do it for an application.
- **`keep` never gives up**, and waits up to ten minutes between tries. js stops after five.

## HTTP

- **The list of protocols is there in two forms at once.** The spec has it below `protocols`; go and js write and read it without that. We write both and read either.
- **The default host name on a stream is our peer ID in base 36.** The spec has none. js makes host names lower case, which breaks a base58 ID and with it the signature. As a server we take every text form of our own ID.
- **The default host name of a login over HTTPS has no port.** go's server refuses one with a port, although go's client and js send it. Our server takes both.
- **On a stream, a login has to be by the peer at the other end**, or the answer is 403.
- **A bad proof gets 401 and a new challenge**, go and js answer 400. After a 401 to an old login our client logs in anew, as go's does; js leaves that to the application.
- **A challenge is good for 5 minutes.**
- **One request for each stream or connection**, with `Connection: close`. go and js do the same on streams; over HTTPS they keep connections.
- **Stricter about requests than RFC 9112 demands:** no obsolete line folding, no bare line feeds, no other coding than `chunked`, no `Content-Length` next to it, and no header that isn't UTF-8. Paths with a `.` or `..` part, a backslash, a NUL or a broken escape get 400; RFC 9110 lets a server resolve the dots instead.
- **No HTTP without TLS**, neither as client nor as server (the spec forbids it, go has `InsecureAllowHTTP`). TLS 1.3 only, as for `/wss`.

## AutoTLS

`tls/autotls-client.md` is a working draft, and `http/peer-id-auth.md` is what p2p-forge, go and js speak. Where the two differ, we do as the latter and those three.

- **The broker's challenge is called `challenge-client`**, and the signed text begins with `libp2p-PeerID`. The draft has `challenge-node` and no such beginning.
- **We send our challenge first**, with the first request, as go does, so that the broker proves its ID before it gets our signature and our addresses. js waits for the broker's. If
  the broker doesn't take ours, we go the other way round too.
- **ACME requests are signed with ES256** by a P-256 key, not with RS256, and have no `typ`, which RFC 8555 doesn't know. Resources are read with an empty signed `POST` (§6.3): the draft says `GET`.
- **The authority is told only once we have seen the TXT record.** After three minutes without it, the try ends. The draft wants that, and go does it; js tells the authority as soon as the broker has answered.
- **Links in the authority's answers have to stay at its own host and port**, and redirects aren't followed. RFC 8555 allows other hosts. Let's Encrypt and Pebble use none.
- **Renewal with a third of the life left**, as go does, or up to a twentieth of it earlier, by chance. js waits until a day is left. No renewal hints (RFC 9773).
- **After a failure we wait** 2 minutes, then twice as long each time, up to 6 hours, or as long as `Retry-After` says in seconds, up to a day. go asks a broker that is down once an hour, js every 5 seconds.
- **Nothing is asked for before AutoNAT has confirmed an address over TCP or WebSocket**, for three peers to agree. An address that the node only believes to be public isn't enough.
- **The broker is sent all confirmed addresses**, QUIC too, never private, translated (NAT64) or relayed ones, at most 16.
- **Listeners are told to others as `/ip4/IP/tcp/PORT/tls/sni/NAME/ws`**, as go and js do by default, and as `/dns4/NAME/tcp/PORT/tls/ws` if asked.
- **`/tls/ws` has a port of its own.** go can share one between TCP and WebSocket.
- **When a certificate runs out, its listener falls silent** and its address isn't told any more, until there is a new one. go goes on showing the old one.
- **The bearer token of the broker isn't kept**: the draft says it should be, but it lives an hour, and we come every two months.

## Services of the browser module

Where the module takes the same options as js-libp2p and does something else on purpose. All of it was seen in a page, or read in js-libp2p's source where
"never reads" is said. `web/test/reasons-services.mjs` and `web/test/api-services.mjs` name the members, and `docs/BROWSER-API.md` lists them with one of three
reasons: js-libp2p is at fault or ignores its own option (b), it only shows in private fields or with unsafe keys (c), or a page can't do it for a sensible price (d).

- **What js-libp2p documents and never reads is followed**: `protocols` of gossipsub, `startupDelay` and `refreshInterval` of AutoNAT, `incomingMessageTimeout` of the DHT. The `timeout` of ping also ends our own pings.
- **A refused ping doesn't end a connection**, as only a living peer can refuse. js-libp2p ends it unless the peer doesn't know ping at all, and so loses all but two connections to one go peer after 10 s.
- **A page asks nobody whether it can be reached**, as it can't listen. js-libp2p asks about the port that its own WebSocket goes out from.
- **AutoNAT really dials back.** js-libp2p takes the connection there is for the dial and then closes it, so whoever asked gets no answer. Version 2 is served as well.
- **DCUtR dials IP addresses only**, at most eight in ten minutes for a peer, and turns down a peer that wants to lead at once if the page has no address to offer.
- **A relayed connection stays for ten seconds after a direct one is there**, for the streams on it. js-libp2p closes it at once.
- **Gossipsub checks its thresholds**, and `Dout` against `D` and `Dlo` if it is given. js-libp2p has the first check and never calls it.
- **The signature is checked before `fastMsgIdFn` is asked.**
- **Callbacks of the page have ten seconds**: validators, transforms, IDs, selectors. One that never answers would otherwise hold a message forever.
- **`appSpecificScore` is asked once for each heartbeat, for a new peer and for `getScore`**, not for every message.
- **A message that is too large to send is an InvalidParametersError.** js-libp2p answers that nobody got it.
- **A message signed with an Ed25519 key goes out without the key**, which its author's ID holds already. The spec allows both.
- **A DHT query has one path.** `disjointPaths` can be read back as `d` and has no other effect.
- **A DHT query starts as soon as the table has a peer**, not after the first lookup of ourselves.
- **Limits**: `kBucketSize` 256, `alpha` 64, `maxListenAddresses` 500, 512 yamux streams, yamux frames of 1 MiB and windows of 256 MiB, 1024 characters for the URL in a peer ID.
- **A yamux window above 256 KiB is announced to the peer.** js-libp2p takes it for itself and never says so, so its peer goes on with 256 KiB.
- **The router of GossipSub belongs to the swarm**, also for connections that the page carries itself, whose streams the page then opens, reads and writes. It follows another `registrar`, `connectionManager`, `peerStore` or `logger` that a page puts in place of the node's own, but no other identity: peers know a node by one.
- **On a connection that the page carries, a lost GossipSub stream is opened again**, with pauses that double, as the swarm does on its own. js-libp2p waits until the peer connects anew or opens one itself (read).
- **AutoNAT belongs to the swarm** and serves only its connections. With other components than its node's the node doesn't start, and says so. In a page it only answers others, so nothing that the page itself needs is lost.
- **An unknown option is ignored with a warning on the console**, once for each. js-libp2p says nothing. A callback of the `connectionGater` whose name starts with `deny` or `filter` and that nobody would ever ask is refused, since the page counts on it. Other members of that object are its own business.
- **`connection.streams` leaves out the streams of GossipSub**, which the swarm reads and writes. js-libp2p lists them.
- **Without a muxer a node still connects to a peer that names some in its Noise handshake.** Its streams then fail with `MuxerUnavailableError`. js-libp2p fails the handshake.
- **`metricsRegister` of GossipSub gets some 26 of js-libp2p's metrics**: messages by topic and outcome, meshes, peers, scores and RPCs. The rest are about its own insides, such as the sizes of its caches. At most 1000 topics are counted one by one.
- **`rcmgr_peer_memory` and `rcmgr_conn_memory` count bytes that are held**, as `Limits.memory` does. go-libp2p counts what its parts reserve, so the same traffic lands in other buckets, and its `conn_memory` stayed empty in our comparison with 0.55.0 (`interop/usage`).
- **The swarm counts its handshakes for Noise, but no packets.** On connections that the page carries itself, all is counted as in js-libp2p. With `noise()` and `noiseHFS()` in one node,
  a handshake that fails counts for the first of them, as the swarm doesn't say on which one the peers had agreed.
- **`noiseHFS()` is a draft in js-libp2p too**, and ours takes its name, the protocol ID aside. It refuses the option `kem`, for another ML-KEM: ours is the only one. `connection.encryption` tells which Noise a connection has.
- **`noiseHFS()` alone refuses `/noise`, but not WebTransport and WebRTC**, whose encryption is the browser's: the page can't know what key exchange that used. js-libp2p does the same.
- **A DHT peer leaves the table after two requests in a row that failed**, and the table takes only so many peers of one range of IP addresses. js-libp2p has neither rule.
- **An answer of the DHT without a record has at most 16,384 bytes**, as rust-libp2p reads no more unless told to. Addresses are left out first, then peers.
- **`maxEarlyStreams` of WebRTC has no effect**, as no channel comes before the muxer here.
- **Without a FIN_ACK in `finAckTimeout` the data channel is closed.** js-libp2p's `close()` rejects then and leaves it open.
- **The connection monitor ends no connection on which data still moves.** js-libp2p ends it as soon as one ping takes too long, which on a slow line is 5 s: the ping waits behind the data of a large transfer, and that breaks off. Ours looks again with the next ping, and takes packets that the browser counts on a WebRTC connection for a sign of life as well, if there are more than a ping brings. It has one ping at a time on each connection, where js-libp2p's can overlap and end the connection by their number.
- **A page that has lost its place at the relay which it names in `listen` asks for another**, at once, then after pauses of up to 30 s and whenever the browser says that it is online, until its listener is closed. js-libp2p doesn't, so a page that has changed networks can't be called any more.
- **`discoveryFilter` is only used if it is given.** js-libp2p always has one, and asks a relay that it has met only once while the connection lasts.

## Build for browsers

Compared with js-libp2p 3.6.2, by running the same page on both unless it says "read".

- **An Ed25519 key of small or mixed order, a key or `S` that isn't in its one valid form, and a signature whose `R` is the neutral element are refused**, in handshakes, records and `verify`, whichever library the browser has. Where our own code checks, in old browsers and on pages without HTTPS, that `R` passes, as in the native build. Nobody who signs properly makes one.
- **The two halves of an Ed25519 private key are compared when a node starts**, which fails with `InvalidPrivateKeyError`. Reading such a key from bytes works, as finding out takes a promise.
- **Without `libp2p-ed25519.wasm`, Identify sends addresses unsigned.** It is fetched when a node gets its first address. If that fails, the log says so and the node goes on.
- **Without `libp2p-keys.wasm`, peers with RSA or ECDSA keys can't connect.** The file is fetched when the first of them turns up. If that fails, their handshakes fail, a GossipSub peer that passes on a message by such an author is disconnected, as we can't tell whether it is genuine, and the node tries again five seconds later at the earliest. A page that itself calls `sign`, `verify` or `consumePeerRecord` with such a key tries at once. js has those keys from the browser.
- **The numbers in a private RSA or ECDSA key are checked when it signs or when a node starts with it**, not when it is read, and a public ECDSA point off its curve verifies nothing. js does the same (read). The native build refuses such keys when it reads them.
- **`inactivityTimeout` is enforced once a page sets it**, by option or on the stream: an idle stream ends with `InactivityTimeoutError`, as the interface documents. js never enforces it. With nothing set, no stream ends for being idle, as in js.
- **`stream.inactivityTimeout` reads `Infinity` when nothing was set.** js reports 120000 and doesn't act on it. Code that copies the value to another stream, as js's own noise does, would start a time limit nobody asked for if we reported a number.
- **A stopped node refuses dials at once** with `NotStartedError`. js lets them run into their timeout.
- **Error classes are ours.** They have js's names and messages, but `instanceof` with a class imported from `@libp2p/interface` only works if that package is swapped for ours too: nothing is an instance of a class that its maker doesn't have, and we ship none of js's packages. `err.name` works in any case.
- **`addresses.noAnnounce` works.** js documents it and never looks at it (read).
- **`multiaddr()` refuses a value that its protocol can't have**, when it is made. js accepts some and fails later, for example an `ipcidr` above 255.
- **A name in `/dnsaddr` leads to at most 256 addresses.**
- **`maxMessageSize` of yamux, and the options given to `createStream`, count.** js's yamux accepts and ignores them. This only shows when a page uses the muxer itself.
- **A gater that throws, rejects or doesn't answer refuses**, at each of its hooks. An outbound one has as long as the dial, an inbound one `inboundUpgradeTimeout`.
- **The two hooks after the handshake are asked once the muxer is settled too.** js asks the first of them before it negotiates a muxer. No stream is opened or read before both have agreed.
- **A gater gets one object for a connection at all of its hooks**, as with js, and may end it with `close()` or `abort()`. Where the swarm carries the connection, that object can't send or read.
- **A connection that the page carries and that fails to upgrade is aborted** by the upgrader. With js that is up to the transport (read).
- **Decisions that nobody has made yet have a limit**: 32 for each connection, and 256 beside the dials. What goes beyond is refused.
- **A page carries at most 400 connections itself**, over all its nodes, when both Noise and yamux are ours. More are refused with an error. The swarm's connections don't count.
- **What streams of a muxer in the page hold unread counts towards the page's limit of 64 MiB** for all, besides 4 MiB for each as in js.
- **The peer store keeps 4096 peers.** Beyond that it forgets the one that was written longest ago, but none that is connected or has a tag. As in js, one also goes when it is six hours old.
- **A stream that the other side had not finished ends with `StreamResetError` when its connection closes**, even if that closes cleanly. js reports a normal end, so half a message looks like a whole one (read).
