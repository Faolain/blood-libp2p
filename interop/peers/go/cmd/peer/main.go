// Reference peer on go-libp2p. The command line and events are described in interop/README.md.
package main

import (
	"context"
	"crypto/ed25519"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"os"
	"os/signal"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/ipfs/go-cid"
	"github.com/libp2p/go-libp2p"
	dht "github.com/libp2p/go-libp2p-kad-dht"
	pubsub "github.com/libp2p/go-libp2p-pubsub"
	namesys "github.com/libp2p/go-libp2p-pubsub-router"
	pubsubpb "github.com/libp2p/go-libp2p-pubsub/pb"
	"github.com/libp2p/go-libp2p/core/crypto"
	"github.com/libp2p/go-libp2p/core/event"
	"github.com/libp2p/go-libp2p/core/host"
	"github.com/libp2p/go-libp2p/core/network"
	"github.com/libp2p/go-libp2p/core/peer"
	mplex "github.com/libp2p/go-libp2p-mplex"
	"github.com/libp2p/go-libp2p/p2p/muxer/yamux"
	"github.com/libp2p/go-libp2p/p2p/protocol/circuitv2/client"
	"github.com/libp2p/go-libp2p/p2p/protocol/circuitv2/relay"
	"github.com/libp2p/go-libp2p/p2p/protocol/ping"
	"github.com/libp2p/go-libp2p/p2p/security/noise"
	libp2ptls "github.com/libp2p/go-libp2p/p2p/security/tls"
	quic "github.com/libp2p/go-libp2p/p2p/transport/quic"
	"github.com/libp2p/go-libp2p/p2p/transport/tcp"
	"github.com/libp2p/go-libp2p/p2p/transport/websocket"
	ma "github.com/multiformats/go-multiaddr"
	mh "github.com/multiformats/go-multihash"
)

var out sync.Mutex

func emit(name string, kv ...any) {
	m := map[string]any{"event": name, "impl": "go"}
	for i := 0; i+1 < len(kv); i += 2 {
		m[kv[i].(string)] = kv[i+1]
	}
	b, _ := json.Marshal(m)
	out.Lock()
	defer out.Unlock()
	os.Stdout.Write(append(b, '\n'))
}

func fail(stage string, err error) {
	emit("error", "stage", stage, "message", err.Error())
	os.Exit(1)
}

type anyValue struct{}

func (anyValue) Validate(string, []byte) error        { return nil }
func (anyValue) Select(string, [][]byte) (int, error) { return 0, nil }

func strs[T fmt.Stringer](in []T) []string {
	r := make([]string, 0, len(in))
	for _, x := range in {
		r = append(r, x.String())
	}
	return r
}

