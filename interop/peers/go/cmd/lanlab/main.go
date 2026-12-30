// The go side of interop/lan: one node with go-libp2p's dual DHT. Arguments, commands and answers are those of pkg/lanlab.
// Only for closed networks: it takes any record.
package main

import (
	"bufio"
	"context"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"os"
	"strings"
	"time"

	"github.com/ipfs/go-cid"
	"github.com/libp2p/go-libp2p"
	dht "github.com/libp2p/go-libp2p-kad-dht"
	"github.com/libp2p/go-libp2p-kad-dht/dual"
	record "github.com/libp2p/go-libp2p-record"
	"github.com/libp2p/go-libp2p/core/crypto"
	"github.com/libp2p/go-libp2p/core/peer"
	"github.com/libp2p/go-libp2p/core/protocol"
	mh "github.com/multiformats/go-multihash"
)

type anything struct{}

func (anything) Validate(string, []byte) error { return nil }

// The longer record is the later one.
func (anything) Select(_ string, all [][]byte) (int, error) {
	at := 0
	for i, v := range all {
		if len(v) > len(all[at]) {
			at = i
		}
	}
	return at, nil
}

func must(err error) {
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func say(v map[string]any) {
	b, _ := json.Marshal(v)
	os.Stdout.Write(append(b, '\n'))
}

func contacts(all []peer.AddrInfo) map[string][]string {
	r := map[string][]string{}
	for _, p := range all {
		r[p.ID.String()] = []string{}
		for _, a := range p.Addrs {
			r[p.ID.String()] = append(r[p.ID.String()], a.String())
		}
	}
	return r
}

func names(all []peer.ID) []string {
	r := []string{}
	for _, p := range all {
		r = append(r, p.String())
	}
	return r
}

func main() {
	if len(os.Args) < 5 {
		must(fmt.Errorf("usage: lanlab NAME PREFIX open|house PORT"))
	}
	name, prefix, open, port := os.Args[1], os.Args[2], os.Args[3] == "open", os.Args[4]
	seed := sha256.Sum256([]byte("lan-" + name))
	key, err := crypto.UnmarshalEd25519PrivateKey(ed25519.NewKeyFromSeed(seed[:]))
	must(err)
	h, err := libp2p.New(libp2p.Identity(key), libp2p.ListenAddrStrings("/ip4/0.0.0.0/tcp/"+port), libp2p.DisableRelay(), libp2p.DisableMetrics(), libp2p.UserAgent("lab-go"))
	must(err)
	// The default. Without a word on whether it's reachable, a node is a client of the wide DHT and a server of the other.
	mode := dht.ModeAuto
	if open {
		mode = dht.ModeServer
	}
	both := []dht.Option{dht.ProtocolPrefix(protocol.ID("/" + prefix))}
	if prefix != "ipfs" {
		both = append(both, dht.Validator(record.NamespacedValidator{"v": anything{}}))
	}
	// ProtocolPrefix replaces the prefix with the extension that dual.New has put behind it, so it has to come again.
	d, err := dual.New(h, dual.DHTOption(both...), dual.LanDHTOption(dht.ProtocolExtension(dual.LanExtension)), dual.WanDHTOption(dht.Mode(mode)))
	must(err)
	addrs := []string{}
	for _, a := range h.Addrs() {
		addrs = append(addrs, a.String())
	}
	say(map[string]any{"event": "ready", "id": h.ID().String(), "addrs": addrs})
	lines := bufio.NewScanner(os.Stdin)
	for lines.Scan() {
		p := strings.Fields(lines.Text())
		if len(p) == 0 {
			continue
		}
		answer := map[string]any{"cmd": p[0], "ok": true}
		if err := do(h.Connect, d, p, answer); err != nil {
			answer["ok"], answer["why"] = false, err.Error()
		}
		say(answer)
	}
}

func do(connect func(context.Context, peer.AddrInfo) error, d *dual.DHT, p []string, answer map[string]any) error {
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	c := func() cid.Cid {
		sum, err := mh.Sum([]byte(p[1]), mh.SHA2_256, -1)
		must(err)
		return cid.NewCidV1(cid.Raw, sum)
	}
	switch p[0] {
	case "dial":
		info, err := peer.AddrInfoFromString(p[1])
		must(err)
		return connect(ctx, *info)
	case "boot":
		for _, one := range []*dht.IpfsDHT{d.WAN, d.LAN} {
			select {
			case <-one.RefreshRoutingTable():
			case <-ctx.Done():
				return ctx.Err()
			}
		}
		return nil
	case "tables":
		answer["wide"], answer["lan"] = names(d.WAN.RoutingTable().ListPeers()), names(d.LAN.RoutingTable().ListPeers())
		return nil
	case "provide":
		return d.Provide(ctx, c(), true)
	case "find":
		all := []peer.AddrInfo{}
		for p := range d.FindProvidersAsync(ctx, c(), 0) {
			all = append(all, p)
		}
		answer["peers"] = contacts(all)
		return ctx.Err()
	case "peer":
		id, err := peer.Decode(p[1])
		must(err)
		info, err := d.FindPeer(ctx, id)
		answer["peers"] = contacts([]peer.AddrInfo{info})
		return err
	case "put":
		return d.PutValue(ctx, "/v/"+p[1], []byte(p[2]))
	case "get":
		v, err := d.GetValue(ctx, "/v/"+p[1])
		answer["value"] = string(v)
		return err
	}
	return fmt.Errorf("unknown command %s", p[0])
}
