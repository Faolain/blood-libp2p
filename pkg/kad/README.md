# p2p.kad

The Kademlia DHT of `specs/kad-dht` (`/ipfs/kad/1.0.0`) as a state machine: no sockets, clock or
randomness of its own.

| File | Contents |
|---|---|
| `dht.blood` | `Dht`, its `Config` and `Event`s, starting queries |
| `query.blood` | running queries: answers, timeouts, quorum, corrections, refresh and re-announcing |
| `server.blood` | answering requests |
| `lookup.blood` | one iterative lookup |
| `table.blood`, `key.blood` | k-buckets, the XOR key space |
| `announce.blood`, `known.blood` | announcing many keys, and what recent searches have shown of the network |
| `optimistic.blood` | announcing one key without waiting for the end of the search, and how large the network is |
| `store.blood` | records and provider records, bounded, with expiry |
| `keep.blood` | giving out what there is, and taking it back after a restart |
| `validator.blood` | record rules per namespace, `/pk/` built in |
| `tally.blood` | requests and answers counted by kind, for metrics |
| `message.blood`, `addrs.blood` | the Protobuf messages, and checking addresses peers send |

## Driving it

- Call `tick(now_ns)` with the current time before any other call, and again at `deadline()`. Drain
  `poll()` after every call.
- `SendRequest` means: reach the peer, open a stream for the DHT protocol, write the bytes with a varint
  length in front. With `reply`, hand the answer to `response`; without, close the stream and call
  `delivered`. Anything that goes wrong is `failed`. If the request has to wait for its turn first, call `sent_late` when
  it goes out. `Cancel` means the answer is no longer wanted.
- `SendBatch` is the same without `reply` and with several messages, whose lengths are in the bytes already. Only
  `announce` causes it.
- `request` answers a peer's request. An error means resetting the stream.
- Call `peer_identified` after identify, saying whether the peer offers the DHT protocol, and from which
  address it is connected. Only peers that do offer it and have a direct connection enter the table.
- Offer the protocol to peers only while `is_server()`. `Config` has no protocol name, so a private DHT
  only differs in what the caller negotiates.

## After a restart

`Dht` gives out what it has as entries of a key and a value, both bytes, for any storage: records and provider records that it holds, with their time
of expiry by the wall clock, its own provided keys with the time of the next announcement, and the peers of its table with their direct addresses. `p2p.keep` has a
file for them.

- With `Config.keep_changes`, `changes(most, unix_s)` has what is new since the last call: an entry that has changed often comes once, with `.None` as its value
  if it's gone. A server with many entries can so write a little at a time. If nobody calls it, the notes stop at 65,536 entries and `lost` asks for a new pass. Not in a build
  for browsers.
- `entries(mut pass, most, unix_s)` goes over everything, a part at a time, also while the DHT runs.
- `restore(key, value, unix_s)`, before other peers come, takes an entry back or answers false. It trusts the storage no more than a peer: validators,
  limits, shares and address rules hold, and no entry lasts longer than a new one would.
- The peers of the last run don't come into the table. They are asked for a sign of life, and searches may begin with them until the table has others. Overdue announcements
  wait for that, two minutes at most.
- When the table shrinks to less than half of what was given out, its old peers stay in the storage: this node may only be cut off.
- Records in `outside_names` aren't kept, because whoever judges them isn't there yet at the start.

## A DHT for the local network

`Config.lan_only` turns `public_only` around: only private addresses are taken, given out and announced, and those in the networks of `set_nets`. Names aren't, nor
loopback addresses. The limits for address ranges don't count here. `p2p.swarm` runs such a DHT beside the other: `start_lan_kad`.

## Rules worth knowing

- Records are only kept, returned or believed if a validator for their namespace accepts them.
- `ADD_PROVIDER` only counts for the peer that sends it.
- What we store ourselves always has room. One peer may hold only so much here (`StoreLimits`), and when
  all is full the key farthest from our ID makes way.
