// Vector generator on rust-libp2p; same modes and output as the Go one.
// The noise section uses `snow` directly (the library libp2p-noise wraps), because libp2p-noise
// has no way to fix its keys; the handshake payload there is assembled here.
use futures::{io::AsyncReadExt as _, io::AsyncWriteExt as _, StreamExt};
use libp2p::{core::{PeerRecord, SignedEnvelope}, identity::{Keypair, PublicKey}, tls, Multiaddr, PeerId};
use serde_json::{json, Map, Value};
use std::{sync::{Arc, Mutex}, time::Duration};
use tokio_util::compat::TokioAsyncReadCompatExt;

fn unhex(v: &Value) -> Vec<u8> { hex::decode(v.as_str().unwrap()).unwrap() }
fn uv(mut n: usize, out: &mut Vec<u8>) { while n > 127 { out.push(n as u8 | 128); n >>= 7 } out.push(n as u8) }
fn field(tag: u8, body: &[u8], out: &mut Vec<u8>) { out.push(tag); uv(body.len(), out); out.extend_from_slice(body) }

/// rust-libp2p reads RSA private keys only as PKCS#8, the spec's protobuf holds PKCS#1.
fn private_key(proto: &[u8]) -> Result<Keypair, String> {
    if proto.starts_with(&[8, 0, 0x12]) {
        let mut body = &proto[3..];
        while body[0] & 128 != 0 { body = &body[1..] }
        let der = |tag: u8, b: Vec<u8>| { let mut o = vec![tag, 0x82, (b.len() >> 8) as u8, b.len() as u8]; o.extend(b); o };
        let mut inner = vec![2, 1, 0, 0x30, 13, 6, 9, 0x2a, 0x86, 0x48, 0x86, 0xf7, 13, 1, 1, 1, 5, 0];
        inner.extend(der(4, body[1..].to_vec()));
        return Keypair::rsa_from_pkcs8(&mut der(0x30, inner)).map_err(|e| e.to_string());
    }
    Keypair::from_protobuf_encoding(proto).map_err(|e| e.to_string())
}

fn check(s: &Value) -> Value {
    let (mut sigs, mut envs, mut certs) = (Map::new(), Map::new(), Map::new());
    for (n, x) in s["signatures"].as_object().unwrap() {
        let ok = PublicKey::try_decode_protobuf(&unhex(&x["public"])).is_ok_and(|k| k.verify(&unhex(&x["message"]), &unhex(&x["signature"])));
        sigs.insert(n.clone(), json!(ok));
    }
    for (n, x) in s["envelopes"].as_object().unwrap() {
        let r = SignedEnvelope::from_protobuf_encoding(&unhex(x)).ok().and_then(|e| PeerRecord::from_signed_envelope_interop(e).ok());
        envs.insert(n.clone(), json!(r.map(|r| r.peer_id().to_string())));
    }
    for (n, x) in s["certificates"].as_object().unwrap() {
        let der = unhex(x).into();
        let id = tls::certificate::parse(&der).ok().map(|c| c.peer_id().to_string());
        certs.insert(n.clone(), json!(id));
    }
    json!({"signatures": sigs, "envelopes": envs, "certificates": certs})
}

fn noise(n: &Value) -> Value {
    let mut out = json!({"protocol": "Noise_XX_25519_ChaChaPoly_SHA256"});
    let get = |k: &str| unhex(&n[k]);
    let mut side = |name: &str, initiator: bool| {
        let id = Keypair::ed25519_from_bytes(get(&format!("{name}_seed"))).unwrap();
        let secret = get(&format!("{name}_static"));
        let public = x25519(&secret);
        let sig = id.sign(&[b"noise-libp2p-static-key:".as_slice(), &public].concat()).unwrap();
        let mut payload = vec![];
        field(0x0a, &id.public().encode_protobuf(), &mut payload);
        field(0x12, &sig, &mut payload);
        out[format!("{name}_static_public")] = json!(hex::encode(&public));
        out[format!("{name}_payload")] = json!(hex::encode(&payload));
        out[format!("{name}_peer_id")] = json!(id.public().to_peer_id().to_string());
        let eph = get(&format!("{name}_ephemeral"));
        let b = snow::Builder::new("Noise_XX_25519_ChaChaPoly_SHA256".parse().unwrap()).local_private_key(&secret).unwrap().fixed_ephemeral_key_for_testing_only(&eph);
        (if initiator { b.build_initiator() } else { b.build_responder() }.unwrap(), payload)
    };
    let (mut a, pa) = side("initiator", true);
    let (mut b, pb) = side("responder", false);
    let prefixed = |m: &[u8]| hex::encode([&(m.len() as u16).to_be_bytes()[..], m].concat());
    let (mut buf, mut sink) = (vec![0u8; 65535], vec![0u8; 65535]);
    let l = a.write_message(&[], &mut buf).unwrap(); b.read_message(&buf[..l], &mut sink).unwrap(); out["message_1"] = json!(prefixed(&buf[..l]));
    let l = b.write_message(&pb, &mut buf).unwrap(); a.read_message(&buf[..l], &mut sink).unwrap(); out["message_2"] = json!(prefixed(&buf[..l]));
    let l = a.write_message(&pa, &mut buf).unwrap(); b.read_message(&buf[..l], &mut sink).unwrap(); out["message_3"] = json!(prefixed(&buf[..l]));
    out["handshake_hash"] = json!(hex::encode(a.get_handshake_hash()));
    for (state, name) in [(a, "initiator"), (b, "responder")] {
        let mut t = state.into_transport_mode().unwrap();
        out[format!("{name}_records")] = n[format!("{name}_sends")].as_array().unwrap().iter()
            .map(|p| { let l = t.write_message(&unhex(p), &mut buf).unwrap(); json!(prefixed(&buf[..l])) }).collect();
        if name == "initiator" { let l = t.write_message(&[], &mut buf).unwrap(); out["initiator_empty_record_after"] = json!(prefixed(&buf[..l])); }
    }
    out
}

