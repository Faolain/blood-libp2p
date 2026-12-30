// near -dial ADDR -ca FILE.der: dials one address over secure WebSocket, trusting that authority beside the public ones, and
// pings. For interop/autotls.
use futures::StreamExt;
use libp2p::{core::upgrade::Version, dns, noise, ping, swarm::SwarmEvent, tcp, websocket, yamux, Multiaddr, Transport};
use std::time::Duration;

fn end(event: &str, text: String) -> ! {
    let key = if event == "ping" { "rtt" } else { "message" };
    println!("{}", serde_json::json!({ "event": event, "impl": "rust", key: text }));
    std::process::exit((event != "ping") as i32)
}

#[tokio::main]
async fn main() {
    let args: Vec<String> = std::env::args().collect();
    let arg = |name: &str| args.iter().position(|a| a == name).and_then(|i| args.get(i + 1)).unwrap_or_else(|| end("error", format!("{name} is missing")));
    let to: Multiaddr = arg("-dial").parse().unwrap_or_else(|e| end("error", format!("{e}")));
    let ca = std::fs::read(arg("-ca")).unwrap_or_else(|e| end("error", e.to_string()));
    let mut trust = websocket::tls::Config::builder();
    trust.add_trust(&websocket::tls::Certificate::new(ca)).unwrap_or_else(|e| end("error", e.to_string()));
    let mut swarm = libp2p::SwarmBuilder::with_new_identity()
        .with_tokio()
        .with_other_transport(|key| {
            // The names are resolved below the WebSocket, or it couldn't check them.
            let tcp = dns::tokio::Transport::system(tcp::tokio::Transport::new(tcp::Config::default())).unwrap();
            let mut ws = websocket::Config::new(tcp);
            ws.set_tls_config(trust.finish());
            ws.upgrade(Version::V1).authenticate(noise::Config::new(key).unwrap()).multiplex(yamux::Config::default())
        })
        .unwrap()
        .with_behaviour(|_| ping::Behaviour::default())
        .unwrap()
        .with_swarm_config(|c| c.with_idle_connection_timeout(Duration::from_secs(15)))
        .build();
    swarm.dial(to).unwrap_or_else(|e| end("error", format!("{e:?}")));
    let wait = async {
        loop {
            match swarm.select_next_some().await {
                SwarmEvent::Behaviour(ping::Event { result: Ok(rtt), .. }) => end("ping", format!("{rtt:?}")),
                SwarmEvent::Behaviour(ping::Event { result: Err(e), .. }) => end("error", format!("{e:?}")),
                SwarmEvent::OutgoingConnectionError { error, .. } => end("error", format!("{error:?}")),
                _ => {}
            }
        }
    };
    let _ = tokio::time::timeout(Duration::from_secs(12), wait).await;
    end("error", "nothing within 12 s".into())
}
