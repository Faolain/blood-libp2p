# p2p.mdns

Finding libp2p peers on the local network (`specs/discovery/mdns.md`) as a state machine, and the DNS
message codec it needs. No sockets, clock or randomness of its own.

| File | Contents |
|---|---|
| `discovery.blood` | `Discovery`: queries, answers, the peers seen and their expiry |
| `dnsaddr.blood` | `dnsaddr=` strings; the query and answer for `/dnsaddr/` over ordinary DNS |
| `dns.blood`, `name.blood` | DNS messages (A, AAAA, PTR, TXT, SRV) and names |

## Driving it

- One `Discovery` per network interface, with that interface's addresses. Multicast every `Send` to
  224.0.0.251:5353 or [ff02::fb]:5353 and pass every packet received there to `receive`, this node's
  own included. Call `tick` at `deadline()` and drain `poll()` after every call.
- Send from port 5353. Don't drop packets from other ports: rust-libp2p sends from a random one.
- `stop` queues a goodbye. Drain `poll()` once more before closing the socket.
- On a private network, set `Config.service` to `private_service(psk.fingerprint())`.

## Rules worth knowing

- mDNS has no authentication. `Found` is a hint; only dialing the peer proves who it is.
- Loopback, relayed and non-`.local` DNS addresses are neither sent nor accepted. Addresses for browsers
  are accepted but not sent. `Config.loopback` is for tests on one machine.
- Each kind of answer goes out at most once a second, whatever the number of queries.
- Packets stay within 1452 bytes. More addresses make more packets, not bigger ones.
- An address whose TXT string would be over 255 bytes isn't announced.

## Gaps

- Not a general mDNS responder: no probing for name conflicts (names are 32 or more random characters), no
  unsolicited announcements, no known-answer suppression, no unicast replies.
- Names are written without compression.
- `dnsaddr_query` has no EDNS or TCP fallback. A cut-off answer is reported as none.
