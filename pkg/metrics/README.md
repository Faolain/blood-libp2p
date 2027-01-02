# p2p.metrics

Counters, gauges and histograms with fixed buckets, and the two text formats that Prometheus reads. It depends on `std` alone, opens nothing
and reads no clock. What a node of `p2p.swarm` counts with it, and how to serve that, is [further down](#what-a-node-tells).

| File | Contents |
|---|---|
| `family.blood` | `Family`: a metric with its samples, made anew by those who keep the numbers themselves |
| `histogram.blood` | `Histogram`, and `exponential` for its bounds |
| `registry.blood` | `Registry`: metrics that keep their numbers, each with a limit on its series |
| `text.blood` | `encode`: Prometheus text 0.0.4 or OpenMetrics 1.0.0, and `Format.for_accept` to choose between them |
| `grafana.json` | a dashboard for Grafana |

```blood
let r = p2p.metrics.Registry.new()
let sales = r.counter("shop_sales_total", "Things sold", ["kind"], 20)?   // at most 20 kinds
r.add(sales, ["tea"], 1)
let out = std.bytes.Bytes.new()
p2p.metrics.encode(r.gather(), .Prometheus, mut out)
```

- **Label values often come from strangers**, and each new one costs memory here and in Prometheus for good. A metric of a `Registry` therefore
  names the most series it may have. After that, and for values over 256 bytes, all label values become `other`.
- **Names of counters end in `_total`, and no others do.** OpenMetrics wants that. A bad name fails in a `Registry`, and `encode` leaves out
  what a scraper would refuse the whole page for: bad names, a name or a set of labels given twice, a value that doesn't fit its kind.
- **Buckets are fixed when a histogram is made**, and there are no summaries or native histograms.

## What a node tells

```blood
n.start_metrics(p2p.swarm.MetricsConfig { topics: ["news"] })?
let bound = n.serve_metrics(std.sys.SocketAddr.localhost(9100), false)?   // http://127.0.0.1:9100/metrics
n.add_metrics([own])?                                                     // the program's own families, served along
let all = n.metrics()                                                     // for a program that sends them elsewhere
```

[`watched.blood`](../examples/watched.blood) is a whole program. All of it is off until one of the first two calls, and `serve_metrics` makes the other if need be.

- **Who can read it.** There is no password and no TLS, so other addresses than loopback need `open: true`. Behind loopback, requests with a
  `Host` other than an IP address or `localhost` get a 403, or web pages could read it by DNS rebinding. Without `open`, only use a proxy that sets such a `Host`.
- **What it costs.** Counting is an addition here and there. A scrape looks at every connection and stream, and happens within `poll`, but
  at most once a second for each format, however many ask. There are 8 connections at most, each for 10 seconds, with a request of 8 KiB at most;
  a ninth takes the place of the oldest.
- **No strangers in the labels.** Peer IDs, addresses and agent versions are nowhere. `protocol` has only names that the program or the node
  handles or asks for, at most `most_protocols` (64). `topic` has those in `topics` and those that the node has subscribed to, at most `most_topics` (32).
  Everything else is `other`, which is written as such and not left out.

### Names, and dashboards for go-libp2p

Where the meaning is go-libp2p's, name and labels are too, and so are the bounds of histograms, down to how they are written, so that Prometheus can add up nodes
in Go and ours. `transport` has multicodec names, and for a connection over WebSocket `websocket`, with TLS or without. A dashboard of go's works as far as this table goes.

| Ours, after `libp2p_` | go | rust | js | What differs |
|---|---|---|---|---|
| `swarm_connections_opened_total`, `swarm_connections_closed_total` | the same | `swarm_connections_established`, `swarm_connections_duration_count` | `libp2p_connection_manager_connections` (open now) | As in go `security` and `muxer` are empty over QUIC, WebTransport and WebRTC |
| `swarm_connection_duration_seconds` | the same | `swarm_connections_duration` | | |
| `swarm_handshake_latency_seconds` | the same | `swarm_connections_establishment_duration` | | TCP: from the connected socket on, in go from the dial on. QUIC: only connections of ours |
| `swarm_dials_per_peer_total`, `swarm_dial_latency_seconds` | the same | `swarm_dial_attempt` | `libp2p_connection_manager_dials_total` | |
| `swarm_dial_errors_total` | the same | `swarm_outgoing_connection_error` | `libp2p_connection_manager_dial_errors_total` | `error` has our reasons |
| `swarm_close_reasons_total`, `swarm_handshake_errors_total`, `swarm_connections_refused_total` | (`rcmgr_blocked_resources` for the last) | `swarm_connections_incoming_error` | `libp2p_connection_manager_dials_inbound_errors_total`, `…_outbound_errors_total` | |
| `identify_identify_total`, `identify_identify_push_total` | the same | `identify_received_total`, `identify_sent_total`, `identify_pushed_total` | | as in go, `dir` is that of the stream: identify `outbound` and pushes `inbound` are what we received |
| `identify_protocols_received`, `identify_addrs_received` | the same | | | |
| `identify_protocols_count` | the same | | | how many protocols our last identify message named, 0 before the first |
| `ping_rtt_seconds`, `ping_errors_total` | | `ping_rtt`, `ping_failure` | | |
| `rcmgr_connections`, `rcmgr_streams`, `rcmgr_memory`, `rcmgr_limit` | the same | | | scopes `system` and, for streams, `protocol`; no `transient`, and `memory` is what `Limits.memory` counts |
| `rcmgr_peer_streams`, `rcmgr_peer_memory`, `rcmgr_conn_memory`, and `rcmgr_previous_…` of each | the same, with the same buckets | | | what counts as memory: see [below](#what-peers-and-connections-hold) |
| `rcmgr_memory_resets_total` | `rcmgr_blocked_resources{resource="memory"}` | | | |
| `protocol_streams_opened_total`, `protocol_bytes_total` | (bandwidth counter, not in Prometheus) | `bandwidth_total` | `libp2p_protocol_streams_total`, `libp2p_data_transfer_bytes_total` | with the few bytes in which both agree on the protocol |
| `transport_bytes_total` | | `bandwidth_total` | `libp2p_data_transfer_bytes_total` | on the wire, for `tcp` and `quic` |
| `quic_packets_total`, `quic_packets_lost_total`, `quic_rtt_seconds` | (quic-go's own, `quicgo_…`) | | | every lost packet's data is sent again, so these are the retransmissions |
| `relaysvc_reservations`, `relaysvc_connections`, `relaysvc_connections_total`, `relaysvc_data_transferred_bytes_total` | the last two the same | `relay_events` | | |
| `relaysvc_responses_total` | `relaysvc_reservation_request_response_status_total`, `relaysvc_connection_request_response_status_total` | `relay_events` | | both in one, by `status` |
| `autorelay_reservations`, `autorelay_reservations_opened_total`, `autorelay_reservations_closed_total`, `autorelay_reservation_errors_total` | `autorelay_relay_addresses_count`, the next two the same, `autorelay_reservation_requests_outcome_total` | | | |
| `autonat_reachability_status` | the same | | | |
| `host_addrs{status}` | `host_addrs_reachable`, `_unreachable`, `_unknown` | `autonat…` | | |
| `autonatv2_client_requests_completed_total`, `autonatv2_requests_completed_total` | the same | | | labels only the outcome |
| `holepunch_outcomes_total`, `holepunch_direct_dials_total` | the same | `dcutr_events` | | no `no_suitable_address`: that is `failed` here, and `num_attempts` is `0` if we didn't even try, because of a limit |
| `kad_requests_total`, `kad_responses_total` | `rpc_inbound_messages`, `rpc_outbound_requests` (go-libp2p-kad-dht, by OpenTelemetry) | `kad_inbound_requests_total` | `libp2p_kad_dht_…_inbound_rpc_requests_total`, `…_outbound_rpc_requests_total` | |
| `kad_queries_total`, `kad_query_duration_seconds`, `kad_routing_table_peers` | | `kad_query_result_…`, `kad_query_result_duration` | `libp2p_kad_dht_…_operations_total`, `…_routing_table_size` | |
| `gossipsub_mesh_peers`, `gossipsub_topic_peers`, `gossipsub_messages_received_total`, `gossipsub_message_results_total`, `gossipsub_messages_published_total` | (go-libp2p-pubsub has a tracer, no Prometheus) | `gossipsub_mesh_peer_counts`, `…topic_peers_counts`, `…topic_msg_recv_counts_unfiltered`, `…accepted_messages_per_topic`, `…rejected_messages_per_topic` and so on, `…topic_msg_published` | `gossipsub_mesh_peer_count`, `gossipsub_topic_peer_count`, … | |
| `gossipsub_score`, `gossipsub_peers_below_threshold` | | `gossipsub_score_per_mesh` | `gossipsub_score`, `gossipsub_peers_by_score_threshold_count` | smallest, median and largest |
| `node_entries{list}` | | | | everything of `Node.counts`: a list that grows for days is a leak |

`grafana.json` shows these. Import it and choose the Prometheus that scrapes the node.

### What peers and connections hold

`rcmgr_peer_streams`, `rcmgr_peer_memory` and `rcmgr_conn_memory` take down each new value whenever one changes, and `rcmgr_previous_peer_streams`
and so on the value before, neither of them a 0. So they only grow, and the first less the second is how many peers or connections are in each bucket now.
That is how go-libp2p does it, and its dashboards subtract them. A peer is one peer, however many connections it has.

- **Streams** mean the same as in go: from the moment one is opened until it is gone, whether it has come to a protocol or not.
- **Memory doesn't.** go counts what its parts set aside beforehand, such as the windows of yamux or 8 KiB for an identify message, whether that is used or not. Over TCP
  it books all that on the peer and nothing on the connection, so go's `conn_memory` stays empty there. We count the bytes that are there, as against `Limits.memory`: what came and waits to
  be read, what waits to go out, and what the peer says of itself in identify. So a connection holds a little even when nothing happens, its peer holds the sum of
  its connections, and the same traffic lands in other buckets than with go.
- **When we look.** Connections over QUIC and WebRTC are counted every 10 ms while anything goes on, so what comes and goes in between isn't seen. Over TCP and WebSocket what arrives is added at each turn,
  but what has been read is only taken off once 256 KiB have come and gone, so an idle connection can show up to that much too much. `rcmgr_memory` is the sum of the same numbers.

A program with a page of its own finds them in `n.metrics()`, next to all others:

```blood
for f in n.metrics() {
    if f.name != "libp2p_rcmgr_peer_streams" { continue }
    for s in f.samples {
        if s.value is .Spread(h) { show(s.labels, h.cumulative(), h.sum(), h.total()) }   // ("dir", "inbound"), then (upper bound, values up to it)
    }
}
```

### Not there

- Round trips and retransmissions of TCP, which the operating system knows and Blood's `std` doesn't ask for, and the CPU time and memory of the process.
- The time of inbound QUIC handshakes: the node hears of a client only once it is through. Failed ones are in `quic_handshake_errors_total`.
- `holepunch_address_outcomes_total`, hole punches by address.
- Which reservations are renewals. go counts them apart.
- A push gateway, OTLP, or exemplars.
