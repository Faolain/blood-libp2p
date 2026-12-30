// Vector generator on go-libp2p.
//
//	vectors gen inputs.json     produce values from the fixed inputs
//	vectors check samples.json  judge signatures, envelopes and certificates made by the others
package main

import (
	"bytes"
	"context"
	"crypto/x509"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"io"
	"net"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/flynn/noise"
	dhtpb "github.com/libp2p/go-libp2p-kad-dht/pb"
	pubsubpb "github.com/libp2p/go-libp2p-pubsub/pb"
	recordpb "github.com/libp2p/go-libp2p-record/pb"
	"github.com/libp2p/go-libp2p/core/crypto"
	"github.com/libp2p/go-libp2p/core/peer"
	"github.com/libp2p/go-libp2p/core/record"
	circuitpb "github.com/libp2p/go-libp2p/p2p/protocol/circuitv2/pb"
	"github.com/libp2p/go-libp2p/p2p/protocol/circuitv2/proto"
	identifypb "github.com/libp2p/go-libp2p/p2p/protocol/identify/pb"
	noisepb "github.com/libp2p/go-libp2p/p2p/security/noise/pb"
	libp2ptls "github.com/libp2p/go-libp2p/p2p/security/tls"
	"github.com/libp2p/go-yamux/v5"
	ma "github.com/multiformats/go-multiaddr"
	pb "google.golang.org/protobuf/proto"
)

type fields = map[string]any
type section = map[string]fields

type inputs struct {
	PrivateKeys   map[string]string `json:"private_keys"`
	PublicKeys    map[string]string `json:"public_keys"`
	Messages      map[string]string `json:"messages"`
	PeerIDTexts   []string          `json:"peer_id_texts"`
	MultiaddrText []string          `json:"multiaddr_texts"`
	MultiaddrRaw  map[string]string `json:"multiaddr_bytes"`
	Record        struct {
		Seq       uint64
		Addresses []string
	}
	Noise struct {
		InitiatorSeed      string `json:"initiator_seed"`
		ResponderSeed      string `json:"responder_seed"`
		InitiatorStatic    string `json:"initiator_static"`
		ResponderStatic    string `json:"responder_static"`
		InitiatorEphemeral string `json:"initiator_ephemeral"`
		ResponderEphemeral string `json:"responder_ephemeral"`
		Muxers             []string
		InitiatorSends     []string `json:"initiator_sends"`
		ResponderSends     []string `json:"responder_sends"`
	}
	YamuxServer map[string][]string `json:"yamux_server"`
	YamuxReply  []string            `json:"yamux_client_reply"`
}

type samples struct {
	Signatures map[string]struct{ Public, Message, Signature string }
	Envelopes  map[string]string
	Certs      map[string]string `json:"certificates"`
}

func must[T any](v T, err error) T {
	if err != nil {
		panic(err)
	}
	return v
}
func h(b []byte) string    { return hex.EncodeToString(b) }
func unhex(s string) []byte { return must(hex.DecodeString(s)) }

func expand(s string) []byte {
	head, tail, more := strings.Cut(s, "|")
	b := unhex(head)
	if more {
		c, n, _ := strings.Cut(tail, "*")
		b = append(b, bytes.Repeat(unhex(c), must(strconv.Atoi(n)))...)
	}
	return b
}

func idText(k crypto.PubKey) string { return must(peer.IDFromPublicKey(k)).String() }

func main() {
	raw := must(os.ReadFile(os.Args[2]))
	var out any
	if os.Args[1] == "check" {
		var s samples
		if err := json.Unmarshal(raw, &s); err != nil {
			panic(err)
		}
		out = check(s)
	} else {
		var in inputs
		if err := json.Unmarshal(raw, &in); err != nil {
			panic(err)
		}
		out = gen(in)
	}
	e := json.NewEncoder(os.Stdout)
	e.SetEscapeHTML(false)
	if err := e.Encode(out); err != nil {
		panic(err)
	}
}

