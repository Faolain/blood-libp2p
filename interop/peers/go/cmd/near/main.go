// near: dials one address, checking its certificate against one authority, and pings. For interop/autotls.
//
//	near -dial ADDR -ca FILE.pem     ADDR may also be one of plain TCP
package main

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"time"

	"github.com/libp2p/go-libp2p"
	"github.com/libp2p/go-libp2p/core/peer"
	"github.com/libp2p/go-libp2p/p2p/protocol/ping"
	"github.com/libp2p/go-libp2p/p2p/transport/tcp"
	"github.com/libp2p/go-libp2p/p2p/transport/websocket"
)

func out(event string, kv map[string]any) {
	kv["event"], kv["impl"] = event, "go"
	b, _ := json.Marshal(kv)
	fmt.Println(string(b))
}

func must(err error) {
	if err != nil {
		out("error", map[string]any{"message": err.Error()})
		os.Exit(1)
	}
}

func main() {
	addr := flag.String("dial", "", "address, ending in /p2p/ID")
	ca := flag.String("ca", "", "PEM file with the only authority to trust")
	flag.Parse()
	pem, err := os.ReadFile(*ca)
	must(err)
	roots := x509.NewCertPool()
	if !roots.AppendCertsFromPEM(pem) {
		must(fmt.Errorf("no certificate in %s", *ca))
	}
	to, err := peer.AddrInfoFromString(*addr)
	must(err)
	h, err := libp2p.New(libp2p.NoListenAddrs, libp2p.Transport(tcp.NewTCPTransport), libp2p.Transport(websocket.New, websocket.WithTLSClientConfig(&tls.Config{RootCAs: roots})))
	must(err)
	ctx, cancel := context.WithTimeout(context.Background(), 12*time.Second)
	defer cancel()
	must(h.Connect(ctx, *to))
	r := <-ping.Ping(ctx, h, to.ID)
	must(r.Error)
	out("ping", map[string]any{"peer": to.ID.String(), "rtt_us": r.RTT.Microseconds()})
}
