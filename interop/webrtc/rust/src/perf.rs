// --do perf: one stream up or down, or new connections one after another. A tenth of the job warms up.
use std::time::{Duration, Instant};

use futures::{AsyncReadExt, AsyncWriteExt, StreamExt};
use libp2p::{swarm::SwarmEvent, Multiaddr, PeerId, Stream, StreamProtocol, Swarm};
use libp2p_stream::{Control, IncomingStreams};
use serde_json::json;

use crate::{die, out, B};

pub const PERF: StreamProtocol = StreamProtocol::new("/perf/1.0.0");
// rust can't read a message above 8 KiB, not even its own. And without a flush after each piece it puts
// two frames into one message, which is then too large for its own limit.
static ZEROS: [u8; 8000] = [0; 8000];
type Failure = Box<dyn std::error::Error + Send + Sync>;

async fn send_zeros(s: &mut Stream, mut n: u64) -> std::io::Result<()> {
    while n > 0 {
        let k = n.min(ZEROS.len() as u64);
        s.write_all(&ZEROS[..k as usize]).await?;
        s.flush().await?;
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

pub async fn serve(mut incoming: IncomingStreams) {
    while let Some((_, mut s)) = incoming.next().await {
        tokio::spawn(async move {
            let mut head = [0u8; 8];
            s.read_exact(&mut head).await?;
            drain(&mut s).await?;
            send_zeros(&mut s, u64::from_be_bytes(head)).await?;
            s.close().await
        });
    }
}

async fn transfer(mut c: Control, peer: PeerId, up: u64, down: u64) -> Result<(), Failure> {
    let mut s = c.open_stream(peer, PERF).await?;
    s.write_all(&down.to_be_bytes()).await?;
    s.flush().await?;
    send_zeros(&mut s, up).await?;
    s.close().await?;
    let got = drain(&mut s).await?;
    if got != down { return Err(format!("short download: {got} of {down}").into()) }
    Ok(())
}

/// How long each dial took, and the time and number of those that failed.
async fn connect(swarm: &mut Swarm<B>, addr: &Multiaddr, peer: PeerId, count: usize) -> (Vec<Duration>, Duration, usize) {
    let (mut took, mut lost, mut failed) = (vec![], Duration::ZERO, 0);
    while took.len() < count {
        let _ = swarm.disconnect_peer_id(peer);
        while swarm.is_connected(&peer) { swarm.select_next_some().await; }
        let start = Instant::now();
        swarm.dial(addr.clone()).unwrap_or_else(|e| die("perf", e.to_string()));
        loop {
            match swarm.select_next_some().await {
                SwarmEvent::ConnectionEstablished { peer_id, .. } if peer_id == peer => {
                    took.push(start.elapsed());
                    break
                }
                SwarmEvent::OutgoingConnectionError { error, .. } => {
                    lost += start.elapsed();
                    failed += 1;
                    if failed > count { die("perf", error.to_string()) }
                    break
                }
                _ => {}
            }
        }
    }
    (took, lost, failed)
}

/// Runs after the first connection.
pub async fn run(swarm: &mut Swarm<B>, addr: Multiaddr, peer: PeerId, bench: &str, count: usize, size: u64) {
    if bench == "connect" {
        connect(swarm, &addr, peer, (count / 10).max(1)).await;
        out("perf-start", json!({}));
        let start = Instant::now();
        let (mut took, lost, failed) = connect(swarm, &addr, peer, count).await;
        let seconds = (start.elapsed() - lost).as_secs_f64();
        took.sort();
        let us = |i: usize| took[i].as_nanos() as f64 / 1000.0;
        out("perf", json!({"bench": bench, "ops": count, "bytes": 0, "seconds": seconds, "failed": failed,
            "latency_us": {"min": us(0), "median": us(count / 2), "p99": us(count * 99 / 100)}}));
        return out("done", json!({}));
    }
    let up = match bench { "upload" => true, "download" => false, other => die("perf", format!("unknown --bench {other}")) };
    let (c, bench) = (swarm.behaviour().stream.new_control(), bench.to_string());
    let job = tokio::spawn(async move {
        let one = |n: u64| transfer(c.clone(), peer, if up { n } else { 0 }, if up { 0 } else { n });
        one((size / 10).max(1)).await?;
        out("perf-start", json!({}));
        let start = Instant::now();
        one(size).await?;
        out("perf", json!({"bench": bench, "ops": 1, "bytes": size, "seconds": start.elapsed().as_secs_f64()}));
        Ok::<_, Failure>(())
    });
    tokio::pin!(job);
    loop {
        tokio::select! {
            r = &mut job => match r { Ok(Ok(())) => break, Ok(Err(e)) => die("perf", e.to_string()), Err(e) => die("perf", e.to_string()) },
            _ = swarm.select_next_some() => {}
        }
    }
    out("done", json!({}));
}