func check(s samples) any {
	sigs, envs, certs := map[string]any{}, map[string]any{}, map[string]any{}
	for name, x := range s.Signatures {
		ok := false
		if k, err := crypto.UnmarshalPublicKey(unhex(x.Public)); err == nil {
			ok, err = k.Verify(unhex(x.Message), unhex(x.Signature))
			ok = ok && err == nil
		}
		sigs[name] = ok
	}
	for name, x := range s.Envelopes {
		var r peer.PeerRecord
		envs[name] = nil
		if _, err := record.ConsumeTypedEnvelope(unhex(x), &r); err == nil {
			envs[name] = r.PeerID.String()
		}
	}
	for name, x := range s.Certs {
		certs[name] = nil
		if c, err := x509.ParseCertificate(unhex(x)); err == nil {
			if k, err := libp2ptls.PubKeyFromCertChain([]*x509.Certificate{c}); err == nil {
				certs[name] = idText(k)
			}
		}
	}
	return map[string]any{"signatures": sigs, "envelopes": envs, "certificates": certs}
}

func gen(in inputs) any {
	r := map[string]section{}
	for _, s := range []string{"keys", "public_keys", "peer_ids", "signatures", "envelopes", "certificates", "multiaddr_text", "multiaddr_bytes", "noise", "yamux_server", "yamux_client", "messages"} {
		r[s] = section{}
	}
	var spec crypto.PrivKey
	addrs := []ma.Multiaddr{}
	rawAddrs := [][]byte{}
	for _, a := range in.Record.Addresses {
		m := must(ma.NewMultiaddr(a))
		addrs, rawAddrs = append(addrs, m), append(rawAddrs, m.Bytes())
	}
	for name, x := range in.PrivateKeys {
		k, err := crypto.UnmarshalPrivateKey(unhex(x))
		if err != nil {
			r["keys"][name] = fields{"public": nil, "error": err.Error()}
			continue
		}
		if name == "spec-ed25519" {
			spec = k
		}
		id := must(peer.IDFromPrivateKey(k))
		r["keys"][name] = fields{"public": h(must(crypto.MarshalPublicKey(k.GetPublic()))), "private_reencoded": h(must(crypto.MarshalPrivateKey(k))),
			"peer_id": id.String(), "peer_id_bytes": h([]byte(id)), "peer_id_cid": peer.ToCid(id).String()}
		for m, msg := range in.Messages {
			r["signatures"][name+"/"+m] = fields{"public": h(must(crypto.MarshalPublicKey(k.GetPublic()))), "message": msg, "signature": h(must(k.Sign(unhex(msg))))}
		}
		env := must(record.Seal(&peer.PeerRecord{PeerID: id, Addrs: addrs, Seq: in.Record.Seq}, k))
		r["envelopes"][name] = fields{"envelope": h(must(env.Marshal())), "payload": h(env.RawPayload), "payload_type": h(env.PayloadType)}
		identity := must(libp2ptls.NewIdentity(k))
		conf, _ := identity.ConfigForPeer("")
		r["certificates"][name] = fields{"certificate": h(conf.Certificates[0].Certificate[0]), "certificate_key_pkcs8": h(must(x509.MarshalPKCS8PrivateKey(conf.Certificates[0].PrivateKey)))}
	}
	for name, x := range in.PublicKeys {
		r["public_keys"][name] = fields{"peer_id": nil}
		if k, err := crypto.UnmarshalPublicKey(unhex(x)); err == nil {
			r["public_keys"][name] = fields{"peer_id": idText(k), "reencoded": h(must(crypto.MarshalPublicKey(k)))}
		}
	}
	for _, t := range in.PeerIDTexts {
		r["peer_ids"][t] = fields{"bytes": nil}
		if id, err := peer.Decode(t); err == nil {
			r["peer_ids"][t] = fields{"bytes": h([]byte(id)), "text": id.String()}
		}
	}
	for _, t := range in.MultiaddrText {
		r["multiaddr_text"][t] = fields{"bytes": nil}
		if m, err := ma.NewMultiaddr(t); err == nil {
			r["multiaddr_text"][t] = fields{"bytes": h(m.Bytes()), "text": m.String()}
		}
	}
	for name, x := range in.MultiaddrRaw {
		r["multiaddr_bytes"][name] = fields{"text": nil}
		if m, err := ma.NewMultiaddrBytes(unhex(x)); err == nil {
			r["multiaddr_bytes"][name] = fields{"text": m.String(), "reencoded": h(m.Bytes())}
		}
	}
	r["noise"]["no extensions"] = noiseRun(in, nil)
	r["noise"]["with muxers"] = noiseRun(in, &noisepb.NoiseExtensions{StreamMuxers: in.Noise.Muxers})
	for name, frames := range in.YamuxServer {
		r["yamux_server"][name] = yamuxRun(frames, false)
	}
	r["yamux_client"]["open, hello, close"] = yamuxRun(in.YamuxReply, true)
	messages(r["messages"], spec, in, addrs, rawAddrs)
	return r
}

