# What was tested, and what wasn't

As of 30 December 2026, with Blood 0.0.28, go-libp2p 0.55.0, rust-libp2p 0.57.1 and js-libp2p 3.6.2, the newest at that time.

## Tested

| What | Result |
|---|---|
| The tests of all packages, on Linux x86-64 and on macOS with Apple silicon | all pass on both |
| The programs of [Getting started](GETTING-STARTED.md) against each other, on both systems | all pass |
| Every pair of go, rust, js and Blood over QUIC, TCP with Noise, TCP with TLS, and WebSocket with Noise | all 173 supported cases on each |
| Gossip through a hub of mixed peers, private networks, rendezvous with rust | all pass, no message lost or doubled |
| gossipsub 1.0 to 1.3, every pair of implementation and version, and partial messages with go and rust | all pass |
| Provider records in the DHT, in every pair | 297 of 300; the three went from rust to js |
| The DHT next to go, with 1950 go servers and 50 of ours | all of the 20 nearest peers found; with 30% of the peers gone 3.8 s for a lookup, go 10.0 s |
| Post-quantum key exchange (X25519MLKEM768) in TLS over TCP | go, rust and js all choose it, as dialer and as listener; OpenSSL too. Our ML-KEM-768 gives NIST's results, and is [unaudited](../pkg/mlkem/README.md) |
| The draft of the same for Noise, off by default | works with the drafts of js and rust, which aren't released; in a browser, over WebSocket and relays, with js's |
| WebRTC Direct with go, js, rust, Chrome, Firefox and WebKit | all but one case with rust |
| WebTransport with go, Chrome, Firefox and Safari | all pass |
| Calls over a relay, through 16 pairs of simulated routers, over TURN by UDP, TCP and TLS | pass where the routers allow it: [the table](../interop/webrtc/README.md) |
| Port mapping (PCP, NAT-PMP, UPnP) behind a simulated router | all pass |
| AutoTLS against a test authority, and with Let's Encrypt and `libp2p.direct` | certificates obtained and renewed, all dials right |
| HTTP on streams and over HTTPS with go, js, node and curl | all pass with Blood as the client; `known()` in `interop/http/trials.py` names cases that fail elsewhere |
| TLS sessions resumed, off by default, with go, rust and js over QUIC and TCP, also on several threads | all connect, and the peer is always the right one |
| QUIC on several threads with helpers, off by default, with go, rust and js, and under ThreadSanitizer and AddressSanitizer | all 173 cases pass, no reports |
| 24 hours with 345,589 peers that came and went | no crash, and memory levelled off at 17 to 39 MB |
| 78 hours with 1,131,750 visits by Blood peers, ended on 2 January 2027, with a build from 29 December on Blood 0.0.25. One node was restarted from its saved state after 67 hours | no crash, all of these visits connected, and memory levelled off at 17 to 36 MB |

### On real devices

- **Home router to a cloud host:** hole punches worked 72 of 72 times, over QUIC, TCP and WebRTC.
- **An Android phone with Chrome:** calls over a relay on Wi-Fi and mobile data, WebTransport and WebRTC Direct over IPv4 and, on mobile data, IPv6. After a change between the two networks
  a call between two of our pages went on in 21 of 22 cases, after 4 to 9 s of silence. Once it was lost and dialed anew.
- **An iPhone with Safari 27:** a call to Chrome on a Mac over a go-libp2p relay went on through 3 of 3 changes between Wi-Fi and another phone's hotspot, after 8.9 to 9.9 s of silence, and through 7 s in the
  background. It was the same connection and stream throughout, and no byte was wrong. Somebody else ran this, with a page of their own.
- **Safari 26 on a Mac:** WebTransport, WebRTC Direct and calls.

### Browsers

`web/test/verify.sh` runs 58 groups of tests in Chrome, Firefox and WebKit, among them js-libp2p's own tests. All pass, with the differences that [`known.mjs`](../web/test/known.mjs) lists.
One of them, `behind`, floods a page with data and fails when the machine is overloaded, with js-libp2p in the page too. So may `hostile` and `slow`, which have limits in seconds.
[The comparison](BROWSER-API.md) goes through js-libp2p's API member by member. Two of js-libp2p's examples and Helia run on it by changing imports.

In three of the groups the peers misbehave: they stall, flood the page, name others than themselves, and send what is broken at every layer, one thing at a time and
then for a minute at random. An honest peer has to be answered all along, the page has to stay within its limits, and nothing may be left. Another group has a gater that refuses,
fails or never answers, at each stage on each transport. These are our own tests. Nobody else has reviewed the module.

## Not tested

- **Production.** Nobody has used it in an application for real yet.
- **The QUIC shim under the sanitizers on macOS.** That check runs on Linux only.
- **More than 78 hours** without a stop, and any long run with [helpers](../pkg/swarm/README.md#helpers-for-quic) or with TLS sessions resumed.
- **Two home networks**, with a hole punch between them.
- **A router that really opens ports.** The one we asked offers none of the protocols. [You can help](FIELD-TESTS.md#1-router).
- **More on an iPhone:** its own mobile data, a longer time in the background, WebTransport and WebRTC Direct. [You can help](FIELD-TESTS.md#2-iphone).
- **Opening the IPv6 firewall of a real home router.** It works with miniupnpd, which many of them run, in a simulated network.
- **Real network cards at full speed**, and long distances.
- **ICE restarts with other implementations.** libp2p has no protocol for them, so ours works only between two nodes of ours. It is on in web pages and off in native nodes.
- **ICE restarts between a real phone and a native node.** They pass on one machine, with paths that really break, in Chrome, Firefox and WebKit.
- **AutoTLS over months**, at the usual time of a renewal.

## Missing

- Dialing WebTransport servers that have a certificate from an authority, and no hash in their address, from a web page. Native nodes can
- TURN over TLS 1.2
- Post-quantum key exchange with Noise as the others will have it. The specification is a draft, and so is ours, off by default. TLS over TCP, QUIC,
  WebTransport and WebRTC have it
- Post-quantum signatures: no key type of libp2p has them yet
- In a browser: what the [comparison](BROWSER-API.md) marks as different or missing
