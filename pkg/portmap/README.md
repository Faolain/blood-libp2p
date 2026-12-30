# p2p.portmap

Has a home router pass ports on to us, by PCP (RFC 6887), NAT-PMP (RFC 6886) or UPnP (IGD versions 1 and 2). A state
machine without sockets, clock or randomness of its own. `Config.port_mapping` of `p2p.swarm` runs it.

| File | Contents |
|---|---|
| `mapper.blood` | `Mapper`: finds the protocol, asks, renews, watches the router, takes everything back |
| `pmp.blood` | The messages of PCP and NAT-PMP |
| `igd.blood` | UPnP: the search, the router's description, calls and their answers. `p2p.h1` reads the HTTP |

## Driving it

- `Mapper.new` takes our IPv4 address and that of the default gateway, `set_ports` the ports to map.
- Send every `Send` from one UDP socket and pass what comes back to `receive`. For a `Fetch`, connect, send the request and
  pass the answer to `answered`, until `Cancel` or the end. Call `tick` at `deadline()`, and drain `poll()` after every call.
- `Mapped` and `Unmapped` tell what the router says. That is no proof that anybody gets through.
- At the end call `stop` and go on until `is_done`: two seconds at most.

## How it goes about it

- PCP and NAT-PMP are asked together, and PCP wins if it is there; UPnP comes after both. A way that refuses is followed by the next.
  If none works, it rests for 30 seconds, then for twice as long each time, up to an hour.
- **Why PCP, which go, rust and js leave out:** only there does each mapping belong to a secret number. Others on the
  network can neither renew nor delete it, or answer in the router's name without seeing our requests. It costs one more message type.
  The number comes from the node's key, so a node that crashed takes up its old mappings.
- Leases last an hour (`lease_s`) and are renewed at half of that. Every 10 seconds (`watch_s`) a question or two
  show whether the router has started anew or has another address outside. One mapping after the other gets a look or is renewed on that
  occasion, because UPnP has no epoch, and some routers' epochs say nothing.
- A mapping that the router won't renew is withdrawn at once, and all of them if it says that it has no network. Silence alone
  changes nothing until the lease ends.
- The port outside is the same as inside if it's free, or else another one, and stays the same from then on.
- A router whose own address outside is private, shared (100.64/10) or otherwise not public gets no mapping: there is another router
  before the internet. It is asked again later.
- A router that knows only mappings without an end is used only with `Config.permanent`.

## Security

Anybody on the network can answer a search or make up packets, so:

- Only the default gateway counts, by its IP address, and everything goes to it alone. The description and the control address have to
  be `http` on that very address, given as a number, and there are no redirects.
- An answer has to fit the question under way: protocol, port, and with PCP the secret number. NAT-PMP and UPnP have
  nothing of the kind, so there somebody who can fake the router's address on our network can deceive us.
- Bounded: 128 KiB for an answer, 8 KiB for its head, five seconds for each request, four descriptions, four services, 16 ports, a
  minimum of five seconds between two requests for a port, whatever the router says.
- A document with a declaration (`<!DOCTYPE`) is refused, so there are no entities. What goes into a call is escaped.
- A mapping is changed or deleted only if it leads to our own address and port and we made it. With UPnP that is known by
  its description, so `Config.name` should stay the same. One set up by hand for our port is used and left alone.
- The router's word for its address outside is only checked for being public. A hostile router can name somebody else's.

## Gaps

- IPv4 only. Holes in an IPv6 firewall (PCP, or WANIPv6FirewallControl) aren't asked for.
- Announcements that a router sends by itself are not listened for. The watch finds the same within half a minute.
- A router that answers a search from another address than the gateway's, or whose description lies elsewhere, isn't used. Nor is a
  second router behind the first.
- A local firewall that lets in only answers to what went out may drop the answer to a search, which went to a group.
