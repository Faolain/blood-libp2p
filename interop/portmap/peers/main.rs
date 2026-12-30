// rust-libp2p behind a home router, with the upnp behaviour: prints its events.
use futures::StreamExt;
use libp2p::{identify, noise, ping, swarm::NetworkBehaviour, tcp, upnp, yamux};
#[derive(NetworkBehaviour)]
struct B { upnp: upnp::tokio::Behaviour, ping: ping::Behaviour, identify: identify::Behaviour }
#[tokio::main]
async fn main() {
    let mut s = libp2p::SwarmBuilder::with_new_identity().with_tokio()
        .with_tcp(tcp::Config::default(), noise::Config::new, yamux::Config::default).unwrap().with_quic()
        .with_behaviour(|k| B { upnp: upnp::tokio::Behaviour::default(), ping: Default::default(), identify: identify::Behaviour::new(identify::Config::new("/x/1".into(), k.public())) }).unwrap()
        .with_swarm_config(|c| c.with_idle_connection_timeout(std::time::Duration::from_secs(60))).build();
    for a in std::env::args().nth(1).unwrap().split(',') { s.listen_on(a.parse().unwrap()).unwrap(); }
    println!("peer {}", s.local_peer_id());
    let start = std::time::Instant::now();
    let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()).unwrap();
    loop {
        tokio::select! {
            _ = term.recv() => { println!("closed"); return; }
            e = s.select_next_some() => println!("{:.1} {:?}", start.elapsed().as_secs_f32(), e),
        }
    }
}