func noiseRun(in inputs, ext *noisepb.NoiseExtensions) fields {
	n := in.Noise
	suite := noise.NewCipherSuite(noise.DH25519, noise.CipherChaChaPoly, noise.HashSHA256)
	out := fields{"protocol": "Noise_XX_25519_ChaChaPoly_SHA256"}
	side := func(name, seed, static, eph string, initiator bool) (*noise.HandshakeState, []byte) {
		// GenerateKeypair clamps nothing and takes the private key straight from the reader.
		s := must(noise.DH25519.GenerateKeypair(bytes.NewReader(unhex(static))))
		id, _, err := crypto.GenerateEd25519Key(bytes.NewReader(unhex(seed)))
		if err != nil {
			panic(err)
		}
		sig := must(id.Sign(append([]byte("noise-libp2p-static-key:"), s.Public...)))
		payload := must(pb.Marshal(&noisepb.NoiseHandshakePayload{IdentityKey: must(crypto.MarshalPublicKey(id.GetPublic())), IdentitySig: sig, Extensions: ext}))
		out[name+"_static_public"], out[name+"_payload"], out[name+"_peer_id"] = h(s.Public), h(payload), idText(id.GetPublic())
		return must(noise.NewHandshakeState(noise.Config{CipherSuite: suite, Pattern: noise.HandshakeXX, Initiator: initiator, StaticKeypair: s, Random: bytes.NewReader(unhex(eph))})), payload
	}
	a, pa := side("initiator", n.InitiatorSeed, n.InitiatorStatic, n.InitiatorEphemeral, true)
	b, pb := side("responder", n.ResponderSeed, n.ResponderStatic, n.ResponderEphemeral, false)
	prefixed := func(m []byte) string { return h(append(binary.BigEndian.AppendUint16(nil, uint16(len(m))), m...)) }
	m1, _, _, err := a.WriteMessage(nil, nil)
	must(0, err)
	_, _, _, err = b.ReadMessage(nil, m1)
	must(0, err)
	m2, _, _, err := b.WriteMessage(nil, pb)
	must(0, err)
	_, _, _, err = a.ReadMessage(nil, m2)
	must(0, err)
	m3, i2r, r2i, err := a.WriteMessage(nil, pa)
	must(0, err)
	_, _, _, err = b.ReadMessage(nil, m3)
	must(0, err)
	out["message_1"], out["message_2"], out["message_3"] = prefixed(m1), prefixed(m2), prefixed(m3)
	ki, kr := i2r.UnsafeKey(), r2i.UnsafeKey()
	out["handshake_hash"], out["key_initiator_to_responder"], out["key_responder_to_initiator"] = h(a.ChannelBinding()), h(ki[:]), h(kr[:])
	send := func(c *noise.CipherState, plain []string) []string {
		records := []string{}
		for _, p := range plain {
			records = append(records, prefixed(must(c.Encrypt(nil, nil, unhex(p)))))
		}
		return records
	}
	out["initiator_records"], out["responder_records"] = send(i2r, n.InitiatorSends), send(r2i, n.ResponderSends)
	// js never sends a record without content, so this one comes after everything compared with it.
	out["initiator_empty_record_after"] = send(i2r, []string{""})[0]
	return out
}

