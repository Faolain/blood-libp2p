# p2p.keep

A file for what a node should have again after a restart: the records and provider records that its DHTs hold, its own provided keys, the peers of its table, and the
peers it knows. [`state.blood`](../examples/state.blood) is a whole program.

    n.start_kad(p2p.kad.PROTOCOL, p2p.kad.Config { keep_changes: true }, false)?
    n.start_known(p2p.swarm.KnownLimits {}, true)
    let k = p2p.keep.Keeper.open(mut n, p2p.keep.Config { path: "node.state" })?
    while running {
        let e = n.poll(.Some(k.wait_ns()))?
        k.turn(mut n)?
    }
    k.close(mut n)?

- Without `keep_changes` and the `true` of `start_known`, nothing new gets into the file.
- The node's key isn't in it. Keep that yourself: with another key, most of the file is of no use.
- `turn` writes what has changed since the last one, every 5 seconds, at the end of the file. When the file has grown to twice its size, and by 4 MB, it's written anew
  beside the old one, 256 KB in each turn, and then takes its place.
- When the program is killed, what came after the last `turn` is missing. When the machine loses power, maybe the last half minute: changes
  aren't flushed one by one, because the node would have to wait for the disk. The file itself stays whole.
- A frame that is damaged or cut short is left out, and what comes after it is read. Something that isn't such a file is moved to `PATH.bad`.
- The node checks what comes back as if a stranger had sent it. Whoever can write the file can still name peers for this node to dial, so it's readable and writable by
  its owner alone.
- One program at a time has the file. If `turn` fails, go on calling it: it tries again every half minute, and then writes everything.
- For another storage, use `Node.state_changes`, `state_entries` and `restore_state` directly.

On a virtual machine with 4 CPUs, a full DHT server (215,000 provider records, 31 MB) is read back in a second. Writing the file anew takes 81 turns
of 5 ms on average and 16 ms at most, most of it for flushing.
