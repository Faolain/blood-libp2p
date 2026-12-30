// Reference peer on rust-libp2p. The command line and events are described in interop/README.md.
use futures::{future::Either, StreamExt};
use libp2p::{
    core::{muxing::StreamMuxerBox, transport::Boxed, upgrade::Version, ConnectedPoint},
    gossipsub, identify, identity, kad,
    multiaddr::Protocol,
    noise, ping, quic, relay, rendezvous,
    swarm::{behaviour::toggle::Toggle, NetworkBehaviour, SwarmEvent},
    tcp, tls, websocket, yamux, Multiaddr, PeerId, StreamProtocol, Transport,
};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{collections::HashMap, io::Write, time::Duration};

#[path = "../perf.rs"]
mod perf;
#[cfg(feature = "partial")]
#[path = "../parts.rs"]
mod parts;

#[derive(NetworkBehaviour)]
struct Behaviour {
    stream: libp2p_stream::Behaviour,
    perf: Toggle<perf::Server>,
    autonat: Toggle<libp2p::autonat::v2::server::Behaviour>,
    ping: Toggle<ping::Behaviour>,
    identify: identify::Behaviour,
    relay_client: relay::client::Behaviour,
    relay: Toggle<relay::Behaviour>,
    gossipsub: Toggle<gossipsub::Behaviour>,
    kad: Toggle<kad::Behaviour<kad::store::MemoryStore>>,
    meeting: Toggle<rendezvous::server::Behaviour>,
    meet: Toggle<rendezvous::client::Behaviour>,
}

fn emit(name: &str, mut fields: Value) {
    fields["event"] = json!(name);
    fields["impl"] = json!("rust");
    let mut out = std::io::stdout().lock();
    let _ = writeln!(out, "{fields}");
    let _ = out.flush();
}

fn fail(stage: &str, message: impl std::fmt::Display) -> ! {
    emit("error", json!({"stage": stage, "message": message.to_string()}));
    std::process::exit(1)
}

/// TCP or WebSocket, plus the relay client, all behind the chosen secure channel and muxer.
fn transport(
    key: &identity::Keypair,
    kind: &str,
    security: &str,
    muxer: &str,
    psk: &str,
    relay: relay::client::Transport,
) -> Boxed<(PeerId, StreamMuxerBox)> {
    macro_rules! upgraded {
        ($t:expr, $s:expr) => {
            match muxer {
                "yamux" => upgraded!($t, $s, yamux::Config::default()),
                "mplex" => upgraded!($t, $s, libp2p_mplex::Config::new()),
                other => fail("args", format!("unknown muxer {other}")),
            }
        };
        ($t:expr, $s:expr, $m:expr) => {
            $t.upgrade(Version::V1)
                .authenticate($s)
                .multiplex($m)
                .timeout(Duration::from_secs(20))
                .map(|(p, m), _| (p, StreamMuxerBox::new(m)))
                .boxed()
        };
    }
    macro_rules! secured {
        ($t:expr) => {
            match security {
                "noise" => upgraded!($t, noise::Config::new(key).unwrap()),
                "tls" => upgraded!($t, tls::Config::new(key).unwrap()),
                "plaintext" => upgraded!($t, libp2p_plaintext::Config::new(key)),
                other => fail("args", format!("unknown security {other}")),
            }
        };
    }
    let relay = secured!(relay);
    let base = match kind {
        "tcp" | "ws" if !psk.is_empty() => {
            let mut k = [0; 32];
            hex::decode_to_slice(psk, &mut k).unwrap_or_else(|e| fail("args", e));
            let config = libp2p::pnet::PnetConfig::new(libp2p::pnet::PreSharedKey::new(k));
            let tcp = tcp::tokio::Transport::new(tcp::Config::default());
            // Inside the WebSocket, as in go and js.
            if kind == "ws" {
                secured!(websocket::Config::new(tcp).and_then(move |s, _| config.handshake(s)))
            } else {
                secured!(tcp.and_then(move |s, _| config.handshake(s)))
            }
        }
        other if !psk.is_empty() => fail("unsupported", format!("--psk over {other}")),
        "tcp" => secured!(tcp::tokio::Transport::new(tcp::Config::default())),
        "ws" => secured!(websocket::Config::new(tcp::tokio::Transport::new(tcp::Config::default()))),
        "quic" => quic::tokio::Transport::new(quic::Config::new(key))
            .map(|(p, m), _| (p, StreamMuxerBox::new(m)))
            .boxed(),
        other => fail("args", format!("unknown transport {other}")),
    };
    relay
        .or_transport(base)
        .map(|e, _| match e {
            Either::Left(x) => x,
            Either::Right(x) => x,
        })
        .boxed()
}