func main() {
	mode := flag.String("mode", "listen", "listen or dial")
	do := flag.String("do", "ping", "behaviour")
	transport := flag.String("transport", "tcp", "tcp, ws or quic")
	security := flag.String("security", "noise", "noise, tls or plaintext")
	muxer := flag.String("muxer", "yamux", "yamux or mplex, or both with a comma")
	seed := flag.String("seed", strings.Repeat("00", 32), "Ed25519 seed, 64 hex digits")
	identity := flag.String("identity", "", "PrivateKey protobuf in hex, instead of --seed")
	listen := flag.String("listen", "", "listen multiaddr")
	target := flag.String("peer", "", "address to dial, ending in /p2p/ID")
	relayAddr := flag.String("relay", "", "relay to reserve a slot on")
	topic := flag.String("topic", "interop", "gossipsub topic")
	message := flag.String("message", "hello", "gossipsub message")
	key := flag.String("key", "/interop/key", "kad key")
	value := flag.String("value", "value", "kad value")
	psk := flag.String("psk", "", "pre-shared key of a private network, 64 hex digits")
	count := flag.Int("count", 3, "number of pings")
	msgid := flag.String("msgid", "shared", "gossipsub message ids: shared or default")
	flag.StringVar(&gs.versions, "gossip-versions", "", "gossipsub versions to speak, such as 1.3,1.1")
	flag.StringVar(&gs.parts, "parts", "", "partial messages: supports or requests")
	flag.IntVar(&gs.have, "have", 0, "the parts to start with, a bit each")
	flag.IntVar(&gs.test, "test-extension", 0, "1 for the test extension")
	flag.IntVar(&gs.settle, "settle", 1500, "ms from the first subscriber to our message")
	bench := flag.String("bench", "upload", "what --do perf measures")
	size := flag.Int("bytes", 1<<20, "perf bytes per operation")
	streams := flag.Int("streams", 1, "perf streams at a time")
	timeout := flag.Int("timeout", 30, "seconds")
	flag.Parse()

	ctx, cancel := context.WithTimeout(context.Background(), time.Duration(*timeout)*time.Second)
	defer cancel()

	raw, err := hex.DecodeString(*seed)
	if err != nil || len(raw) != ed25519.SeedSize {
		fail("args", errors.New("--seed must be 64 hex digits"))
	}
	priv, err := crypto.UnmarshalEd25519PrivateKey(ed25519.NewKeyFromSeed(raw))
	if err != nil {
		fail("args", err)
	}
	if *identity != "" {
		raw, err := hex.DecodeString(*identity)
		if err != nil {
			fail("args", err)
		}
		if priv, err = crypto.UnmarshalPrivateKey(raw); err != nil {
			fail("args", err)
		}
	}

	opts := []libp2p.Option{libp2p.Identity(priv), libp2p.UserAgent("interop-go"), libp2p.EnableRelay(),
		libp2p.ForceReachabilityPublic()}
	for _, name := range strings.Split(*muxer, ",") {
		if name == "mplex" {
			opts = append(opts, libp2p.Muxer(mplex.ID, mplex.DefaultTransport))
			continue
		}
		// Anything else but yamux is yamux under a second name, to see which name two sides settle on.
		opts = append(opts, libp2p.Muxer("/"+name+"/1.0.0", yamux.DefaultTransport))
	}
	if *psk != "" {
		k, err := hex.DecodeString(*psk)
		if err != nil {
			fail("args", err)
		}
		opts = append(opts, libp2p.PrivateNetwork(k))
	}
	def := map[string]string{"tcp": "/ip4/127.0.0.1/tcp/0", "ws": "/ip4/127.0.0.1/tcp/0/ws", "quic": "/ip4/127.0.0.1/udp/0/quic-v1"}[*transport]
	switch *transport {
	case "tcp":
		opts = append(opts, libp2p.Transport(tcp.NewTCPTransport))
	case "ws":
		opts = append(opts, libp2p.Transport(websocket.New))
	case "quic":
		opts = append(opts, libp2p.Transport(quic.NewTransport))
	default:
		fail("args", errors.New("unknown transport "+*transport))
	}
	switch *security {
	case "noise":
		opts = append(opts, libp2p.Security(noise.ID, noise.New))
	case "tls":
		opts = append(opts, libp2p.Security(libp2ptls.ID, libp2ptls.New))
	case "plaintext":
		opts = append(opts, libp2p.NoSecurity)
	default:
		fail("args", errors.New("unknown security "+*security))
	}
	if *listen == "" {
		*listen = def
	}
	if *mode == "dial" && !strings.HasPrefix(*do, "kad-") {
		opts = append(opts, libp2p.NoListenAddrs, libp2p.EnableRelay())
	} else {
		opts = append(opts, libp2p.ListenAddrStrings(*listen))
	}
	h, err := libp2p.New(opts...)
	if err != nil {
		fail("start", err)
	}
	defer h.Close()

	h.Network().Notify(&network.NotifyBundle{ConnectedF: func(_ network.Network, c network.Conn) {
		dir := "inbound"
		if c.Stat().Direction == network.DirOutbound {
			dir = "outbound"
		}
		s := c.ConnState()
		emit("connected", "peer", c.RemotePeer().String(), "direction", dir, "addr", c.RemoteMultiaddr().String(),
			"relayed", c.Stat().Limited, "security", string(s.Security), "muxer", string(s.StreamMultiplexer), "early_muxer", s.UsedEarlyMuxerNegotiation)
	}})
	sub, err := h.EventBus().Subscribe(new(event.EvtPeerIdentificationCompleted))
	if err != nil {
		fail("start", err)
	}
	identified := make(chan peer.ID, 16)
	go func() {
		for e := range sub.Out() {
			ev := e.(event.EvtPeerIdentificationCompleted)
			protos := []string{}
			for _, p := range ev.Protocols {
				protos = append(protos, string(p))
			}
			observed := ""
			if ev.ObservedAddr != nil {
				observed = ev.ObservedAddr.String()
			}
			emit("identify", "peer", ev.Peer.String(), "protocol_version", ev.ProtocolVersion, "agent_version", ev.AgentVersion,
				"protocols", protos, "listen_addrs", strs(ev.ListenAddrs), "observed_addr", observed, "signed_record", ev.SignedPeerRecord != nil)
			select {
			case identified <- ev.Peer:
			default:
			}
		}
	}()

	if strings.HasPrefix(*do, "rendezvous") {
		fail("unsupported", errors.New("go-libp2p has no maintained rendezvous"))
	}
	var store *namesys.PubsubValueStore
	if strings.HasPrefix(*do, "fetch") {
		if store, err = startFetch(ctx, h); err != nil {
			fail("fetch", err)
		}
	}
	if *do == "fetch" {
		if err := store.PutValue(ctx, *key, []byte(*value)); err != nil {
			fail("fetch", err)
		}
	}
	var kad *dht.IpfsDHT
	if strings.HasPrefix(*do, "kad") {
		m := dht.ModeServer
		if *mode == "dial" {
			m = dht.ModeClient
		}
		kad, err = dht.New(h, dht.Mode(m), dht.ProtocolPrefix("/interop"), dht.NamespacedValidator("interop", anyValue{}),
			dht.DisableAutoRefresh(), dht.AddressFilter(nil))
		if err != nil {
			fail("kad", err)
		}
	}
	if *do == "relay" {
		// By default the relay reports only public addresses, which would leave none on loopback.
		if _, err := relay.New(h, relay.WithReservationAddressFilter(func(ma.Multiaddr) bool { return true })); err != nil {
			fail("relay", err)
		}
	}
	if *do == "perf" && *mode == "listen" {
		servePerf(h)
		if err := serveGossip(ctx, h, *topic); err != nil {
			fail("perf", err)
		}
	}
	gossipDone := make(chan struct{})
	if *do == "gossipsub" {
		if err := runGossip(ctx, h, *topic, *message, *msgid, gossipDone); err != nil {
			fail("gossipsub", err)
		}
	}
	for _, a := range h.Network().ListenAddresses() {
		if !strings.Contains(a.String(), "p2p-circuit") {
			emit("listening", "peer", h.ID().String(), "addr", a.String()+"/p2p/"+h.ID().String())
		}
	}

	if *mode == "listen" {
		if *do == "gossipsub" && *target != "" {
			for _, one := range strings.Split(*target, ",") {
				info, err := peer.AddrInfoFromString(one)
				if err != nil {
					fail("args", err)
				}
				if err := h.Connect(ctx, *info); err != nil {
					fail("dial", err)
				}
			}
		}
		if *relayAddr != "" {
			info, err := peer.AddrInfoFromString(*relayAddr)
			if err != nil {
				fail("args", err)
			}
			if err := h.Connect(ctx, *info); err != nil {
				fail("dial", err)
			}
			if _, err := client.Reserve(ctx, h, *info); err != nil {
				fail("reserve", err)
			}
			emit("reservation", "relay", info.ID.String(), "addr", *relayAddr+"/p2p-circuit/p2p/"+h.ID().String())
		}
		sig := make(chan os.Signal, 1)
		signal.Notify(sig, syscall.SIGTERM, syscall.SIGINT)
		select {
		case <-ctx.Done():
		case <-sig:
		}
		return
	}

	info, err := peer.AddrInfoFromString(*target)
	if err != nil {
		fail("args", err)
	}
	var room *gossipRoom
	if *do == "perf" && *bench == "gossip" {
		if room, err = joinRoom(ctx, h, *topic); err != nil {
			fail("perf", err)
		}
	}
	if err := h.Connect(ctx, *info); err != nil {
		fail("dial", err)
	}
	ctx = network.WithAllowLimitedConn(ctx, "interop")
	hash, _ := mh.Sum([]byte(*key), mh.SHA2_256, -1)
	c := cid.NewCidV1(cid.Raw, hash)
	if kad != nil {
		for kad.RoutingTable().Size() == 0 {
			select {
			case <-ctx.Done():
				fail("kad", errors.New("server never entered the routing table"))
			case <-time.After(50 * time.Millisecond):
			}
		}
	}
	switch *do {
	case "perf":
		if err := runPerf(ctx, h, *info, *bench, room, *count, *streams, *size); err != nil {
			fail("perf", err)
		}
	case "ping":
		n := 0
		for r := range ping.Ping(ctx, h, info.ID) {
			if r.Error != nil {
				fail("ping", r.Error)
			}
			emit("ping", "peer", info.ID.String(), "rtt_us", r.RTT.Microseconds())
			if n++; n == *count {
				break
			}
			time.Sleep(20 * time.Millisecond)
		}
	case "identify":
		select {
		case <-identified:
		case <-ctx.Done():
			fail("identify", ctx.Err())
		}
		time.Sleep(500 * time.Millisecond) // let the other side finish its own identify
	case "gossipsub":
		select {
		case <-gossipDone:
		case <-ctx.Done():
			fail("gossipsub", errors.New("no message arrived"))
		}
		time.Sleep(2 * time.Second)
	case "fetch-get":
		// It can't ask for a key as such: it asks whoever joins the key's topic, and tells of the value.
		found, err := store.SearchValue(ctx, *key)
		if err != nil {
			fail("fetch-get", err)
		}
		v, ok := <-found
		if !ok {
			fail("fetch-get", errors.New("no value"))
		}
		emit("fetch", "key", *key, "value", string(v))
	case "kad-put":
		if err := kad.PutValue(ctx, *key, []byte(*value)); err != nil {
			fail("kad-put", err)
		}
		emit("kad", "op", "put", "key", *key, "value", *value)
	case "kad-get":
		v, err := kad.GetValue(ctx, *key)
		if err != nil {
			fail("kad-get", err)
		}
		emit("kad", "op", "get", "key", *key, "value", string(v))
	case "kad-provide":
		if err := kad.Provide(ctx, c, true); err != nil {
			fail("kad-provide", err)
		}
		emit("kad", "op", "provide", "key", *key, "multihash", hex.EncodeToString(hash))
		time.Sleep(500 * time.Millisecond)
	case "kad-find":
		ids := []string{}
		for p := range kad.FindProvidersAsync(ctx, c, 1) {
			ids = append(ids, p.ID.String())
		}
		if len(ids) == 0 {
			fail("kad-find", errors.New("no providers"))
		}
		emit("kad", "op", "find", "key", *key, "multihash", hex.EncodeToString(hash), "providers", ids)
	default:
		fail("args", errors.New("unknown --do "+*do))
	}
	emit("done")
}

