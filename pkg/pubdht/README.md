# p2p.pubdht

A program that reads the public DHT as a client, made for comparing with go. It asks for IPNS records, providers
and peers, and writes nothing to others: it is no server, stores and announces nothing, and doesn't correct
outdated records (`correct_others: false`).

`ipns.blood` is also the example of an application's validator. IPNS is defined by IPFS, not by libp2p, so
`p2p.kad` has only `/pk/` built in, like js-libp2p. The validator follows the
[IPNS record specification](https://specs.ipfs.tech/ipns/ipns-record/): size, signature, name, end, and agreement
of the old fields with the signed ones. Records that only old readers can check (signature version 1) are refused.

Some live records end in the year 9012 or so, beyond what `std.time.Timestamp` can express, so `Moment` reads them.

`interop/extra/pubdht.py` runs this next to `interop/peers/go/cmd/pubdht`, with the same questions at the same time.
Its output names peers of strangers, so it has to stay in the VM; `pubdht.py show` prints only counts. Keep the rate low.
