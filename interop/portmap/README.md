# Behind a home router that opens ports

Everything here runs as root in the VM, in network namespaces without a way out. Never run it, or a node with
`--portmap`, where a real router can hear it without its owner's consent.

- `home.py [CASE[:WAY]...]` puts Blood nodes behind `miniupnpd`, which speaks PCP and NAT-PMP (`all`), NAT-PMP alone (`pmp`), or UPnP version 2
  or 1 (`igd2`, `igd1`), and has go and Blood dial them from outside. What the router really passes on is read from its firewall.
  `silent` and `slow` end a node soon after its router has missed some questions, and behind one that takes 300 ms to answer.
- `home6.py [CASE[:WAY]...]` does it over IPv6, where the router's firewall drops what comes in unasked. The ways are `pcp` and `upnp`. The firewall has to
  drop PCP for the second, for miniupnpd takes it over IPv6 even if its settings say no. It tries dialing before, with and after a hole, renewals, a node that is
  killed, two nodes, a router that goes away, another address, temporary and private addresses, and answers by a stranger.
- `old_router.py` is a made-up router that only takes mappings without an end. Ubuntu has no second program of this kind.
- `beside.py` has go, rust and js do the same, with the programs in `peers/`.

`PM_HOME` is where the programs are. `miniupnpd` is unpacked there from Ubuntu's packages with `dpkg -x`, not installed,
so no service runs and nothing touches the VM's own firewall. `BLOOD_PEER` and `GO_PEER` name the peers, and `PM_PREFIX` lets several runs go side by side.