fn x25519(secret: &[u8]) -> Vec<u8> {
    x25519_dalek::x25519(secret.try_into().unwrap(), x25519_dalek::X25519_BASEPOINT_BYTES).to_vec()
}

fn expand(v: &Value) -> Vec<u8> {
    let s = v.as_str().unwrap();
    let (head, tail) = s.split_once('|').unwrap_or((s, ""));
    let mut b = hex::decode(head).unwrap();
    if let Some((c, n)) = tail.split_once('*') { b.extend(hex::decode(c).unwrap().repeat(n.parse().unwrap())) }
    b
}

async fn serve(mut s: yamux::Stream, reply: &'static str, seen: Arc<Mutex<Vec<String>>>) {
    let mut b = vec![];
    let r = s.read_to_end(&mut b).await;
    let text = if b.len() > 64 { format!("({} bytes)", b.len()) } else { String::from_utf8_lossy(&b).into_owned() };
    seen.lock().unwrap().push(format!("{text} {}", if r.is_ok() { "eof" } else { "error" }));
    if r.is_ok() && !reply.is_empty() { let _ = s.write_all(reply.as_bytes()).await; let _ = s.close().await; }
}

/// Play fixed frames against one session and record what it does.
async fn yamux_run(frames: &[Value], client: bool) -> Value {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let far = tokio::net::TcpStream::connect(l.local_addr().unwrap()).await.unwrap();
    let near = l.accept().await.unwrap().0;
    let (mut far_r, mut far_w) = far.into_split();
    let wire = tokio::spawn(async move { let mut b = vec![]; let _ = far_r.read_to_end(&mut b).await; b });
    let mode = if client { yamux::Mode::Client } else { yamux::Mode::Server };
    let mut c = yamux::Connection::new(near.compat(), yamux::Config::default(), mode);
    let seen = Arc::new(Mutex::new(vec![]));
    let ended = Arc::new(Mutex::new(false));
    if client {
        let mut s = futures::future::poll_fn(|cx| c.poll_new_outbound(cx)).await.unwrap();
        let seen = seen.clone();
        tokio::spawn(async move { let _ = s.write_all(b"hello").await; let _ = s.close().await; serve(s, "", seen).await });
    }
    let (seen2, ended2) = (seen.clone(), ended.clone());
    let driver = tokio::spawn(async move {
        let mut inbound = futures::stream::poll_fn(move |cx| c.poll_next_inbound(cx));
        while let Some(Ok(s)) = inbound.next().await { tokio::spawn(serve(s, "world", seen2.clone())); }
        *ended2.lock().unwrap() = true;
    });
    if client { tokio::time::sleep(Duration::from_millis(200)).await }
    for f in frames { let _ = far_w.write_all(&expand(f)).await; }
    tokio::time::sleep(Duration::from_millis(400)).await;
    let closed = *ended.lock().unwrap();
    driver.abort();
    let _ = driver.await;
    let sent = tokio::time::timeout(Duration::from_secs(2), wire).await.map(|b| hex::encode(b.unwrap())).unwrap_or_default();
    let streams = seen.lock().unwrap().clone();
    let _ = closed; // a rust connection stays in "closing" until the remote hangs up, so this says nothing
    json!({"streams": streams, "sent": sent})
}

