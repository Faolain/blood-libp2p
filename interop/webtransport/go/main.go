// The go-libp2p side of the WebTransport trials: the same three protocols as main.blood.
//
//	gopeer listen IP PORT SECONDS
//	gopeer dial MULTIADDR PINGS ECHO_BYTES   with 0 bytes only pings, and tells the addresses that identify gave
//
// Environment: TIME, the dialer's seconds; EVERY, milliseconds between its pings.
package main

import (
	"context"
	"fmt"
	"io"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/libp2p/go-libp2p"
	"github.com/libp2p/go-libp2p/core/network"
	"github.com/libp2p/go-libp2p/core/peer"
	"github.com/libp2p/go-libp2p/p2p/protocol/ping"
	quic "github.com/libp2p/go-libp2p/p2p/transport/quic"
	webtransport "github.com/libp2p/go-libp2p/p2p/transport/webtransport"
)

func check(what string, err error) {
	if err != nil {
		fmt.Println("error", what, err)
		os.Exit(1)
	}
}

func env(name string, usual int) int {
	if n, err := strconv.Atoi(os.Getenv(name)); err == nil {
		return n
	}
	return usual
}

func pattern(at int) byte { return byte(at*7 + at/251) }

func main() {
	opts := []libp2p.Option{
		libp2p.Transport(quic.NewTransport), libp2p.Transport(webtransport.New),
		libp2p.DisableRelay(), libp2p.DisableMetrics(),
	}
	if os.Args[1] == "listen" {
		family := "/ip4/"
		if strings.Contains(os.Args[2], ":") {
			family = "/ip6/"
		}
		at := family + os.Args[2] + "/udp/" + os.Args[3] + "/quic-v1"
		opts = append(opts, libp2p.ListenAddrStrings(at, at+"/webtransport"))
	} else {
		opts = append(opts, libp2p.NoListenAddrs)
	}
	h, err := libp2p.New(opts...)
	check("start", err)
	defer h.Close()
	h.Network().Notify(&network.NotifyBundle{
		ConnectedF: func(_ network.Network, c network.Conn) {
			fmt.Println("connected", c.RemotePeer(), c.Stat().Direction, c.RemoteMultiaddr(), c.ConnState().Transport)
		},
		DisconnectedF: func(_ network.Network, c network.Conn) { fmt.Println("closed", c.RemotePeer()) },
	})
	h.SetStreamHandler("/wt/echo/1.0.0", func(s network.Stream) {
		n, err := io.Copy(s, s)
		fmt.Println("echoed", n, err)
		s.Close()
	})
	h.SetStreamHandler("/wt/hold/1.0.0", func(s network.Stream) {
		time.Sleep(300 * time.Millisecond)
		s.Reset()
	})
	h.SetStreamHandler("/wt/reset/1.0.0", func(s network.Stream) {
		io.ReadFull(s, make([]byte, 1))
		s.ResetWithError(77)
	})
	if os.Args[1] == "listen" {
		for _, a := range h.Addrs() {
			fmt.Printf("listening %s/p2p/%s\n", a, h.ID())
		}
		secs, _ := strconv.Atoi(os.Args[4])
		time.Sleep(time.Duration(secs) * time.Second)
		return
	}

	ctx, cancel := context.WithTimeout(context.Background(), time.Duration(env("TIME", 60))*time.Second)
	defer cancel()
	info, err := peer.AddrInfoFromString(os.Args[2])
	check("address", err)
	check("connect", h.Connect(ctx, *info))
	pings, _ := strconv.Atoi(os.Args[3])
	size, _ := strconv.Atoi(os.Args[4])
	pingCtx, stopPings := context.WithCancel(ctx)
	results := ping.Ping(pingCtx, h, info.ID)
	for i := 0; i < pings; i++ {
		check("ping", (<-results).Error)
		time.Sleep(time.Duration(env("EVERY", 0)) * time.Millisecond)
	}
	stopPings()
	began := time.Now()
	fmt.Println("ping count", pings)
	if size == 0 {
		fmt.Println("addrs", h.Peerstore().Addrs(info.ID))
		fmt.Println("done")
		return
	}

	s, err := h.NewStream(ctx, info.ID, "/wt/echo/1.0.0")
	check("echo", err)
	go func() {
		out := make([]byte, size)
		for i := range out {
			out[i] = pattern(i)
		}
		s.Write(out)
		s.CloseWrite()
	}()
	back, err := io.ReadAll(s)
	check("echo", err)
	for i, b := range back {
		if b != pattern(i) {
			check("echo", fmt.Errorf("a wrong byte at %d", i))
		}
	}
	fmt.Println("echo sent", size, "got", len(back), "ms", time.Since(began).Milliseconds())
	if len(back) != size {
		os.Exit(1)
	}

	s, err = h.NewStream(ctx, info.ID, "/wt/reset/1.0.0")
	check("reset", err)
	s.Write([]byte{1})
	_, err = s.Read(make([]byte, 1))
	fmt.Println("reset", err)
	s, err = h.NewStream(ctx, info.ID, "/wt/echo/1.0.0")
	check("reset", err)
	s.Write([]byte{1})
	s.Read(make([]byte, 1))
	s.ResetWithError(78)
	time.Sleep(300 * time.Millisecond)
	fmt.Println("done")
}
