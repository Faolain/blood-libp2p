// The perf responder and the measurements behind --do perf.
use crate::{emit, fail, Behaviour, BehaviourEvent};
use futures::{AsyncReadExt, AsyncWriteExt, StreamExt};
use libp2p::{core::{transport::PortUse, upgrade::{DeniedUpgrade, ReadyUpgrade}, Endpoint}, gossipsub,
    swarm::{handler::ConnectionEvent, ConnectionDenied, ConnectionHandler, ConnectionHandlerEvent, ConnectionId, FromSwarm, NetworkBehaviour, SubstreamProtocol, SwarmEvent, ToSwarm}, Multiaddr, PeerId, Stream, StreamProtocol, Swarm};
use serde_json::json;
use std::{convert::Infallible, task::{Context, Poll}, sync::{atomic::{AtomicUsize, Ordering}, Arc}, time::{Duration, Instant}};

const PERF: StreamProtocol = StreamProtocol::new("/perf/1.0.0");
const PING: StreamProtocol = StreamProtocol::new("/ipfs/ping/1.0.0");
static ZEROS: [u8; 65536] = [0; 65536];
type Failure = Box<dyn std::error::Error + Send + Sync>;

async fn send_zeros(s: &mut Stream, mut n: u64) -> std::io::Result<()> {
    while n > 0 {
        let k = n.min(ZEROS.len() as u64);
        s.write_all(&ZEROS[..k as usize]).await?;
        n -= k;
    }
    Ok(())
}

async fn drain(s: &mut Stream) -> std::io::Result<u64> {
    let (mut buf, mut total) = (vec![0u8; 65536], 0);
    loop {
        match s.read(&mut buf).await? {
            0 => return Ok(total),
            n => total += n as u64,
        }
    }
}

async fn answer(mut s: Stream) -> std::io::Result<()> {
    let mut head = [0u8; 8];
    s.read_exact(&mut head).await?;
    drain(&mut s).await?;
    send_zeros(&mut s, u64::from_be_bytes(head)).await?;
    s.close().await
}

/// Answers perf streams. libp2p-stream would do, but it drops every inbound stream that arrives
/// while its zero-capacity channel is occupied (its README says so), so a second concurrent stream
/// is often lost.
pub struct Server;
pub struct ServerHandler;

