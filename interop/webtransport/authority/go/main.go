// go-libp2p over WebTransport with a certificate from an authority. Needs the copy that ../gopatch.py makes.
//
//	gopeer listen PORT CHAIN KEY name|silent    whether it names its certificate in the Noise handshake
//	gopeer dial MULTIADDR ROOTS                 100 pings and an echo of 1 MB
package main

import (
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"fmt"
	"io"
	"os"
	"time"

	"github.com/libp2p/go-libp2p"
	"github.com/libp2p/go-libp2p/core/network"
	"github.com/libp2p/go-libp2p/core/peer"
	"github.com/libp2p/go-libp2p/p2p/protocol/ping"
	webtransport "github.com/libp2p/go-libp2p/p2p/transport/webtransport"
)

func check(what string, err error) {
	if err != nil {
		fmt.Println("error", what, err)
		os.Exit(1)
	}
}

func main() {
	opts := []libp2p.Option{libp2p.DisableRelay(), libp2p.DisableMetrics()}
	if os.Args[1] == "listen" {
		cert, err := tls.LoadX509KeyPair(os.Args[3], os.Args[4])
		check("certificate", err)
		conf := &tls.Config{SessionTicketsDisabled: true, GetCertificate: func(h *tls.ClientHelloInfo) (*tls.Certificate, error) {
			fmt.Printf("sni %q\n", h.ServerName)
			return &cert, nil
		}}
		h, err := libp2p.New(append(opts, libp2p.Transport(webtransport.New, webtransport.WithStaticTLS(conf, cert.Certificate[0], os.Args[5] == "name")),
			libp2p.ListenAddrStrings("/ip4/127.0.0.1/udp/"+os.Args[2]+"/quic-v1/webtransport"))...)
		check("start", err)
		h.SetStreamHandler("/interop/echo/1.0.0", func(s network.Stream) { io.Copy(s, s); s.Close() })
		fmt.Printf("listening %s/p2p/%s\n", h.Addrs()[0], h.ID())
		time.Sleep(40 * time.Second)
		return
	}
	pem, err := os.ReadFile(os.Args[3])
	check("roots", err)
	roots := x509.NewCertPool()
	roots.AppendCertsFromPEM(pem)
	h, err := libp2p.New(append(opts, libp2p.NoListenAddrs, libp2p.Transport(webtransport.New, webtransport.WithTLSClientConfig(&tls.Config{RootCAs: roots})))...)
	check("start", err)
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	info, err := peer.AddrInfoFromString(os.Args[2])
	check("address", err)
	check("connect", h.Connect(ctx, *info))
	results := ping.Ping(ctx, h, info.ID)
	for i := 0; i < 100; i++ {
		check("ping", (<-results).Error)
	}
	s, err := h.NewStream(ctx, info.ID, "/interop/echo/1.0.0")
	check("echo", err)
	out := bytes.Repeat([]byte("webtransport"), 1<<20/12)
	go func() { s.Write(out); s.CloseWrite() }()
	back, err := io.ReadAll(s)
	check("echo", err)
	if !bytes.Equal(out, back) {
		check("echo", fmt.Errorf("%d bytes came back of %d", len(back), len(out)))
	}
	fmt.Println("done")
}
