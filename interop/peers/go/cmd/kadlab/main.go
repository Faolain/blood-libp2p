// The go side of interop/dht: a network of DHT servers in one process, one node that answers jobs next to
// pkg/kadlab, and a crowd of clients that loads one server. Only for closed networks: it takes any record.
//
//	kadlab farm NODES            NODES has lines `NUMBER IP KIND`; commands on stdin, answers on stdout
//	kadlab node FLAGS JOBS       one node; arguments, jobs and answers are those of pkg/kadlab
//	kadlab load FLAGS ADDR       many clients ask the server at ADDR
package main

import (
	"bufio"
	"context"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"strconv"
	"strings"
	"sync"

	"github.com/libp2p/go-libp2p"
	dht "github.com/libp2p/go-libp2p-kad-dht"
	record "github.com/libp2p/go-libp2p-record"
	"github.com/libp2p/go-libp2p/core/crypto"
	"github.com/libp2p/go-libp2p/core/host"
	"github.com/libp2p/go-libp2p/core/network"
	"github.com/libp2p/go-libp2p/core/peer"
	"github.com/libp2p/go-libp2p/p2p/net/connmgr"
)

const (
	prefix = "/lab"
	name   = "/lab/kad/1.0.0"
	port   = 4001
)

var out sync.Mutex

func print(v any) {
	b, _ := json.Marshal(v)
	out.Lock()
	defer out.Unlock()
	os.Stdout.Write(append(b, '\n'))
}

func must(err error) {
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

// versions takes records `NUMBER:anything` in the namespace `v`; the greater number is better.
type versions struct{}

func version(b []byte) (int, error) {
	head, _, ok := strings.Cut(string(b), ":")
	if !ok {
		return 0, errors.New("no version")
	}
	return strconv.Atoi(head)
}

func (versions) Validate(_ string, value []byte) error { _, err := version(value); return err }
func (versions) Select(_ string, all [][]byte) (int, error) {
	best, at := -1, 0
	for i, v := range all {
		if n, err := version(v); err == nil && n > best {
			best, at = n, i
		}
	}
	return at, nil
}

func keyOf(number string) crypto.PrivKey {
	seed := sha256.Sum256([]byte("lab-" + number))
	k, err := crypto.UnmarshalEd25519PrivateKey(ed25519.NewKeyFromSeed(seed[:]))
	must(err)
	return k
}

func newHost(number, ip string, low, high int, more ...libp2p.Option) host.Host {
	trim, err := connmgr.NewConnManager(low, high)
	must(err)
	opts := []libp2p.Option{
		libp2p.Identity(keyOf(number)), libp2p.UserAgent("lab"), libp2p.ConnectionManager(trim),
		libp2p.ResourceManager(&network.NullResourceManager{}), libp2p.DisableRelay(), libp2p.DisableMetrics(),
	}
	if ip == "" {
		opts = append(opts, libp2p.NoListenAddrs)
	} else {
		opts = append(opts, libp2p.ListenAddrStrings(fmt.Sprintf("/ip4/%s/udp/%d/quic-v1", ip, port)))
	}
	h, err := libp2p.New(append(opts, more...)...)
	must(err)
	return h
}

func newDHT(h host.Host, mode dht.ModeOpt, more ...dht.Option) *dht.IpfsDHT {
	opts := []dht.Option{dht.Mode(mode), dht.ProtocolPrefix(prefix), dht.Validator(record.NamespacedValidator{"v": versions{}})}
	d, err := dht.New(h, append(opts, more...)...)
	must(err)
	return d
}

func hexed(all []peer.ID) []string {
	r := []string{}
	for _, p := range all {
		r = append(r, hex.EncodeToString([]byte(p)))
	}
	return r
}

func unhex(s string) []byte {
	b, err := hex.DecodeString(s)
	must(err)
	return b
}

func eachLine(f *os.File, do func([]string)) {
	s := bufio.NewScanner(f)
	s.Buffer(nil, 1<<24)
	for s.Scan() {
		if p := strings.Fields(s.Text()); len(p) > 0 {
			do(p)
		}
	}
}

func main() {
	if len(os.Args) < 3 {
		must(errors.New("usage: kadlab farm|node|load ..."))
	}
	ctx := context.Background()
	switch os.Args[1] {
	case "farm":
		farm(ctx, os.Args[2])
	case "node":
		node(ctx, os.Args[2:])
	case "load":
		load(ctx, os.Args[2:])
	default:
		must(errors.New("unknown command"))
	}
}
