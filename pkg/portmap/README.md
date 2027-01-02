# p2p.portmap

Has a home router pass ports on to us, by PCP (RFC 6887), NAT-PMP (RFC 6886) or UPnP (IGD versions 1 and 2), or open its firewall
for our IPv6 address, by PCP or UPnP (WANIPv6FirewallControl:1). A state machine without sockets, clock or randomness of its own. `Config.port_mapping` of `p2p.swarm` runs it.

| File | Contents |
|---|---|
| `mapper.blood` | `Mapper`: finds the protocol, asks, renews, watches the router, takes everything back |
| `pmp.blood` | The messages of PCP and NAT-PMP |
| `igd.blood` | UPnP: the search, the router's description, calls and their answers. `p2p.h1` reads the HTTP |

## Driving it

- `Mapper.new` takes our address and that of the default gateway, both IPv4 or both IPv6, `set_ports` the ports to map. A machine with
  both has two of them.
- Send every `Send` from one UDP socket and pass what comes back to `receive`. Over IPv6, use one more, bound to our link-local
  address, for the search, because the router answers from an address of the same kind. For a `Fetch`, connect from our address, send the request and
  pass the answer to `answered`, until `Cancel` or the end. Call `tick` at `deadline()`, and drain `poll()` after every call.
- `Mapped` and `Unmapped` tell what the router says. That is no proof that anybody gets through.
- At the end call `stop` and go on until `is_done`: `STOP_NS`, 5 seconds, at most, and far less if the router answers.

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

## Which settings to choose

- **`lease_s`: keep the hour, unless an open port after a crash worries you.** It is open for nothing then, as a rule: no program listens behind it. It matters
  if another one comes to use the same port. A node that runs again takes its mapping up, and one that ends in the normal way closes it.
- **For a VPN or the like we suggest `lease_s: 600`**, renewed every 5 minutes. We advise against the 60 seconds that go uses: a router that is silent for
  a moment could then close a port in use, and it is asked every 20 seconds. go's own source calls that perhaps outdated. This is advice from reading, not from a trial.
- **`permanent`: leave it off.** A crash would leave the port open for good. Nodes behind a router that knows nothing else are still reached through hole punching
  or a relay. If somebody needs more, make it a choice of theirs, with a warning.

## Holes for IPv6

The same machine, with these differences:

- `Mapping.external` is our own address and port. Our address has to be a public one, and the caller sees to that. A PCP router that
  names another address is `Broken`, and gets its hole back.
- PCP's MAP is the same message. With UPnP it is `GetFirewallStatus` and `AddPinhole`. NAT-PMP knows nothing of IPv6.
- **A pinhole is renewed with `AddPinhole`** and not `UpdatePinhole`. The specification has the router find the one that is
  there and answer its number (2.6.3.3). The other call takes only the number, and after the router has started anew, that may be
  somebody else's. For the same reason the number is asked for once more before `DeletePinhole`, with a lease of 10 seconds.
- A router that gives another number each time opens another hole each time. It is asked only when half the lease is over. At the end
  only the last one is closed, and those before it run out with their leases: their numbers may be somebody else's by now.
- **A hole that the router won't close gets a last lease of 10 seconds.** miniupnpd 2.3.4 with nftables forgets PCP's secret number of
  a hole when it renews it, and then says that we aren't authorized to end it.
- If the firewall is off, the fault is `NoFirewall`: peers may get in without us. If it allows no holes, it is `Refused(703)`.
- When our address changes, make a new `Mapper`. From the new address nothing can be done about the old one's holes, so they run out.

## Security

Anybody on the network can answer a search or make up packets, so:

- Only the default gateway counts, by its IP address, and everything goes to it alone. The description and the control address have to
  be `http` on that very address, given as a number, and there are no redirects. Over IPv6 a router has several addresses and may name one
  that we don't know. Then we ask at the one that we know all the same, and only tell it the name.
- An answer has to fit the question under way: protocol, port, and with PCP the secret number. NAT-PMP and UPnP have
  nothing of the kind, so there somebody who can fake the router's address on our network can deceive us.
- Bounded: 128 KiB for an answer, 8 KiB for its head, five seconds for each request, four descriptions, four services, 16 ports, a
  minimum of five seconds between two requests for a port, whatever the router says. A lease of less than ten seconds counts as none.
- A document with a declaration (`<!DOCTYPE`) is refused, so there are no entities. What goes into a call is escaped.
- A mapping is changed or deleted only if it leads to our own address and port and we made it. With UPnP that is known by
  its description, so `Config.name` should stay the same. Pinholes have none; they count as ours if they lead to our address and port. One set up by hand for our port is used and left alone.
- The router's word for its IPv4 address outside is only checked for being public. A hostile router can name somebody else's.

## Gaps

- A mapping whose renewal the router refuses is forgotten at once. If it still stands there, it isn't closed at the end, but runs out with its lease.
- Of the machine's IPv6 addresses only one gets a hole. A second network at the same time gets none.
- An IPv6 firewall on the machine itself, or a second router behind the first, stays shut.
- Announcements that a router sends by itself are not listened for. The watch finds the same within half a minute.
- A router that answers a search from another address than the gateway's, or whose description lies elsewhere, isn't used. Nor is a
  second router behind the first.
- A local firewall that lets in only answers to what went out may drop the answer to a search, which went to a group.
