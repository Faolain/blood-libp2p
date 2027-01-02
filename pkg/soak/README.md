# p2p.soak

A node under a load of peers that come and go, for watching memory over hours and days.

- `soak node` runs one node with the transports and services of `--on`. Every `--every` seconds it writes a line of JSON:
  what the system and the allocator say (`rss`, `heap_used`, `heap_size`, `heap_free`), what has happened, and
  `Node.counts`: how many of everything the node keeps.
- `soak churn` sends short-lived peers to nodes. Each has a fresh identity and, with `--spread 1`, an address of its own,
  so that days of strangers pass in minutes. One in `--vanish` leaves without a goodbye.
  With `--rest N` it waits after every N peers until all are gone and writes down `heap_used`: what grows from one such line to the next is kept for ever.

`--congestion bbr` has both send over QUIC and WebTransport by BBR instead of CUBIC.

`soak node --state FILE` keeps its state in a file by [`p2p.keep`](../keep/README.md), and has it again after a restart. FILE.certificate beside it
is for WebRTC Direct: its hash is part of the address, so with a new one those who know the old address can't connect.

`heap_used` tells a leak from fragmentation: it has only what is handed out. Blood keeps small freed pieces for itself, and those
count as handed out, but they have a limit.

`interop/soak/network.sh` makes a network without a way out in which `--spread 1` works, and `interop/soak/soak.py` runs several
nodes for days, with peers of go, rust and js, and sums up. Nodes take any record from anybody, so this is only for closed networks.

Linux with glibc only (`mallinfo2`, `/proc`); elsewhere the numbers of the allocator and the system are 0.
