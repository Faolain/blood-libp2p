# p2p.gossipsub

Pubsub as a state machine: floodsub (`/floodsub/1.0.0`) and gossipsub 1.0 to 1.3
(`/meshsub/1.x.0`). It opens no sockets and reads no clock. The caller passes in time and a seed, and
drains [`Router.poll`](router.blood).

```blood
let r = p2p.gossipsub.Router.new(move cfg, seed, now_ns, unix_s)?
r.peer_connected(peer, .V12, .Outbound, ip, now_ns)
let _ = r.subscribe("news", now_ns)
r.receive(peer, rpc, now_ns)?          // one RPC body, without its length prefix
r.heartbeat(now_ns)                    // every Config.heartbeat_interval
while r.poll() is .Some(e) { .. }      // Send, Validate, Message, Subscribed, Unsubscribed, Connect,
                                       // Partial, TestExtension
```

- **RPC bodies.** `Send.rpc` and `receive` carry bodies; frame them with `p2p.multi.put_frame` and
  `take_frame`, with `Config.limits.rpc_bytes` as the maximum.
- **Validation.** With `Config.validate`, a message waits for `Router.validated` (accept, reject or
  ignore) before it is delivered or forwarded. Signatures are checked first either way.
- **Overload.** `receive` fails `Busy` while `max_events` events wait: poll, or drop the RPC. If a
  peer's stream cannot take what is sent, drop RPCs and report it with `slow_peer`.
- **Message IDs.** Go, Rust and JavaScript have different defaults, and gossip needs one scheme for
  everyone in a topic. The default is the spec's and Go's; `IdScheme` has the others.
- **Scoring** is off until `Config.score` is set, and needs parameters per topic to mean much. The
  defaults are rust-libp2p's.
- **Peer exchange.** `Connect` carries addresses only from a verified record. Without scoring, offers
  count only when they answer our own GRAFT.

## Versions, and 1.3

`Config.versions` lists what to speak, 1.2 and older unless you change it. 1.3 is 1.2 with a place for extensions,
which each side names in the first message on its stream. Without any it does nothing, so it is offered only when
an extension is on, or when `versions` has `.V13`. A peer with an older version sees no difference.

- `Config.partial` turns on Partial Messages, for large messages of which peers have most already. The
  application defines what a part is, chooses topics with `set_partial`, says what it has with `offer_partial`,
  and sends parts with `send_partial` to those that `partial_peers` names.
  [partial.blood](partial.blood) begins with an example. A peer that wants parts gets no whole messages from us in that topic.
- What `Partial` brings is unchecked. `PartialConfig` limits its size and number and the memory for it, for
  each peer; `judge_partial` tells the score what it was worth.
- `Config.test_extension` is the spec's extension for trials. It shows that both sides have it.

A peer's extensions belong to its stream to us. A caller that has several streams or versions for a peer passes
RPCs in with `receive_on`, and reports with `stream_closed` and `stream_reopened` what becomes of the streams.
`receive` is for one stream of the same version as ours.

## Finer controls

All of these are off, and cost nothing, unless you set them.

- **One topic** ([topics.blood](topics.blood)): `Config.topics` gives a topic its own mesh size, message size, signature policy, message IDs,
  validation with its time limit and number of waiting messages, IDONTWANT threshold and flood publishing, and can close it to
  all but some peers. `configure_topic` changes these later, `set_topic_score` the score.
- **Topics that count**: `Config.filter` takes names, patterns such as `/chat/*/v1`, and a function. We can't join any other, and what
  peers say about others is not kept. `limits.subscriptions` and `max_topics_per_peer` limit how many a peer can name. go's filter by regular expression
  is a function here: this package doesn't depend on `pkg/regex`.
- **Relays**: `relay` passes a topic's messages on without handing them to the application.
- **Verdicts that are late**: a message waits for `validate_timeout`, and is then ignored: nobody is blamed.
- **The peer gater** ([gater.blood](gater.blood)), go's: once a third of the messages finds no room to wait for a verdict, those of addresses that sent mostly
  duplicates and junk are dropped before their signatures are checked, at random and the more the worse they were. Control messages still count.
- **The replay guard** ([replay.blood](replay.blood)) refuses messages that `seen` has forgotten, by the sequence numbers of their authors. It needs
  signed messages, and authors whose numbers grow: go, rust, js and we start from the clock. An author that starts again
  with a clock that is behind stays unheard until it catches up.
- **Publishing** ([publish.blood](publish.blood)): `publish_with` floods or not, fails when too few peers would get the message, or signs for another key.
  `publish_batch` sends each peer several messages in a different order, so that all of them are soon out.
- **Networks of their own**: `protocol_ids` names the protocols differently.
- **P6** leaves out the ranges in `ip_colocation_subnets`.
- **Traces** ([trace.blood](trace.blood)): with `trace_bytes`, `take_trace` gives what go's `PBTracer` would write to a file, and go's tools read it.

## Compared with go, rust and js