#[tokio::main]
async fn main() {
    let mut args: HashMap<String, String> = HashMap::new();
    let mut it = std::env::args().skip(1);
    while let Some(k) = it.next() {
        let Some(k) = k.strip_prefix("--") else { fail("args", format!("unexpected {k}")) };
        let Some(v) = it.next() else { fail("args", format!("--{k} needs a value")) };
        args.insert(k.to_string(), v);
    }
    let arg = |k: &str, d: &str| args.get(k).cloned().unwrap_or_else(|| d.to_string());
    let dialing = arg("mode", "listen") == "dial";
    let action = arg("do", "ping");
    let kind = arg("transport", "tcp");
    let security = arg("security", "noise");
    let topic = gossipsub::IdentTopic::new(arg("topic", "interop"));
    let message = arg("message", "hello");
    let (key, value) = (arg("key", "/interop/key"), arg("value", "value"));
    let count: usize = arg("count", "3").parse().unwrap_or(3);
    let timeout: u64 = arg("timeout", "30").parse().unwrap_or(30);
    let seed: [u8; 32] = hex::decode(arg("seed", &"00".repeat(32)))
        .ok()
        .and_then(|v| v.try_into().ok())
        .unwrap_or_else(|| fail("args", "--seed must be 64 hex digits"));
    let id = match args.get("identity") {
        Some(raw) => identity::Keypair::from_protobuf_encoding(&hex::decode(raw).unwrap_or_else(|e| fail("args", e))).unwrap_or_else(|e| fail("args", e)),
        None => identity::Keypair::ed25519_from_bytes(seed).unwrap(),
    };
    let me = id.public().to_peer_id();
    // sha2-256 multihash of the key: what go and js use for provider records.
    let mut multihash = vec![0x12, 0x20];
    multihash.extend_from_slice(&Sha256::digest(key.as_bytes()));

    let (relay_transport, relay_client) = relay::client::new(me);
    let built = transport(&id, &kind, &security, &arg("muxer", "yamux"), &arg("psk", ""), relay_transport);
    let is_kad = action.starts_with("kad");
    let meets = action.starts_with("rendezvous");
    if action.starts_with("fetch") { fail("unsupported", "rust-libp2p has no fetch") }
    let namespace = if key.is_empty() { None } else { Some(rendezvous::Namespace::new(key.clone()).unwrap_or_else(|e| fail("args", e))) };
    let mut swarm = libp2p::SwarmBuilder::with_existing_identity(id.clone())
        .with_tokio()
        .with_other_transport(|_| built)
        .unwrap()
        .with_behaviour(|k| Behaviour {
            stream: libp2p_stream::Behaviour::new(),
            perf: (action == "perf" && !dialing).then_some(perf::Server).into(),
            // The ping measurement opens its own stream, and a dialer may have only one (specs/ping).
            ping: (!(action == "perf" && dialing && arg("bench", "upload") == "ping"))
                .then(|| ping::Behaviour::new(ping::Config::new().with_interval(if action == "perf" { Duration::from_secs(3600) } else { Duration::from_millis(200) })))
                .into(),
            identify: identify::Behaviour::new(
                identify::Config::new("interop/1.0.0".into(), k.public()).with_agent_version("interop-rust".into()),
            ),
            relay_client,
            autonat: (action == "autonat").then(libp2p::autonat::v2::server::Behaviour::default).into(),
            relay: (action == "relay").then(|| relay::Behaviour::new(me, Default::default())).into(),
            gossipsub: (action == "gossipsub" || (action == "perf" && (!dialing || arg("bench", "upload") == "gossip")))
                .then(|| {
                    let mut cfg = gossipsub::ConfigBuilder::default();
                    if arg("msgid", "shared") == "shared" {
                        cfg.message_id_fn(|m| {
                            let mut id = m.source.map(|p| p.to_bytes()).unwrap_or_default();
                            id.extend(m.sequence_number.unwrap_or_default().to_be_bytes());
                            gossipsub::MessageId::from(id)
                        });
                    }
                    // It takes one version, or the default list of all.
                    match arg("gossip-versions", "").as_str() {
                        "" | "1.3,1.2,1.1,1.0" => {}
                        "1.0" => { cfg.protocol_id("/meshsub/1.0.0", gossipsub::Version::V1_0); }
                        v if !v.contains(',') => { cfg.protocol_id(format!("/meshsub/{v}.0"), gossipsub::Version::V1_1); }
                        v => fail("args", format!("can't limit the versions to {v}")),
                    }
                    gossipsub::Behaviour::new(gossipsub::MessageAuthenticity::Signed(k.clone()), cfg.build().unwrap())
                    .unwrap()
                })
                .into(),
            kad: is_kad
                .then(|| {
                    let cfg = kad::Config::new(StreamProtocol::new("/interop/kad/1.0.0"));
                    let mut b = kad::Behaviour::with_config(me, kad::store::MemoryStore::new(me), cfg);
                    b.set_mode(Some(if dialing { kad::Mode::Client } else { kad::Mode::Server }));
                    b
                })
                .into(),
            meeting: (action == "rendezvous").then(|| {
                // Short times, for tests of renewing
                let least = arg("min-ttl", "7200").parse().unwrap_or(7200);
                rendezvous::server::Behaviour::new(rendezvous::server::Config::default().with_min_ttl(least))
            }).into(),
            meet: (meets && dialing).then(|| rendezvous::client::Behaviour::new(k.clone())).into(),
        })
        .unwrap()
        .with_swarm_config(|c| c.with_idle_connection_timeout(Duration::from_secs(60)))
        .build();

    #[cfg(feature = "partial")]
    let mut own = parts::Own::new(arg("have", "0").parse().unwrap_or(0), !arg("parts", "").is_empty());
    #[cfg(not(feature = "partial"))]
    if !arg("parts", "").is_empty() { fail("unsupported", "this build has no partial messages") }
    if arg("test-extension", "0") == "1" { fail("unsupported", "the test extension") }
    let settle: u64 = arg("settle", "1500").parse().unwrap_or(1500);
    let mut parts_at = None;
    if let Some(g) = swarm.behaviour_mut().gossipsub.as_mut() {
        #[cfg(feature = "partial")]
        if own.on { g.enable_partials_for_topic(topic.hash(), arg("parts", "") == "requests") }
        g.subscribe(&topic).unwrap();
        if action == "perf" {
            g.subscribe(&gossipsub::IdentTopic::new(format!("{}-ack", topic))).unwrap();
        }
    }
    let mut counted = 0u64;
    if !dialing || is_kad || meets {
        let default = match kind.as_str() {
            "ws" => "/ip4/127.0.0.1/tcp/0/ws",
            "quic" => "/ip4/127.0.0.1/udp/0/quic-v1",
            _ => "/ip4/127.0.0.1/tcp/0",
        };
        let addr: Multiaddr = arg("listen", default).parse().unwrap_or_else(|e| fail("args", e));
        swarm.listen_on(addr).unwrap_or_else(|e| fail("listen", e));
    }
    let split_peer = |text: String| -> (Multiaddr, PeerId) {
        let a: Multiaddr = text.parse().unwrap_or_else(|e| fail("args", e));
        match a.iter().last() {
            Some(Protocol::P2p(p)) => (a, p),
            _ => fail("args", "the address must end in /p2p/ID"),
        }
    };
    if let Some(r) = args.get("relay") {
        let (addr, _) = split_peer(r.clone());
        swarm.listen_on(addr.with(Protocol::P2pCircuit)).unwrap_or_else(|e| fail("reserve", e));
    }
    if !dialing && action == "gossipsub" {
        for one in arg("peer", "").split(',').filter(|p| !p.is_empty()) {
            if let Err(e) = swarm.dial(split_peer(one.to_string()).0) { fail("dial", e) }
        }
    }
    let target = dialing.then(|| split_peer(arg("peer", "")));
    if dialing && action == "perf" && arg("bench", "upload") == "ping" { perf::answer_pings(swarm.behaviour().stream.new_control()) }
    let mut dialed = false;

    let deadline = tokio::time::sleep(Duration::from_secs(timeout));
    tokio::pin!(deadline);
    let mut tick = tokio::time::interval(Duration::from_millis(50));
    let (mut publish_at, mut published, mut finish_at) = (None, false, None);
    let (mut pings, mut started) = (0usize, false);
    let mut finish = |after_ms: u64| {
        if finish_at.is_none() {
            finish_at = Some(tokio::time::Instant::now() + Duration::from_millis(after_ms));
        }
        finish_at
    };
    let mut finishing: Option<tokio::time::Instant> = None;

    loop {
        tokio::select! {
            _ = &mut deadline => {
                if dialing { fail("timeout", format!("{action} did not finish")) }
                return;
            }
            _ = tick.tick() => {
                let now = tokio::time::Instant::now();
                // Provider records need our own address, so wait for the listener before dialing.
                if let Some((addr, peer)) = target.as_ref().filter(|_| !dialed && (!(is_kad || meets) || swarm.external_addresses().next().is_some())) {
                    dialed = true;
                    if let Some(k) = swarm.behaviour_mut().kad.as_mut() { k.add_address(peer, addr.clone()); }
                    if let Err(e) = swarm.dial(addr.clone()) { fail("dial", e) }
                }
                if publish_at.is_some_and(|t| now >= t) && !published {
                    let g = swarm.behaviour_mut().gossipsub.as_mut().unwrap();
                    match g.publish(topic.clone(), message.as_bytes()) {
                        Ok(_) => { published = true; emit("published", json!({"topic": topic.to_string(), "data": message})) }
                        Err(e) => emit("error", json!({"stage": "publish", "message": e.to_string()})),
                    }
                }
                if parts_at.is_some_and(|t| now >= t) {
                    parts_at = Some(now + Duration::from_secs(1));
                    #[cfg(feature = "partial")]
                    own.publish(swarm.behaviour_mut().gossipsub.as_mut().unwrap(), &topic);
                }
                if finishing.is_some_and(|t| now >= t) { emit("done", json!({})); return; }
            }
            ev = swarm.select_next_some() => match ev {
                SwarmEvent::NewListenAddr { address, .. } => {
                    let relayed = address.iter().any(|p| p == Protocol::P2pCircuit);
                    let full = if address.iter().last() == Some(Protocol::P2p(me)) { address.clone() } else { address.clone().with(Protocol::P2p(me)) };
                    if relayed {
                        let relay = address.iter().find_map(|p| if let Protocol::P2p(p) = p { Some(p.to_string()) } else { None });
                        emit("reservation", json!({"relay": relay, "addr": full.to_string()}));
                    } else {
                        // The relay and kad advertise only confirmed addresses.
                        swarm.add_external_address(address);
                        emit("listening", json!({"peer": me.to_string(), "addr": full.to_string()}));
                    }
                }
                SwarmEvent::ListenerClosed { reason: Err(e), .. } => fail("listen", e),
                SwarmEvent::ListenerError { error, .. } => fail("listen", error),
                SwarmEvent::ConnectionEstablished { peer_id, endpoint, .. } => {
                    let addr = match &endpoint { ConnectedPoint::Dialer { address, .. } => address, ConnectedPoint::Listener { send_back_addr, .. } => send_back_addr };
                    emit("connected", json!({"peer": peer_id.to_string(), "direction": if endpoint.is_dialer() { "outbound" } else { "inbound" },
                        "addr": addr.to_string(), "relayed": endpoint.is_relayed()}));
                    if let Some((addr, peer)) = target.as_ref().filter(|_| action == "perf") {
                        let number = |k: &str, d: usize| args.get(k).and_then(|v| v.parse().ok()).unwrap_or(d);
                        let (bench, topic) = (arg("bench", "upload"), arg("topic", "interop"));
                        let job = perf::run(&mut swarm, addr.clone(), *peer, &bench, &topic, count, number("streams", 1), number("bytes", 1 << 20));
                        if tokio::time::timeout_at(deadline.deadline(), job).await.is_err() { fail("timeout", "perf did not finish") }
                        return;
                    }
                }
                // Failing to reach some other peer that kad mentioned is not our failure.
                SwarmEvent::OutgoingConnectionError { peer_id, error, .. } if target.as_ref().is_some_and(|t| peer_id.is_none_or(|p| p == t.1)) => fail("dial", format!("{error:?}")),
                SwarmEvent::IncomingConnectionError { error, .. } => emit("error", json!({"stage": "accept", "message": format!("{error:?}")})),
                SwarmEvent::Behaviour(BehaviourEvent::Ping(e)) => match e.result {
                    Ok(rtt) => {
                        let ours = target.as_ref().is_some_and(|t| t.1 == e.peer);
                        if action == "ping" && (!dialing || ours) && pings < count {
                            pings += 1;
                            emit("ping", json!({"peer": e.peer.to_string(), "rtt_us": rtt.as_micros() as u64}));
                            if dialing && pings == count { finishing = finish(0); }
                        }
                    }
                    Err(err) => { emit("error", json!({"stage": "ping", "message": err.to_string()})); if dialing && action == "ping" { std::process::exit(1) } }
                },
                SwarmEvent::Behaviour(BehaviourEvent::Identify(identify::Event::Received { peer_id, info, .. })) => {
                    emit("identify", json!({"peer": peer_id.to_string(), "protocol_version": info.protocol_version, "agent_version": info.agent_version,
                        "protocols": info.protocols.iter().map(|p| p.to_string()).collect::<Vec<_>>(),
                        "listen_addrs": info.listen_addrs.iter().map(|a| a.to_string()).collect::<Vec<_>>(),
                        "observed_addr": info.observed_addr.to_string(), "signed_record": info.signed_peer_record.is_some()}));
                    if !dialing || started || target.as_ref().is_some_and(|t| t.1 != peer_id) { continue }
                    started = true;
                    if let Some(m) = swarm.behaviour_mut().meet.as_mut() {
                        match action.as_str() {
                            "rendezvous-register" => {
                                let ttl = args.get("ttl").and_then(|t| t.parse().ok());
                                if let Err(e) = m.register(namespace.clone().unwrap(), peer_id, ttl) { fail("rendezvous", e) }
                            }
                            _ => m.discover(namespace.clone(), None, None, peer_id),
                        }
                    }
                    let record_key = kad::RecordKey::new(&key.as_bytes());
                    let provider_key = kad::RecordKey::new(&multihash);
                    match (action.as_str(), swarm.behaviour_mut().kad.as_mut()) {
                        ("identify", _) => finishing = finish(500),
                        ("kad-put", Some(k)) => {
                            let r = kad::Record::new(record_key, value.clone().into_bytes());
                            if let Err(e) = k.put_record(r, kad::Quorum::One) { fail("kad-put", e) }
                        }
                        ("kad-get", Some(k)) => { k.get_record(record_key); }
                        ("kad-provide", Some(k)) => { if let Err(e) = k.start_providing(provider_key) { fail("kad-provide", e) } }
                        ("kad-find", Some(k)) => { k.get_providers(provider_key); }
                        _ => {}
                    }
                }
                SwarmEvent::Behaviour(BehaviourEvent::Meet(e)) => match e {
                    rendezvous::client::Event::Registered { ttl, .. } => { emit("rendezvous", json!({"op": "register", "key": key, "ttl": ttl})); finishing = finish(0) }
                    rendezvous::client::Event::Discovered { registrations, .. } => {
                        let peers: Vec<_> = registrations.iter().map(|r| r.record.peer_id().to_string()).collect();
                        let addrs: Vec<_> = registrations.iter().flat_map(|r| r.record.addresses().iter().map(|a| a.to_string())).collect();
                        emit("rendezvous", json!({"op": "discover", "key": key, "peers": peers, "addrs": addrs}));
                        finishing = finish(0)
                    }
                    rendezvous::client::Event::RegisterFailed { error, .. } => fail("rendezvous", format!("{error:?}")),
                    rendezvous::client::Event::DiscoverFailed { error, .. } => fail("rendezvous", format!("{error:?}")),
                    _ => {}
                },
                SwarmEvent::Behaviour(BehaviourEvent::Meeting(e)) => match e {
                    rendezvous::server::Event::PeerRegistered { peer, registration } => emit("registered", json!({"peer": peer.to_string(), "key": registration.namespace.to_string(), "ttl": registration.ttl})),
                    rendezvous::server::Event::PeerUnregistered { peer, .. } => emit("unregistered", json!({"peer": peer.to_string()})),
                    rendezvous::server::Event::PeerNotRegistered { peer, error, .. } => emit("refused", json!({"peer": peer.to_string(), "why": format!("{error:?}")})),
                    _ => {}
                },
                SwarmEvent::Behaviour(BehaviourEvent::Kad(kad::Event::OutboundQueryProgressed { result, step, .. })) => match result {
                    kad::QueryResult::PutRecord(Ok(_)) => { emit("kad", json!({"op": "put", "key": key, "value": value})); finishing = finish(0) }
                    kad::QueryResult::PutRecord(Err(e)) => fail("kad-put", e),
                    kad::QueryResult::GetRecord(Ok(kad::GetRecordOk::FoundRecord(r))) => {
                        emit("kad", json!({"op": "get", "key": key, "value": String::from_utf8_lossy(&r.record.value)})); finishing = finish(0)
                    }
                    kad::QueryResult::GetRecord(Err(e)) => fail("kad-get", e),
                    kad::QueryResult::StartProviding(Ok(_)) => { emit("kad", json!({"op": "provide", "key": key, "multihash": hex::encode(&multihash)})); finishing = finish(500) }
                    kad::QueryResult::StartProviding(Err(e)) => fail("kad-provide", e),
                    kad::QueryResult::GetProviders(Ok(kad::GetProvidersOk::FoundProviders { providers, .. })) if !providers.is_empty() => {
                        emit("kad", json!({"op": "find", "key": key, "multihash": hex::encode(&multihash), "providers": providers.iter().map(|p| p.to_string()).collect::<Vec<_>>()}));
                        finishing = finish(0)
                    }
                    kad::QueryResult::GetProviders(Err(e)) => fail("kad-find", e),
                    kad::QueryResult::GetProviders(Ok(_)) if step.last && finishing.is_none() => fail("kad-find", "no providers"),
                    _ => {}
                },
                SwarmEvent::Behaviour(BehaviourEvent::Gossipsub(gossipsub::Event::Subscribed { peer_id, topic: t, .. })) => {
                    emit("subscribed", json!({"peer": peer_id.to_string(), "topic": t.to_string()}));
                    if publish_at.is_none() { publish_at = Some(tokio::time::Instant::now() + Duration::from_millis(settle)); parts_at = publish_at; }
                }
                #[cfg(feature = "partial")]
                SwarmEvent::Behaviour(BehaviourEvent::Gossipsub(gossipsub::Event::Partial { peer_id, message: Some(body), .. })) => {
                    if own.take(peer_id, &body) { own.publish(swarm.behaviour_mut().gossipsub.as_mut().unwrap(), &topic) }
                }
                SwarmEvent::Behaviour(BehaviourEvent::Gossipsub(gossipsub::Event::Message { message: m, .. })) => {
                    if action == "perf" {
                        counted += (m.topic == topic.hash()) as u64;
                        if m.topic == topic.hash() && counted % 8 == 0 {
                            let ack = gossipsub::IdentTopic::new(format!("{}-ack", topic));
                            let _ = swarm.behaviour_mut().gossipsub.as_mut().unwrap().publish(ack, b"ack".to_vec());
                        }
                        continue;
                    }
                    emit("message", json!({"from": m.source.map(|p| p.to_string()), "topic": m.topic.to_string(), "data": String::from_utf8_lossy(&m.data),
                        "seqno": m.sequence_number.map(|n| hex::encode(n.to_be_bytes()))}));
                    if dialing { finishing = finish(2000); }
                }
                _ => {}
            }
        }
    }
}
