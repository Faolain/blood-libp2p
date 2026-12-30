// WebRTC Direct test peer: ping, and an echo that relies on half-closing.
package main

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"os"
	"time"

	"github.com/libp2p/go-libp2p"
	"github.com/libp2p/go-libp2p/core/crypto"
	"github.com/libp2p/go-libp2p/core/network"
	"github.com/libp2p/go-libp2p/core/peer"
	"github.com/libp2p/go-libp2p/core/protocol"
	"github.com/libp2p/go-libp2p/p2p/protocol/ping"
	webrtc "github.com/libp2p/go-libp2p/p2p/transport/webrtc"
	ma "github.com/multiformats/go-multiaddr"
)

func out(event string, kv ...any) {
	m := map[string]any{"event": event, "impl": "go"}
	for i := 0; i+1 < len(kv); i += 2 {
		m[kv[i].(string)] = kv[i+1]
	}
	b, _ := json.Marshal(m)
	fmt.Println(string(b))
}

func die(stage string, err error) {
	if err != nil {
		out("error", "stage", stage, "message", err.Error())
		os.Exit(1)
	}
}

func echo(wait time.Duration) network.StreamHandler {
	return func(s network.Stream) {
		b, err := io.ReadAll(s)
		if err != nil {
			out("echo-fault", "message", err.Error())
			s.Reset()
			return
		}
		time.Sleep(wait)
		s.Write(b)
		s.Close()
	}
}

func main() {
	mode := flag.String("mode", "listen", "")
	do := flag.String("do", "ping", "")
	seed := flag.String("seed", "0000000000000000000000000000000000000000000000000000000000000000", "")
	listen := flag.String("listen", "/ip4/127.0.0.1/udp/0/webrtc-direct", "")
	to := flag.String("peer", "", "")
	count := flag.Int("count", 3, "")
	size := flag.Int("bytes", 100000, "")
	timeout := flag.Int("timeout", 30, "")
	every := flag.Int("every", 0, "")
	version := flag.Int("version", 1, "")
	bench := flag.String("bench", "upload", "")
	flag.Int("streams", 1, "")
	flag.String("security", "noise", "")
	flag.String("transport", "webrtc-direct", "")
	flag.Parse()
	raw, err := hex.DecodeString(*seed)
	die("args", err)
	key, err := crypto.UnmarshalEd25519PrivateKey(ed25519.NewKeyFromSeed(raw))
	die("args", err)
	opts := []libp2p.Option{libp2p.Identity(key), libp2p.Transport(webrtc.New, webrtc.WithDialerVersion(*version)),
		libp2p.DisableRelay(), libp2p.UserAgent("interop-go")}
	if *mode == "listen" {
		opts = append(opts, libp2p.ListenAddrStrings(*listen))
	} else {
		opts = append(opts, libp2p.NoListenAddrs)
	}
	h, err := libp2p.New(opts...)
	die("start", err)
	ctx, cancel := context.WithTimeout(context.Background(), time.Duration(*timeout)*time.Second)
	defer cancel()
	h.SetStreamHandler("/interop/echo/1.0.0", echo(0))
	h.SetStreamHandler("/interop/slow-echo/1.0.0", echo(2500*time.Millisecond))
	h.SetStreamHandler(perfProtocol, servePerf)
	h.Network().Notify(&network.NotifyBundle{ConnectedF: func(_ network.Network, c network.Conn) {
		d := "inbound"
		if c.Stat().Direction == network.DirOutbound {
			d = "outbound"
		}
		out("connected", "peer", c.RemotePeer().String(), "direction", d, "addr", c.RemoteMultiaddr().String())
	}, DisconnectedF: func(_ network.Network, c network.Conn) { out("closed", "peer", c.RemotePeer().String()) }})
	if *mode == "listen" {
		for _, a := range h.Addrs() {
			out("listening", "peer", h.ID().String(), "addr", a.String()+"/p2p/"+h.ID().String())
		}
		<-ctx.Done()
		return
	}
	a, err := ma.NewMultiaddr(*to)
	die("args", err)
	info, err := peer.AddrInfoFromP2pAddr(a)
	die("args", err)
	die("dial", h.Connect(ctx, *info))
	switch *do {
	case "perf":
		die("perf", runPerf(ctx, h, *info, *bench, *count, *size))
	case "ping":
		res := ping.Ping(ctx, h, info.ID)
		for i := 0; i < *count; i++ {
			if i > 0 {
				time.Sleep(time.Duration(*every) * time.Millisecond)
				for len(res) > 0 {
					<-res
				}
			}
			r := <-res
			die("ping", r.Error)
			out("ping", "peer", info.ID.String(), "rtt_us", r.RTT.Microseconds())
		}
	default:
		for i := 0; i < *count; i++ {
			s, err := h.NewStream(ctx, info.ID, peerProto(*do))
			die("open", err)
			data := make([]byte, *size)
			rand.Read(data)
			_, err = s.Write(data)
			die("write", err)
			die("close-write", s.CloseWrite())
			got, err := io.ReadAll(s)
			die("read", err)
			if !bytes.Equal(got, data) {
				die("compare", fmt.Errorf("got %d of %d bytes", len(got), len(data)))
			}
			s.Close()
			out("echo", "bytes", len(got))
		}
	}
	out("done")
	h.Close()
}

func peerProto(do string) protocol.ID { return protocol.ID("/interop/" + do + "/1.0.0") }