// yamuxRun plays fixed frames against one session and records what it does.
func yamuxRun(frames []string, client bool) fields {
	l := must(net.Listen("tcp", "127.0.0.1:0"))
	defer l.Close()
	far := must(net.Dial("tcp", l.Addr().String()))
	near := must(l.Accept())
	cfg := yamux.DefaultConfig()
	cfg.EnableKeepAlive = false
	cfg.MeasureRTTInterval = time.Hour
	cfg.LogOutput = io.Discard
	var mu sync.Mutex
	streams := []string{}
	wire := make(chan []byte, 1)
	go func() { b, _ := io.ReadAll(far); wire <- b }()
	serve := func(s *yamux.Stream, reply string) {
		b, err := io.ReadAll(s)
		mu.Lock()
		end := "eof"
		if err != nil {
			end = "error"
		}
		if len(b) > 64 {
			b = []byte("(" + strconv.Itoa(len(b)) + " bytes)")
		}
		streams = append(streams, string(b)+" "+end)
		mu.Unlock()
		if err == nil && reply != "" {
			s.Write([]byte(reply))
			s.Close()
		}
	}
	var session *yamux.Session
	if client {
		session = must(yamux.Client(near, cfg, nil))
		s := must(session.OpenStream(context.Background()))
		s.Write([]byte("hello"))
		s.CloseWrite()
		time.Sleep(200 * time.Millisecond)
		go serve(s, "")
	} else {
		session = must(yamux.Server(near, cfg, nil))
		go func() {
			for {
				s, err := session.AcceptStream()
				if err != nil {
					return
				}
				go serve(s, "world")
			}
		}()
	}
	for _, f := range frames {
		far.Write(expand(f))
	}
	time.Sleep(400 * time.Millisecond)
	closed := session.IsClosed()
	near.Close()
	b := <-wire
	mu.Lock()
	defer mu.Unlock()
	return fields{"streams": append([]string{}, streams...), "session_closed": closed, "sent": h(b)}
}

