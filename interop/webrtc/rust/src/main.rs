// WebRTC Direct test peer: ping, and an echo that relies on half-closing.
mod perf;

use std::{collections::HashMap, time::Duration};

use futures::{AsyncReadExt, AsyncWriteExt, StreamExt};
use libp2p::{identity, multiaddr::Protocol, ping, swarm::SwarmEvent, Multiaddr, StreamProtocol, Swarm, Transport};
use libp2p_stream as stream;
use libp2p_webrtc as webrtc;
use serde_json::{json, Value};

#[derive(libp2p::swarm::NetworkBehaviour)]
struct B {
    ping: ping::Behaviour,
    stream: stream::Behaviour,
}

fn out(event: &str, mut v: Value) {
    v["event"] = json!(event);
    v["impl"] = json!("rust");
    println!("{v}");
}

fn die(stage: &str, message: String) -> ! {
    out("error", json!({"stage": stage, "message": message}));
    std::process::exit(1)
}

async fn echo(mut incoming: stream::IncomingStreams, wait: u64) {
    while let Some((_, mut s)) = incoming.next().await {
        tokio::spawn(async move {
            let mut b = vec![];
            if let Err(e) = s.read_to_end(&mut b).await {
                out("echo-fault", json!({"message": e.to_string()}));
                return;
            }
            tokio::time::sleep(Duration::from_millis(wait)).await;
            if let Err(e) = async { s.write_all(&b).await?; s.close().await }.await {
                out("echo-fault", json!({"message": e.to_string()}));
            }
        });
    }
}

#[tokio::main]
async fn main() {
    tracing_subscriber::fmt().with_env_filter(tracing_subscriber::EnvFilter::from_default_env()).with_writer(std::io::stderr).init();
    let argv: Vec<String> = std::env::args().skip(1).collect();
    let args: HashMap<String, String> = argv.chunks(2).map(|c| (c[0].trim_start_matches("--").to_string(), c[1].clone())).collect();
    let get = |k: &str, d: &str| args.get(k).cloned().unwrap_or(d.to_string());
    let seed = hex::decode(get("seed", &"00".repeat(32))).unwrap();
    let key = identity::Keypair::ed25519_from_bytes(seed).unwrap();
    let id = key.public().to_peer_id();
    let cert = webrtc::tokio::Certificate::generate(&mut rand::rng()).unwrap();
    let transport = webrtc::tokio::Transport::new(key.clone(), cert)
        .map(|(p, c), _| (p, libp2p::core::muxing::StreamMuxerBox::new(c)))
        .boxed();
    let behaviour = B {
        ping: ping::Behaviour::new(ping::Config::new().with_interval(Duration::from_millis(200))),
        stream: stream::Behaviour::new(),
    };
    let mut swarm = Swarm::new(transport, behaviour, id, libp2p::swarm::Config::with_tokio_executor().with_idle_connection_timeout(Duration::from_secs(60)));
    let mut control = swarm.behaviour().stream.new_control();
    tokio::spawn(echo(control.accept(StreamProtocol::new("/interop/echo/1.0.0")).unwrap(), 0));
    tokio::spawn(echo(control.accept(StreamProtocol::new("/interop/slow-echo/1.0.0")).unwrap(), 2500));
    tokio::spawn(perf::serve(control.accept(perf::PERF).unwrap()));
    let dialing = get("mode", "listen") == "dial";
    let task = get("do", "ping");
    let count: usize = get("count", "3").parse().unwrap();
    let size: usize = get("bytes", "100000").parse().unwrap();
    if dialing {
        // This transport dials only from a listener's socket.
        let own = if get("peer", "").starts_with("/ip6/") { "/ip6/::1/udp/0/webrtc-direct" } else { "/ip4/127.0.0.1/udp/0/webrtc-direct" };
        swarm.listen_on(own.parse().unwrap()).unwrap();
    } else {
        swarm.listen_on(get("listen", "/ip4/127.0.0.1/udp/0/webrtc-direct").parse().unwrap()).unwrap();
    }
    let mut pings = 0;
    let end = tokio::time::sleep(Duration::from_secs(get("timeout", "30").parse().unwrap()));
    tokio::pin!(end);
    loop {
        let event = tokio::select! {
            _ = &mut end => if dialing { die("timeout", String::new()) } else { return },
            e = swarm.select_next_some() => e,
        };
        match event {
            SwarmEvent::NewListenAddr { .. } if dialing => {
                let to: Multiaddr = get("peer", "").parse().unwrap();
                if let Err(e) = swarm.dial(to) { die("dial", e.to_string()) }
            }
            SwarmEvent::NewListenAddr { address, .. } => out("listening", json!({"peer": id.to_string(), "addr": address.with(Protocol::P2p(id)).to_string()})),
            SwarmEvent::ConnectionEstablished { peer_id, endpoint, .. } => {
                out("connected", json!({"peer": peer_id.to_string(), "direction": if endpoint.is_dialer() { "outbound" } else { "inbound" }, "addr": endpoint.get_remote_address().to_string()}));
                if dialing && task == "perf" {
                    let to: Multiaddr = get("peer", "").parse().unwrap();
                    return perf::run(&mut swarm, to, peer_id, &get("bench", "upload"), count, size as u64).await;
                }
                if dialing && task != "ping" {
                    let mut control = control.clone();
                    let name = StreamProtocol::try_from_owned(format!("/interop/{task}/1.0.0")).unwrap();
                    tokio::spawn(async move {
                        for _ in 0..count {
                            let mut s = match control.open_stream(peer_id, name.clone()).await { Ok(s) => s, Err(e) => die("open", e.to_string()) };
                            let data: Vec<u8> = (0..size).map(|_| rand::random()).collect();
                            if let Err(e) = s.write_all(&data).await { die("write", e.to_string()) }
                            if let Err(e) = s.close().await { die("close-write", e.to_string()) }
                            let mut got = vec![];
                            if let Err(e) = s.read_to_end(&mut got).await { die("read", format!("after {} bytes: {e}", got.len())) }
                            if got != data { die("compare", format!("got {} of {size} bytes", got.len())) }
                            out("echo", json!({"bytes": got.len()}));
                        }
                        out("done", json!({}));
                        std::process::exit(0);
                    });
                }
            }
            SwarmEvent::ConnectionClosed { peer_id, cause, .. } => out("closed", json!({"peer": peer_id.to_string(), "cause": format!("{cause:?}")})),
            SwarmEvent::OutgoingConnectionError { error, .. } => die("dial", error.to_string()),
            SwarmEvent::IncomingConnectionError { error, .. } => out("inbound-failed", json!({"message": error.to_string()})),
            SwarmEvent::Behaviour(BEvent::Ping(e)) => match e.result {
                Ok(rtt) => {
                    if dialing && task == "ping" {
                        out("ping", json!({"peer": e.peer.to_string(), "rtt_us": rtt.as_micros() as u64}));
                        pings += 1;
                        if pings == count { out("done", json!({})); return }
                    }
                }
                Err(e) => if dialing && task == "ping" { die("ping", e.to_string()) },
            },
            _ => {}
        }
    }
}