// sharedID is raw from bytes and then the raw seqno. It is go's default, spelled out.
func sharedID(m *pubsubpb.Message) string { return string(m.GetFrom()) + string(m.GetSeqno()) }

func runGossip(ctx context.Context, h host.Host, topic, message, msgid string, done chan struct{}) error {
	opts, topicOpts, parts, err := gs.options(topic)
	if err != nil {
		return err
	}
	if msgid == "shared" {
		opts = append(opts, pubsub.WithMessageIdFn(sharedID))
	}
	ps, err := pubsub.NewGossipSub(ctx, h, opts...)
	if err != nil {
		return err
	}
	t, err := ps.Join(topic, topicOpts...)
	if err != nil {
		return err
	}
	events, err := t.EventHandler()
	if err != nil {
		return err
	}
	s, err := t.Subscribe()
	if err != nil {
		return err
	}
	if parts != nil {
		go parts.run(ctx, ps, time.Duration(gs.settle)*time.Millisecond)
	}
	go func() {
		published := false
		for {
			e, err := events.NextPeerEvent(ctx)
			if err != nil {
				return
			}
			if e.Type != pubsub.PeerJoin {
				continue
			}
			emit("subscribed", "peer", e.Peer.String(), "topic", topic)
			if published {
				continue
			}
			published = true
			time.Sleep(time.Duration(gs.settle) * time.Millisecond) // one heartbeat at least, so that the mesh forms
			if err := t.Publish(ctx, []byte(message)); err != nil {
				emit("error", "stage", "publish", "message", err.Error())
			} else {
				emit("published", "topic", topic, "data", message)
			}
		}
	}()
	go func() {
		once := sync.Once{}
		for {
			m, err := s.Next(ctx)
			if err != nil {
				return
			}
			if m.GetFrom() == h.ID() {
				continue
			}
			emit("message", "from", m.GetFrom().String(), "topic", topic, "data", string(m.Data), "seqno", hex.EncodeToString(m.GetSeqno()))
			once.Do(func() { close(done) })
		}
	}()
	return nil
}