- Addresses and providers in a search come from strangers, so no answer can crowd out the others: see
  `name_addrs` and `add_found`.
- A bucket holds two peers from one IPv4 /16 or IPv6 /32, and the table three, by the address they are
  connected from. When there are more, the nearest to us stay. Private addresses only count with
  `public_only`. `range_per_bucket` and `range_per_table` change that.
- Answers stay within 16 KiB, rust-libp2p's default limit, unless a record needs more. Up to 4 MiB is read.
- The store fills for two days, as that's how long entries last. A new key with one provider takes about 270 bytes of memory,
  so a busy server grows by megabytes in its first hours and stops at `max_provider_keys`, near 5 MB with the defaults and
  one provider each. `StoreLimits` counts a little more than that.
- `public_only` drops private addresses that peers send. Set it on the public DHT. Without it a hostile
  peer can have this node dial inside its own network.
- After a get, peers with a worse record or none are sent the best one. `correct_others: false` turns that off, for a
  node that only reads.
- A value held here counts towards a quorum. `quorum` 0 asks all `k` nearest peers. With 1 the first
  holder's record is taken, which is an old one if that holder is behind. go-libp2p waits for one answer more than its
  quorum, so 2 does here what 1 does there.
- A search doesn't wait long for silent peers: `Pace` in `lookup.blood` has how long the others take.

## With other storage

A program can keep the table and searches here and hold records and providers itself, as the browser build does. `known` and `known_version` tell
who is in the table, `is_ping` tells a check of a member from a search, and `forget` drops a peer at once.

## Announcing many keys

`start_provide` searches for the 20 nearest peers of its key and tells them. `announce` is for more than a few keys:

- A search that has found the nearest peers of one key has found everybody in that part of the key space. Keys whose
  nearest peers are all known that way need no search. So there is at most one search for each key, and in a network of N servers about N/12
  for any number of them. It is the keys themselves that are searched for, so nothing is asked that isn't of use.
- Up to 100 keys go to a peer on one stream. A key counts as announced once half of its peers have closed the stream, and a
  peer that fails has its place taken by the next nearest. If nothing works, the keys wait 10 seconds and
  up to 5 minutes, or until the table grows.
- All keys come again in every `provide_interval_ns`. The wall clock and the distance between key and own ID say when, so the
  work is spread and neighbours come together. A new key therefore comes a second time before a whole interval is over. What
  missed its turn, because the node slept or had no network, comes as soon as it can.
- With `keep_changes` the keys are among the entries that survive a [restart](#after-a-restart). Without it, save `announcements()` now and then and give it to `resume_announcing`: the keys, and when each was
  last announced. Nothing else has to be kept. With `told_unix_s: 0` a key is announced at once.
- `AnnounceLimits` has how many keys there may be, and how many searches and peers at a time. What is known of the
  network is forgotten 10 minutes after the search that found it.

`optimistic_provide` is for a single key that has to be out soon. `start_provide` then tells peers as soon as they are
probably among the nearest, by an estimate of the network's size from the last searches, and reports `Provided` once 15 have
taken it. The search goes on unseen and tells the rest of the nearest, so for a second or so fewer have the record. The first five searches of a node
give no estimate yet, and work as without the option.

## Gaps

- No disjoint lookup paths, which rust-libp2p has: whoever has many addresses and controls the peer IDs
  near a key can still surround it. Providers and the peers named in an answer aren't limited by range.
- Whoever has many peer IDs can still fill the stores with keys near ours, share by share.
- When a key has its 20 providers, more are refused, so 20 hostile IDs can hold a key until they expire.
- No IPNS validator, because IPNS belongs to IPFS. Add one through `Config.validators`, as `pkg/pubdht` does. A DHT
  server on the public network needs one, or it refuses the IPNS records that others bring.
- Published records aren't republished. Provider announcements are.