func messages(out section, k crypto.PrivKey, in inputs, addrs []ma.Multiaddr, raw [][]byte) {
	id := must(peer.IDFromPrivateKey(k))
	pub := must(crypto.MarshalPublicKey(k.GetPublic()))
	put := func(name string, m pb.Message) { out[name] = fields{"bytes": h(must(pb.Marshal(m)))} }
	env := must(must(record.Seal(&peer.PeerRecord{PeerID: id, Addrs: addrs, Seq: in.Record.Seq}, k)).Marshal())
	observed := must(ma.NewMultiaddr("/ip4/1.2.3.4/tcp/5678")).Bytes()

	put("identify/full", &identifypb.Identify{ProtocolVersion: pb.String("interop/1.0.0"), AgentVersion: pb.String("interop-vectors"), PublicKey: pub, ListenAddrs: raw,
		ObservedAddr: observed, Protocols: []string{"/ipfs/id/1.0.0", "/ipfs/ping/1.0.0"}, SignedPeerRecord: env})
	put("identify/protocols only", &identifypb.Identify{Protocols: []string{"/ipfs/ping/1.0.0"}})

	msg := &pubsubpb.Message{From: []byte(id), Data: []byte("hello gossip"), Seqno: []byte{0, 0, 0, 0, 0, 0, 0, 1}, Topic: pb.String("interop")}
	signed := append([]byte("libp2p-pubsub:"), must(pb.Marshal(msg))...)
	msg.Signature = must(k.Sign(signed))
	out["gossipsub/signature input"] = fields{"bytes": h(signed)}
	put("gossipsub/signed message", msg)
	put("gossipsub/subscribe", &pubsubpb.RPC{Subscriptions: []*pubsubpb.RPC_SubOpts{{Subscribe: pb.Bool(true), Topicid: pb.String("interop")}, {Subscribe: pb.Bool(false), Topicid: pb.String("old")}}})
	put("gossipsub/publish", &pubsubpb.RPC{Publish: []*pubsubpb.Message{msg}})
	ids := [][]byte{append([]byte(id), 0, 0, 0, 0, 0, 0, 0, 1), {0xff, 0x00, 0xfe}}
	put("gossipsub/control", &pubsubpb.RPC{Control: &pubsubpb.ControlMessage{
		Ihave: []*pubsubpb.ControlIHave{{TopicID: pb.String("interop"), MessageIDs: bytesIDs(ids)}},
		Iwant: []*pubsubpb.ControlIWant{{MessageIDs: bytesIDs(ids[:1])}},
		Graft: []*pubsubpb.ControlGraft{{TopicID: pb.String("interop")}},
		Prune: []*pubsubpb.ControlPrune{{TopicID: pb.String("interop"), Backoff: pb.Uint64(60), Peers: []*pubsubpb.PeerInfo{{PeerID: []byte(id), SignedPeerRecord: env}}}},
	}})
	put("gossipsub/idontwant", &pubsubpb.RPC{Control: &pubsubpb.ControlMessage{Idontwant: []*pubsubpb.ControlIDontWant{{MessageIDs: bytesIDs(ids)}}}})
	yes, group := pb.Bool(true), []byte{1, 0}
	put("gossipsub/1.3 greeting", &pubsubpb.RPC{
		Subscriptions: []*pubsubpb.RPC_SubOpts{{Subscribe: yes, Topicid: pb.String("interop"), RequestsPartial: yes, SupportsSendingPartial: yes}},
		Control:       &pubsubpb.ControlMessage{Extensions: &pubsubpb.ControlExtensions{PartialMessages: yes, TestExtension: yes}},
	})
	put("gossipsub/1.3 test extension", &pubsubpb.RPC{TestExtension: &pubsubpb.TestExtension{}})
	put("gossipsub/1.3 partial", &pubsubpb.RPC{Partial: &pubsubpb.PartialMessagesExtension{TopicID: pb.String("interop"), GroupID: group, PartialMessage: []byte{3, 4}, PartsMetadata: []byte{5}}})
	put("gossipsub/1.3 metadata", &pubsubpb.RPC{Partial: &pubsubpb.PartialMessagesExtension{TopicID: pb.String("interop"), GroupID: group, PartsMetadata: []byte{5}}})

	key, value := []byte("/interop/key"), []byte("value")
	peers := []*dhtpb.Message_Peer{{Id: []byte(id), Addrs: raw, Connection: dhtpb.Message_CONNECTED}}
	rec := &recordpb.Record{Key: key, Value: value, TimeReceived: "2026-01-02T03:04:05Z"}
	put("kad/find node request", &dhtpb.Message{Type: dhtpb.Message_FIND_NODE, Key: []byte(id)})
	put("kad/find node response", &dhtpb.Message{Type: dhtpb.Message_FIND_NODE, CloserPeers: peers})
	put("kad/put value", &dhtpb.Message{Type: dhtpb.Message_PUT_VALUE, Key: key, Record: rec})
	put("kad/get value request", &dhtpb.Message{Type: dhtpb.Message_GET_VALUE, Key: key})
	put("kad/get value response", &dhtpb.Message{Type: dhtpb.Message_GET_VALUE, Key: key, Record: rec, CloserPeers: peers})
	put("kad/add provider", &dhtpb.Message{Type: dhtpb.Message_ADD_PROVIDER, Key: key, ProviderPeers: peers})
	put("kad/get providers response", &dhtpb.Message{Type: dhtpb.Message_GET_PROVIDERS, Key: key, ProviderPeers: peers, CloserPeers: peers})
	put("kad/ping", &dhtpb.Message{Type: dhtpb.Message_PING})

	expire := time.Unix(1800000000, 0)
	voucher := must(must(record.Seal(&proto.ReservationVoucher{Relay: id, Peer: id, Expiration: expire}, k)).Marshal())
	out["relay/voucher envelope"] = fields{"bytes": h(voucher)}
	limit := &circuitpb.Limit{Duration: pb.Uint32(120), Data: pb.Uint64(131072)}
	who := &circuitpb.Peer{Id: []byte(id), Addrs: raw[:1]}
	put("relay/hop reserve", &circuitpb.HopMessage{Type: circuitpb.HopMessage_RESERVE.Enum()})
	put("relay/hop connect", &circuitpb.HopMessage{Type: circuitpb.HopMessage_CONNECT.Enum(), Peer: who})
	put("relay/hop reservation ok", &circuitpb.HopMessage{Type: circuitpb.HopMessage_STATUS.Enum(), Status: circuitpb.Status_OK.Enum(), Limit: limit,
		Reservation: &circuitpb.Reservation{Expire: pb.Uint64(1800000000), Addrs: raw[:1], Voucher: voucher}})
	put("relay/hop refused", &circuitpb.HopMessage{Type: circuitpb.HopMessage_STATUS.Enum(), Status: circuitpb.Status_RESERVATION_REFUSED.Enum()})
	put("relay/stop connect", &circuitpb.StopMessage{Type: circuitpb.StopMessage_CONNECT.Enum(), Peer: who, Limit: limit})
	put("relay/stop ok", &circuitpb.StopMessage{Type: circuitpb.StopMessage_STATUS.Enum(), Status: circuitpb.Status_OK.Enum()})
}

// go's message ids are Go strings that may hold any bytes.
func bytesIDs(ids [][]byte) []string {
	r := []string{}
	for _, b := range ids {
		r = append(r, string(b))
	}
	return r
}
