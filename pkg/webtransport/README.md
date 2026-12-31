# p2p.webtransport

libp2p over [WebTransport](https://github.com/libp2p/specs/blob/master/webtransport/README.md), as a listener
and as a dialer: the certificates, the addresses, and a `Session` that brings up HTTP/3 (`p2p.h3`) and proves
with Noise (`p2p.noise`) who both sides are. Sans-I/O. The QUIC connection is the caller's.

- `Certificates` follow from a secret and the time, so addresses outlive a restart. Each is valid for 14
  days, and in use from an hour after its start to an hour before its end.
- `listen_address` and `dial_target` make and read `/quic-v1/webtransport/certhash/...`. An address without any
  certhash needs a server with a certificate from an authority: see below. One with certhashes but none of SHA-256 isn't dialed.
- `Session` names the streams it `owns`. Once `Opened` announces a stream, it is an ordinary libp2p stream,
  and its bytes don't pass through here.
- Datagrams do pass through, in whole QUIC frames: `receive_datagram` takes one, `datagram_head` says what comes first
  in one of ours. 16 of them, 16 KiB in all, may wait until Noise has proven who sent them.

## With or without a certhash

The address decides how the server's certificate is checked, and neither way ever stands in for the other:

- **With `/certhash`** it must be one of those named, alone, valid now and for 14 days at most. A good certificate from an authority
  doesn't help if its hash is another one.
- **Without** it must lead to an authority in `Config.web_roots` of `p2p.swarm`, be valid now, and be for the name in `/sni` or `/dns`, or, if the
  address has only an IP address, for that. This is what a browser does without `serverCertificateHashes`. `Endpoint.web_dial_trusted` of
  `p2p.quic` checks it with Anomaly's `tls`, as `/wss` does, before we send anything of ours.

Either way Noise proves the peer ID, and there the server has to name the hashes of its certificates, as the spec demands. Without a certhash in the
address, the hash of the certificate that we saw has to be among them. Otherwise somebody with another good certificate for the name could
sit in between. So a proxy that ends TLS in front of the node can't be used, and a server that names none is refused.

## Where the spec and today's peers differ

- **Path of an address.** The spec writes `/quic/webtransport`, everybody uses `/quic-v1/webtransport`. So do we.
- **Addresses without a certhash** are in the spec, but go-libp2p 0.55 neither dials nor serves them, and js-libp2p 3.6
  drops them before it dials. With both changed to do it they work with ours (`interop/webtransport/authority`). The code for it that go has
  but doesn't use names no hash in the Noise handshake, so there the change adds that.
- **Draft.** The spec names draft 2. go and Chrome have moved on, and old clients haven't. We announce
  drafts 2, 7, 13 and 15 at once.
- **Client settings.** Draft 2 wants WebTransport announced by both sides. go-libp2p v0.43 leaves it out as a
  client, so a listener goes by the request alone.
- **Certificate.** Chrome 151 refuses one without X.509 extensions, which RFC 5280 allows. Ours has keyUsage.
  Firefox 162 takes it too. Safari is untested.
- **Reset codes.** We send the application's code. go always sends 0 and drops ours.
- **What the server announces.** Draft 15 wants HTTP/3 datagrams and reset_stream_at from both sides. libp2p sends
  no datagrams and loses nothing without the other, so a dialer doesn't insist. go does, and refuses such servers.
- **Datagrams are announced even when they are off.** go's client and server turn away whoever doesn't, so with
  `Config.datagrams` at 0 we announce them all the same, and drop what comes. That is allowed, because a datagram may
  always get lost, but a peer can't tell that nobody listens. `/quic-v1` announces them only when they are on.
- **DATAGRAM capsules** on the session's stream (RFC 9297) are skipped. They are for connections without QUIC's own
  datagrams, which draft 15 doesn't allow.
- **Origin.** A listener ignores it. Noise says who dials, no cookies are involved, and every page may dial.
- **Noise before the answer.** The spec says a client should not wait for the CONNECT response. We don't; go does.

## Driving it beside /quic-v1

One UDP port and one `p2p.quic` endpoint serve both, told apart by ALPN (`libp2p` or `h3`), as in go.
`Hub` in `pkg/engines/hub.blood` does all the rest. `pkg/engines/quic.blood` drives it, by these rules:

1. Listening on `/webtransport` calls `Hub.listen` on the endpoint of that port, new or there already.
   The secret must be derived from the host key and used for nothing else. The address is `listen_address`
   with `Hub.certhashes`. Listening on `/quic-v1` alone must not call it. `Hub.serve` is the same with a certificate
   from an authority, and then there are no certhashes. Call it again to renew the certificate.
2. Dialing: `dial_target`, then `Hub.dial`. For a target without certhashes, first give the endpoint its authorities with `web_trust`. The numbers of connections are the endpoint's, so they don't clash.
3. `Hub.poll` replaces the endpoint's `poll`. `Connected`, `Stream` and `Closed` mean the same as those of
   QUIC, and `Other` is QUIC's own. A connection reports `Connected` only after Noise, and nothing before it.
4. For web connections `open`, `reset` and `close` go through the hub. `read`, `write`, `close_write` and
   `streams_left` stay with the endpoint. Streams need no other security or muxer, only multistream-select.
   `Hub.send_datagram` and `Hub.datagram_room` serve both kinds of connection, as does the event `Datagram`.
5. Wake up for the earlier of both deadlines and call `Hub.tick` at least every few minutes. When it says true,
   the certificates changed: announce the new addresses. Open connections go on.
6. `Hub.close` first tells the peer in the session. The hub says nothing more about the connection, but it
   takes until the peer's acknowledgement to go, or half a second. What is queued on other streams may be lost.
   A node that stops should keep serving the endpoint while `Hub.is_closing`.

The endpoint counts a web connection as an unfinished handshake until Noise is done, so its limits per host
apply, and the peer can send 64 KiB in all. The hub ends a connection that takes over 10 seconds, also if only the
server's answer to the request is missing by then. The dialer is `Connected` without it, as the spec says.