impl ConnectionHandler for ServerHandler {
    type FromBehaviour = Infallible;
    type ToBehaviour = Infallible;
    type InboundProtocol = ReadyUpgrade<StreamProtocol>;
    type OutboundProtocol = DeniedUpgrade;
    type InboundOpenInfo = ();
    type OutboundOpenInfo = ();
    fn listen_protocol(&self) -> SubstreamProtocol<Self::InboundProtocol> { SubstreamProtocol::new(ReadyUpgrade::new(PERF), ()) }
    fn poll(&mut self, _: &mut Context<'_>) -> Poll<ConnectionHandlerEvent<DeniedUpgrade, (), Infallible>> { Poll::Pending }
    fn on_behaviour_event(&mut self, e: Infallible) { match e {} }
    fn on_connection_event(&mut self, e: ConnectionEvent<Self::InboundProtocol, Self::OutboundProtocol>) {
        if let ConnectionEvent::FullyNegotiatedInbound(f) = e { tokio::spawn(answer(f.protocol)); }
    }
}

impl NetworkBehaviour for Server {
    type ConnectionHandler = ServerHandler;
    type ToSwarm = Infallible;
    fn handle_established_inbound_connection(&mut self, _: ConnectionId, _: PeerId, _: &Multiaddr, _: &Multiaddr) -> Result<ServerHandler, ConnectionDenied> { Ok(ServerHandler) }
    fn handle_established_outbound_connection(&mut self, _: ConnectionId, _: PeerId, _: &Multiaddr, _: Endpoint, _: PortUse) -> Result<ServerHandler, ConnectionDenied> { Ok(ServerHandler) }
    fn on_swarm_event(&mut self, _: FromSwarm) {}
    fn on_connection_handler_event(&mut self, _: PeerId, _: ConnectionId, e: Infallible) { match e {} }
    fn poll(&mut self, _: &mut Context<'_>) -> Poll<ToSwarm<Infallible, Infallible>> { Poll::Pending }
}

async fn transfer(mut c: libp2p_stream::Control, peer: PeerId, up: u64, down: u64) -> Result<(), Failure> {
    let mut s = c.open_stream(peer, PERF).await?;
    s.write_all(&down.to_be_bytes()).await?;
    send_zeros(&mut s, up).await?;
    s.close().await?;
    let got = drain(&mut s).await?;
    if got != down { return Err(format!("short download: {got} of {down}").into()) }
    Ok(())
}

async fn parallel(c: &libp2p_stream::Control, peer: PeerId, count: usize, width: usize, up: u64, down: u64) -> Result<Vec<Duration>, Failure> {
    let next = Arc::new(AtomicUsize::new(0));
    let workers: Vec<_> = (0..width.min(count)).map(|_| {
        let (c, next) = (c.clone(), next.clone());
        tokio::spawn(async move {
            let mut took = vec![];
            while next.fetch_add(1, Ordering::Relaxed) < count {
                let start = Instant::now();
                transfer(c.clone(), peer, up, down).await?;
                took.push(start.elapsed());
            }
            Ok::<_, Failure>(took)
        })
    }).collect();
    let mut all = vec![];
    for w in workers { all.extend(w.await??) }
    Ok(all)
}

fn report(bench: &str, mut took: Vec<Duration>, bytes: u64, seconds: f64) {
    let mut r = json!({"bench": bench, "ops": took.len(), "bytes": bytes, "seconds": seconds});
    if !matches!(bench, "upload" | "download" | "gossip") {
        took.sort();
        let us = |i: usize| took[i].as_nanos() as f64 / 1000.0;
        r["latency_us"] = json!({"min": us(0), "median": us(took.len() / 2), "p99": us(took.len() * 99 / 100)});
    }
    emit("perf", r);
}

/// Answers pings in place of the ping behaviour, which would open a second stream. The other side has to find ping here, or
/// rust-libp2p stops answering ours for good. It asks as soon as it is connected, so this comes before the dial.
pub fn answer_pings(mut c: libp2p_stream::Control) {
    let Ok(mut incoming) = c.accept(PING) else { return };
    tokio::spawn(async move {
        while let Some((_, mut s)) = incoming.next().await {
            tokio::spawn(async move {
                let mut buf = [0u8; 32];
                while s.read_exact(&mut buf).await.is_ok() && s.write_all(&buf).await.is_ok() && s.flush().await.is_ok() {}
            });
        }
    });
}

/// The measurements that only need streams; the caller keeps the swarm running meanwhile.
async fn streams(c: libp2p_stream::Control, peer: PeerId, bench: String, count: usize, width: usize, size: u64) -> Result<(), Failure> {
    let mut ping = if bench == "ping" { Some(c.clone().open_stream(peer, PING).await?) } else { None };
    for warm in [true, false] {
        let n = if warm { (count / 10).max(1) } else { count };
        let part = if warm { (size / 10).max(1) } else { size };
        if !warm { emit("perf-start", json!({})) }
        let start = Instant::now();
        let (took, bytes) = match bench.as_str() {
            "upload" => (parallel(&c, peer, width, width, part, 0).await?, part * width as u64),
            "download" => (parallel(&c, peer, width, width, 0, part).await?, part * width as u64),
            "streams" => (parallel(&c, peer, n, width, 0, 0).await?, 0),
            "reqres" => (parallel(&c, peer, n, width, size, size).await?, 2 * size * n as u64),
            "ping" => {
                let (s, mut buf, mut took) = (ping.as_mut().unwrap(), [0u8; 32], vec![]);
                for _ in 0..n {
                    let start = Instant::now();
                    s.write_all(&buf).await?;
                    s.flush().await?;
                    s.read_exact(&mut buf).await?;
                    took.push(start.elapsed());
                }
                (took, 64 * n as u64)
            }
            other => return Err(format!("unknown --bench {other}").into()),
        };
        if !warm { report(&bench, took, bytes, start.elapsed().as_secs_f64()) }
    }
    Ok(())
}

async fn connect(swarm: &mut Swarm<Behaviour>, addr: Multiaddr, peer: PeerId, count: usize) -> Vec<Duration> {
    let mut took = vec![];
    for _ in 0..count {
        let _ = swarm.disconnect_peer_id(peer);
        while swarm.is_connected(&peer) { swarm.select_next_some().await; }
        let start = Instant::now();
        swarm.dial(addr.clone()).unwrap_or_else(|e| fail("perf", e));
        loop {
            match swarm.select_next_some().await {
                SwarmEvent::ConnectionEstablished { peer_id, .. } if peer_id == peer => break,
                SwarmEvent::OutgoingConnectionError { error, .. } => fail("perf", error),
                _ => {}
            }
        }
        took.push(start.elapsed());
    }
    took
}

async fn gossip(swarm: &mut Swarm<Behaviour>, topic: &str, next: &mut u64, count: usize, size: usize) {
    let topic = gossipsub::IdentTopic::new(topic);
    let (mut sent, mut open) = (0, 0);
    while sent < count || open > 0 {
        while sent < count && open < 16 {
            let mut b = vec![0u8; size.max(8)];
            b[..8].copy_from_slice(&next.to_be_bytes());
            *next += 1;
            let g = swarm.behaviour_mut().gossipsub.as_mut().unwrap();
            if let Err(e) = g.publish(topic.clone(), b) { fail("perf", e) }
            sent += 1;
            open += 1;
        }
        if let SwarmEvent::Behaviour(BehaviourEvent::Gossipsub(gossipsub::Event::Message { .. })) = swarm.select_next_some().await {
            open -= 8;
        }
    }
}

/// Runs after the first connection. `subscribed` is how many topics the listener has joined.
pub async fn run(swarm: &mut Swarm<Behaviour>, addr: Multiaddr, peer: PeerId, bench: &str, topic: &str, count: usize, width: usize, size: usize) {
    match bench {
        "connect" => {
            connect(swarm, addr.clone(), peer, (count / 10).max(1)).await;
            emit("perf-start", json!({}));
            let start = Instant::now();
            let took = connect(swarm, addr, peer, count).await;
            report(bench, took, 0, start.elapsed().as_secs_f64());
        }
        "gossip" => {
            let mut subscribed = 0;
            while subscribed < 2 {
                if let SwarmEvent::Behaviour(BehaviourEvent::Gossipsub(gossipsub::Event::Subscribed { .. })) = swarm.select_next_some().await { subscribed += 1 }
            }
            let mesh = tokio::time::sleep(Duration::from_millis(1500));
            tokio::pin!(mesh);
            loop { tokio::select! { _ = &mut mesh => break, _ = swarm.select_next_some() => {} } }
            let mut next = 0;
            gossip(swarm, topic, &mut next, (count / 10).max(1), size).await;
            emit("perf-start", json!({}));
            let start = Instant::now();
            gossip(swarm, topic, &mut next, count, size).await;
            report(bench, vec![Duration::ZERO; count], (count * size) as u64, start.elapsed().as_secs_f64());
        }
        _ => {
            let job = tokio::spawn(streams(swarm.behaviour().stream.new_control(), peer, bench.into(), count, width, size as u64));
            tokio::pin!(job);
            loop {
                tokio::select! {
                    r = &mut job => match r { Ok(Ok(())) => break, Ok(Err(e)) => fail("perf", e), Err(e) => fail("perf", e) },
                    _ = swarm.select_next_some() => {}
                }
            }
        }
    }
    emit("done", json!({}));
}