go-libp2p-pubsub 0.20.0, rust's libp2p-gossipsub 0.50.1 and the js version of `interop/versions.json`. `N` is `p2p.swarm.Node`.

| What | go | rust | js | Here |
|---|---|---|---|---|
| Mesh, gossip, backoff and history parameters | `WithGossipSubParams` | `ConfigBuilder` | options | the same, in `Config` |
| Mesh size, message size of a topic | no | `mesh_n_for_topic`, `max_transmit_size_for_topic` | no | `TopicConfig.mesh`, `max_bytes` (of the data, not the encoded message) |
| Message IDs, also of a topic | `WithMessageIdFn`, `WithTopicMessageIdFn` | `message_id_fn` | `msgIdFn` | `IdScheme`, `TopicConfig.ids`, or `defer_ids` |
| Signature policy | `WithMessageSignaturePolicy` | `ValidationMode`, `MessageAuthenticity` | `globalSignaturePolicy` | `Policy`, also of a topic. An author without a signature can't be sent |
| Signing for another | `WithSecretKeyAndPeerId` | no | no | `PublishOptions.author` |
| Verdicts by the application | validators, called | `validate_messages` | `asyncValidation` | `Validate`, then `validated`; also of a topic |
| Their time and number | `WithValidatorTimeout`, `-Concurrency`, `WithValidateThrottle` | no | no | `validate_timeout`, `max_validating`, of all and of a topic |
| Topic filter | allow list, regular expression, limit | those, a function, combinations | `allowedTopics` | `TopicFilter`; `limits.subscriptions` with `limits.whole` |
| Peers of a topic | `WithPeerFilter` | no | no | `TopicConfig.peers` |
| Peer gater | `WithPeerGater` | no | no | `GaterConfig` |
| Replay guard | `NewBasicSeqnoValidator` | no | no | `ReplayConfig` |
| Blocking a peer, also for a time | `WithBlacklist`, `NewTimeCachedBlacklist` | `blacklist_peer` | no | `block_peer`, `block_peer_until` |
| Scores, of a topic at run time | `SetScoreParams` | `set_topic_params` | no | `set_topic_score` |
| Looking at scores | `WithPeerScoreInspect` | `peer_score` | `dumpPeerScoreStats` | `score_stats`, `peer_score` |
| P6 without some ranges | `IPColocationFactorWhitelist` | single addresses | single addresses | `ip_colocation_subnets` |
| Direct peers, connected again | `WithDirectPeers`, `AddDirectPeer` | the application dials | `directPeers` | `N.keep_gossip_peer`, `N.drop_gossip_peer` |
| Relays | `Topic.Relay` | no | no | `relay` |
| Enough peers before publishing | `WithReadiness` waits | no | throws when there is none | `min_peers` fails, the application waits for `Subscribed` |
| Several messages at once | `PublishBatch` | no | `batchPublish`: one message, encoded once | `publish_batch` |
| Flood publishing | `WithFloodPublish` | `flood_publish` | `floodPublish` | `flood_publish`, of a topic, of a message |
| IDONTWANT | from a size on | that, and `idontwant_on_publish` | from a size on | both, the size also of a topic |
| Own protocol IDs | `WithGossipSubProtocols` | `protocol_id`, `protocol_id_prefix` | `protocols` | `protocol_ids` |
| Taking messages in our name | no | `allow_self_origin` | no | `allow_own` |
| Traces | JSON, protobuf, remote | no | no | `take_trace`: go's protobuf |
| Peers coming to a topic | `EventHandler` | events | events | events, `topic_peers`, `topics_of` |
| Partial messages | yes | yes | no | yes |

Not here, as an application does as well without: finding peers for a topic (`WithDiscovery`: use rendezvous or the DHT), a look at every
RPC (`WithAppSpecificRpcInspector`), changing data on its way (rust's and js's `DataTransform`), publishing to
oneself only (`WithLocalPublication`), authors without signatures (`WithMessageAuthor`, rust's `Author` and `RandomAuthor`), `seen` that counts from the last sight
(`WithSeenMessagesStrategy`: the replay guard does more), choosing whom a PRUNE offers (`WithCustomPXRecordReducer`), sending traces to a collector, and randomsub,
which only go has and no spec describes. js can use limited connections through relays (`runOnLimitedConnection`); a node here doesn't.

## Left out

- SPREAD, episub, randomsub and other experiments

## Known gaps

- Signatures are verified inside `receive`, on the caller's thread.
- Sequence numbers start from the wall clock, so a restart within one second can repeat some.
- Scores are kept in memory only.
- A message can outlive `seen_ttl` where many peers come and go. Each newcomer takes it for new and offers it to the next for as
  long as its cache lasts, and once those that stay have forgotten it, they accept it again. With five newcomers a second that all
  knew each other, a node got every message again every two minutes, so traffic and caches grew all the time. That is in
  the protocol. `Config.replay` ends it, and is off by default as go's validator for it is.
