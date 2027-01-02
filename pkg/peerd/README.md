# p2p.peerd

A libp2p peer on the command line, made for running against other implementations. Its options and
its JSON output are those of `interop/README.md`; the events describe what `p2p.swarm` reports.

It runs `--do ping`, `--do identify`, `--do echo` (random bytes there and back, `--count` times `--bytes`), `--do gossipsub`, `--do kad`
(`kad-put` and so on), `--do relay`, `--do autonat`, `--do dcutr` and `--do perf` with all benches, over TCP or WebSockets
(`--transport ws` or `wss`) with Noise or TLS (`--security`) and yamux, over QUIC (`--transport quic`), WebTransport
(`--transport webtransport`) or WebRTC (`--transport webrtc-direct`). It needs the native libraries of `p2p.quic` and `p2p.webrtc`. `--psk` joins a private
network over TCP or WebSockets. `--listen` takes several addresses with commas between them.
`--transport wss` needs `--tls-cert` and `--tls-key` to listen, and `--tls-ca` to trust another authority than
those of this machine when dialing, or for a TURN server; all are PEM files. With `--transport webtransport` the same options have it listen with that certificate instead of its own,
and dial addresses without a `/certhash`. `--mdns find` prints peers on the local network as `found` and
`expired`, `--mdns dial` dials them too, and `--mdns loopback` stays on this machine. `--external ADDR` names an address to tell peers about, for a listener behind a proxy. `--portmap LEASE[/WATCH[/permanent]]`, in seconds, has the
home router pass the listeners' ports on over IPv4 and let them through its firewall over IPv6, and prints `mapped`, `unmapped` or `no_port_mapping` with `over` (`ip4` or `ip6`); that changes the router's settings. A listener with `--relay` takes a slot
there. `--transport webrtc` is for `ping`, `identify`, `echo` and `perf`: a listener needs `--relay` and prints the address to call, and
a dialer first prints the relayed connection and then the one that counts. With `--listen` and `--relay` a dialer listens and takes a slot of its own before it calls. `--stun IP:PORT` names a STUN
server, `--webrtc-restart 1` lets calls with nodes that have it too get a new path when theirs dies, `--turn USER:PASSWORD@IP:PORT` a TURN server, with `/tcp` or `/tls/NAME` behind it for the way there and commas between several, and `--private 1` lets calls and punches use private addresses. The certificate is a new one each time. `--do dcutr` prints `punched` or `punch_failed`, and `--do autonat` prints `autonat` with `reachable`.
`--autotls CA,BROKER,DOMAIN` has a listener get a web certificate for its peer ID, and prints `certificate` and `certificate_renewed` with
the time of its end (`until`), `certificate_failed` with the reason and the seconds to the next try, and `certificate_expired`, each followed by the addresses. A fourth part,
`short`, tells others the address as `/dns4/NAME`. Both servers have to be named: none is used by default, for a certificate from a public
authority is on public record for good, with the peer ID. `--autotls-file` keeps the keys and the certificate between runs, readable by this
user only. The node asks for nothing until three others have reached it, so with this option `--peer` takes several peers with commas
between them, which are asked with AutoNAT. `--agent` is the name that peers, authority and broker see.
`--do rendezvous` makes a listener a rendezvous point, which takes registrations of `--min-ttl` seconds or more, and `--do fetch` has it answer
for `--key` and join `--topic`. A dialer does `rendezvous-register`, `rendezvous-discover` or `fetch-get` once. A listener with one of the first two
stays registered in the namespace `--key` at the point in `--peer`, for `--ttl` seconds at a time, or searches there every 5 seconds and
keeps `--count` of the peers connected; it prints `rendezvous` as a dialer does, and `no_rendezvous` with the reason when something fails.
`--do http` serves and asks over HTTP, on streams or over HTTPS, with the options in `interop/http/README.md`.
`--metrics IP:PORT` serves `/metrics` on loopback and prints `metrics` with its `url`; `on` counts without telling anybody.
`--congestion bbr` sends over QUIC and WebTransport by BBR instead of CUBIC.
`--seed @FILE` reads the identity from a file, so that it isn't on the command line.
Private addresses are punched only when listening on none or on loopback. Any other behaviour ends with an `error` event of stage `unsupported`. Both message ID schemes of
`--msgid` are the same here.

For gossipsub, `--gossip-versions 1.3,1.1` limits the versions, `--parts supports` or `--parts requests` turns on partial messages,
where `--have` is the parts to start with, `--test-extension 1` turns on the test extension, and `--settle` is the
time in ms from the first subscriber to our message. A listener dials the addresses in `--peer`, too. `--gossip` takes finer controls, with commas
between them: `mesh=D`, `filter=PATTERN`, `gater`, `replay`, `relay`, `validate=MS`, `batch=N` and `trace=FILE`.

Names in addresses are resolved with the servers in `/etc/resolv.conf`.

A listener notices SIGTERM and SIGINT within 50 ms.