#[tokio::main]
async fn main() {
    let args: Vec<String> = std::env::args().collect();
    let v: Value = serde_json::from_slice(&std::fs::read(&args[2]).unwrap()).unwrap();
    if args[1] == "check" { println!("{}", check(&v)); return }
    let mut r = json!({"keys": {}, "public_keys": {}, "peer_ids": {}, "signatures": {}, "envelopes": {}, "certificates": {},
        "multiaddr_text": {}, "multiaddr_bytes": {}, "noise": {}, "yamux_server": {}, "yamux_client": {}});
    let addrs: Vec<Multiaddr> = v["record"]["addresses"].as_array().unwrap().iter().map(|a| a.as_str().unwrap().parse().unwrap()).collect();
    for (name, x) in v["private_keys"].as_object().unwrap() {
        let k = match private_key(&unhex(x)) { Ok(k) => k, Err(e) => { r["keys"][name] = json!({"public": null, "error": e}); continue } };
        let id = k.public().to_peer_id();
        let public = hex::encode(k.public().encode_protobuf());
        // Neither RSA re-encoding nor CIDv1 text exist in rust-libp2p, so those fields are left out.
        r["keys"][name] = json!({"public": public, "peer_id": id.to_string(), "peer_id_bytes": hex::encode(id.to_bytes())});
        if let Ok(p) = k.to_protobuf_encoding() { r["keys"][name]["private_reencoded"] = json!(hex::encode(p)); }
        for (m, msg) in v["messages"].as_object().unwrap() {
            r["signatures"][format!("{name}/{m}")] = json!({"public": public, "message": msg, "signature": hex::encode(k.sign(&unhex(msg)).unwrap())});
        }
        // PeerRecord::new_interop stamps the current time, so seal the payload by hand.
        let mut payload = vec![];
        field(0x0a, &id.to_bytes(), &mut payload);
        payload.push(0x10); uv(v["record"]["seq"].as_u64().unwrap() as usize, &mut payload);
        for a in &addrs { let mut one = vec![]; field(0x0a, &a.to_vec(), &mut one); field(0x1a, &one, &mut payload); }
        let e = SignedEnvelope::new(&k, "libp2p-peer-record".into(), vec![3, 1], payload).unwrap();
        r["envelopes"][name] = json!({"envelope": hex::encode(e.into_protobuf_encoding())});
        let own = PeerRecord::new_interop(&k, addrs.clone()).unwrap().into_signed_envelope();
        r["envelopes"][format!("{name}/rust-timestamped")] = json!({"envelope": hex::encode(own.into_protobuf_encoding())});
        let (cert, key) = tls::certificate::generate(&k).unwrap();
        r["certificates"][name] = json!({"certificate": hex::encode(cert.as_ref()), "certificate_key_pkcs8": hex::encode(key.secret_der())});
    }
    for (name, x) in v["public_keys"].as_object().unwrap() {
        r["public_keys"][name] = match PublicKey::try_decode_protobuf(&unhex(x)) {
            Ok(k) => json!({"peer_id": k.to_peer_id().to_string(), "reencoded": hex::encode(k.encode_protobuf())}),
            Err(_) => json!({"peer_id": null}),
        };
    }
    for t in v["peer_id_texts"].as_array().unwrap() {
        let t = t.as_str().unwrap();
        r["peer_ids"][t] = match t.parse::<PeerId>() { Ok(p) => json!({"bytes": hex::encode(p.to_bytes()), "text": p.to_string()}), Err(_) => json!({"bytes": null}) };
    }
    for t in v["multiaddr_texts"].as_array().unwrap() {
        let t = t.as_str().unwrap();
        r["multiaddr_text"][t] = match t.parse::<Multiaddr>() { Ok(a) => json!({"bytes": hex::encode(a.to_vec()), "text": a.to_string()}), Err(_) => json!({"bytes": null}) };
    }
    for (name, x) in v["multiaddr_bytes"].as_object().unwrap() {
        r["multiaddr_bytes"][name] = match Multiaddr::try_from(unhex(x)) { Ok(a) => json!({"text": a.to_string(), "reencoded": hex::encode(a.to_vec())}), Err(_) => json!({"text": null}) };
    }
    r["noise"]["no extensions"] = noise(&v["noise"]);
    for (name, frames) in v["yamux_server"].as_object().unwrap() {
        r["yamux_server"][name] = yamux_run(frames.as_array().unwrap(), false).await;
    }
    r["yamux_client"]["open, hello, close"] = yamux_run(v["yamux_client_reply"].as_array().unwrap(), true).await;
    println!("{r}");
}
