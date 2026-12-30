// autotls-go: go-libp2p with the client of p2p-forge, against the broker and the authority that it is told of, and never another.
//
//	-forge CA,BROKER,DOMAIN   get a certificate; without it, only serve AutoNAT and stay with whom it dials
//	-ca FILE                  who vouches for the CA and the broker, or without -forge for whom it dials
//	-store DIR                where the certificate is kept
package main

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"strings"
	"time"

	"github.com/caddyserver/certmagic"
	"github.com/ipshipyard/p2p-forge/client"
	"github.com/libp2p/go-libp2p"
	"github.com/libp2p/go-libp2p/core/crypto"
	"github.com/libp2p/go-libp2p/core/event"
	"github.com/libp2p/go-libp2p/core/network"
	"github.com/libp2p/go-libp2p/core/peer"
	"github.com/libp2p/go-libp2p/p2p/transport/tcp"
	ws "github.com/libp2p/go-libp2p/p2p/transport/websocket"
	"go.uber.org/zap"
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
	listen := flag.String("listen", "", "addresses, with commas")
	peers := flag.String("peer", "", "whom to dial, with commas")
	forge := flag.String("forge", "", "CA,BROKER,DOMAIN")
	ca := flag.String("ca", "", "PEM file")
	store := flag.String("store", "", "directory")
	kind := flag.String("kind", "ed25519", "ed25519, rsa, ecdsa or secp256k1")
	secs := flag.Int("secs", 60, "")
	flag.Parse()

	key, _, err := crypto.GenerateKeyPair(map[string]int{"ed25519": crypto.Ed25519, "rsa": crypto.RSA, "ecdsa": crypto.ECDSA, "secp256k1": crypto.Secp256k1}[*kind], 2048)
	must(err)
	opts := []libp2p.Option{libp2p.Identity(key), libp2p.ListenAddrStrings(strings.Split(*listen, ",")...), libp2p.Transport(tcp.NewTCPTransport), libp2p.EnableNATService(), libp2p.EnableAutoNATv2()}
	var mgr *client.P2PForgeCertMgr
	if *forge != "" {
		parts := strings.Split(*forge, ",")
		pem, err := os.ReadFile(*ca)
		must(err)
		roots := x509.NewCertPool()
		roots.AppendCertsFromPEM(pem)
		log := zap.NewNop()
		if os.Getenv("LOG") != "" {
			log, _ = zap.NewDevelopment()
		}
		mgr, err = client.NewP2PForgeCertMgr(
			client.WithCAEndpoint(parts[0]), client.WithForgeRegistrationEndpoint(parts[1]), client.WithForgeDomain(parts[2]),
			client.WithTrustedRoots(roots), client.WithCertificateStorage(&certmagic.FileStorage{Path: *store}), client.WithLogger(log.Sugar()),
			client.WithRenewCheckInterval(5*time.Second), client.WithRegistrationDelay(0),
			client.WithOnCertLoaded(func() { out("certificate", map[string]any{}) }),
			client.WithOnCertRenewed(func() { out("certificate_renewed", map[string]any{}) }))
		must(err)
		must(mgr.Start())
		defer mgr.Stop()
		opts = append(opts, libp2p.Transport(ws.New, ws.WithTLSConfig(mgr.TLSConfig())), libp2p.AddrsFactory(mgr.AddressFactory()))
	} else {
		wo := []any{}
		if *ca != "" {
			pem, err := os.ReadFile(*ca)
			must(err)
			roots := x509.NewCertPool()
			roots.AppendCertsFromPEM(pem)
			wo = append(wo, ws.WithTLSClientConfig(&tls.Config{RootCAs: roots}))
		}
		opts = append(opts, libp2p.Transport(ws.New, wo...))
	}
	h, err := libp2p.New(opts...)
	must(err)
	if mgr != nil {
		mgr.ProvideHost(h)
	}
	h.Network().Notify(&network.NotifyBundle{
		ConnectedF:    func(_ network.Network, c network.Conn) { out("connected", map[string]any{"peer": c.RemotePeer().String(), "addr": c.RemoteMultiaddr().String()}) },
		DisconnectedF: func(_ network.Network, c network.Conn) { out("disconnected", map[string]any{"peer": c.RemotePeer().String(), "addr": c.RemoteMultiaddr().String()}) },
	})
	say := func(name string) {
		all := []string{}
		for _, a := range h.Addrs() {
			all = append(all, a.String()+"/p2p/"+h.ID().String())
		}
		out(name, map[string]any{"peer": h.ID().String(), "addrs": all})
	}
	say("listening")
	sub, err := h.EventBus().Subscribe(new(event.EvtLocalAddressesUpdated))
	must(err)
	for _, p := range strings.Split(*peers, ",") {
		if p == "" {
			continue
		}
		ai, err := peer.AddrInfoFromString(p)
		must(err)
		if err := h.Connect(context.Background(), *ai); err != nil {
			out("dial_failed", map[string]any{"message": err.Error()})
		}
	}
	end := time.After(time.Duration(*secs) * time.Second)
	for {
		select {
		case <-sub.Out():
			say("addresses")
		case <-end:
			return
		}
	}
}
