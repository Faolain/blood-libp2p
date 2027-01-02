// What a node tells Prometheus of its peers, when go-libp2p does the same to go and to Blood. `interop/usage` runs it.
//
//	usage listen ADDR            a go-libp2p host with its metrics at the URL that it prints, next to its address
//	usage drive ADDR URL FILE    does things to the node at ADDR, and after each puts the page at URL into FILE.STEP
package main

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"time"

	"github.com/libp2p/go-libp2p"
	"github.com/libp2p/go-libp2p/core/crypto"
	"github.com/libp2p/go-libp2p/core/host"
	"github.com/libp2p/go-libp2p/core/network"
	"github.com/libp2p/go-libp2p/core/peer"
	"github.com/libp2p/go-libp2p/p2p/protocol/ping"
	"github.com/prometheus/client_golang/prometheus/promhttp"
)

func must[T any](x T, err error) T {
	if err != nil {
		log.Fatal(err)
	}
	return x
}

func listen(addr string) {
	h := must(libp2p.New(libp2p.ListenAddrStrings(addr), libp2p.ForceReachabilityPublic()))
	l := must(net.Listen("tcp", "127.0.0.1:0"))
	fmt.Printf("%s/p2p/%s http://%s/metrics\n", h.Addrs()[0], h.ID(), l.Addr())
	log.Fatal(http.Serve(l, promhttp.Handler()))
}

// Both hosts that drive have this key, so the node sees one peer with two connections.
func twin() host.Host {
	key := must(crypto.UnmarshalEd25519PrivateKey(ed25519.NewKeyFromSeed(bytes.Repeat([]byte{7}, 32))))
	return must(libp2p.New(libp2p.Identity(key), libp2p.NoListenAddrs, libp2p.DisableMetrics()))
}

func drive(addr, url, file string) {
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	to := must(peer.AddrInfoFromString(addr))
	step := func(name string) {
		time.Sleep(1500 * time.Millisecond)
		r := must(http.Get(url))
		page := must(io.ReadAll(r.Body))
		r.Body.Close()
		if err := os.WriteFile(file+"."+name, page, 0o644); err != nil {
			log.Fatal(err)
		}
	}
	open := func(h host.Host, n int) (all []network.Stream) {
		for range n {
			s := must(h.NewStream(ctx, to.ID, ping.ID))
			must(s.Write(make([]byte, ping.PingSize)))
			must(io.ReadFull(s, make([]byte, ping.PingSize)))
			all = append(all, s)
		}
		return
	}
	a, b := twin(), twin()
	step("0-nobody")
	if err := a.Connect(ctx, *to); err != nil {
		log.Fatal(err)
	}
	step("1-connected")
	if err := b.Connect(ctx, *to); err != nil {
		log.Fatal(err)
	}
	step("2-twice")
	one := open(a, 2)
	step("3-two-streams")
	// It never says which protocol it wants: go takes only two pings of a peer.
	s := must(b.Network().NewStream(ctx, to.ID))
	must(s.Write([]byte("\x13/multistream/1.0.0\n")))
	step("4-three-streams")
	one[0].Reset()
	step("5-one-reset")
	b.Close()
	step("6-one-connection-gone")
	a.Close()
	step("7-all-gone")
}

func main() {
	switch {
	case len(os.Args) == 3 && os.Args[1] == "listen":
		listen(os.Args[2])
	case len(os.Args) == 5 && os.Args[1] == "drive":
		drive(os.Args[2], os.Args[3], os.Args[4])
	default:
		log.Fatal("usage listen ADDR | usage drive ADDR URL FILE")
	}
}
