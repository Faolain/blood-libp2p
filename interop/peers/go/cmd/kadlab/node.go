package main

import (
	"bufio"
	"context"
	"encoding/hex"
	"flag"
	"fmt"
	"io"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/ipfs/go-cid"
	dht "github.com/libp2p/go-libp2p-kad-dht"
	"github.com/libp2p/go-libp2p-kad-dht/provider"
	"github.com/libp2p/go-libp2p/core/peer"
	mh "github.com/multiformats/go-multihash"
)

// node answers jobs `NUMBER KIND KEY WANT`: closest, put (WANT is the value), get, provide, find, table, conns, and with
// -sweep also announce (KEY is a text; the content of WANT keys is that with a space and a number behind it).
func node(ctx context.Context, args []string) {
	f := flag.NewFlagSet("node", flag.ExitOnError)
	number := f.String("number", "", "names its key")
	ip := f.String("ip", "", "where it listens")
	server := f.Bool("server", false, "serves the DHT")
	seeds := f.String("seeds", "", "a file with addresses")
	low := f.Int("low", 32, "connections kept")
	high := f.Int("high", 96, "connections at which it trims")
	optimistic := f.Bool("optimistic", false, "optimistic provide")
	sweep := f.Bool("sweep", false, "has a sweeping provider, with its defaults")
	interval := f.Duration("interval", 22*time.Hour, "how often that announces everything again")
	must(f.Parse(args))
	h := newHost(*number, *ip, *low, *high)
	text, err := os.ReadFile(*seeds)
	must(err)
	var from []peer.AddrInfo
	for _, l := range strings.Fields(string(text)) {
		i, err := peer.AddrInfoFromString(l)
		must(err)
		from = append(from, *i)
	}
	mode, opts := dht.ModeClient, []dht.Option{dht.BootstrapPeers(from...)}
	if *server {
		mode = dht.ModeServer
	}
	if *optimistic {
		opts = append(opts, dht.EnableOptimisticProvide())
	}
	d := newDHT(h, mode, opts...)
	began := time.Now()
	var met sync.WaitGroup
	for _, i := range from {
		met.Add(1)
		go func() {
			defer met.Done()
			short, cancel := context.WithTimeout(ctx, 10*time.Second)
			defer cancel()
			h.Connect(short, i)
		}()
	}
	met.Wait()
	for i := 0; i < 500 && d.RoutingTable().Size() == 0 && len(from) > 0; i++ {
		time.Sleep(10 * time.Millisecond)
	}
	must(d.Bootstrap(ctx))
	<-d.ForceRefresh() // the ordinary one passes by what was refreshed in the last ten minutes
	var many *provider.SweepingProvider
	if *sweep {
		many, err = provider.New(provider.WithHost(h), provider.WithRouter(d), provider.WithMessageSender(d.MessageSender()),
			provider.WithSelfAddrs(d.FilteredAddrs), provider.WithReprovideInterval(*interval),
			provider.WithAddLocalRecord(func(ctx context.Context, k mh.Multihash) error {
				return d.Provide(ctx, cid.NewCidV1(cid.Raw, k), false)
			}))
		must(err)
		for { // it measures the network first, and takes no keys before that
			if s, err := many.Stats(ctx); err == nil && s.Connectivity.Status == "online" && s.Schedule.AvgPrefixLength >= 0 {
				break
			}
			time.Sleep(10 * time.Millisecond)
		}
	}
	print(map[string]any{"event": "ready", "peer": hex.EncodeToString([]byte(h.ID())), "peers": d.RoutingTable().Size(), "ms": time.Since(began).Milliseconds()})
	jobs, err := os.Open(f.Arg(0))
	must(err)
	var wg sync.WaitGroup
	for r, half := bufio.NewReader(jobs), ""; ; {
		l, err := r.ReadString('\n')
		half += l
		if err == io.EOF {
			time.Sleep(10 * time.Millisecond)
			continue
		}
		must(err)
		p := strings.Fields(half)
		half = ""
		if p[0] == "end" {
			wg.Wait()
			return
		}
		wg.Add(1)
		go func() { defer wg.Done(); answer(ctx, d, many, p) }()
	}
}

func announce(ctx context.Context, many *provider.SweepingProvider, text string, count int) map[string]any {
	keys := []mh.Multihash{}
	for i := range count {
		k, err := mh.Sum(fmt.Appendf(nil, "%s %d", text, i), mh.SHA2_256, -1)
		must(err)
		keys = append(keys, k)
	}
	before, err := many.Stats(ctx)
	must(err)
	must(many.StartProviding(true, keys...))
	quiet := time.Now()
	for {
		time.Sleep(10 * time.Millisecond)
		s, err := many.Stats(ctx)
		must(err)
		done := s.Operations.Past.KeysProvided - before.Operations.Past.KeysProvided
		if s.Queues.PendingKeyProvides > 0 || s.Operations.Ongoing.KeyProvides > 0 {
			quiet = time.Now()
		} else if done >= int64(count) || time.Since(quiet) > 10*time.Second {
			return map[string]any{"count": done, "stats": s.Operations.Past}
		}
	}
}

func answer(ctx context.Context, d *dht.IpfsDHT, many *provider.SweepingProvider, p []string) {
	if p[1] == "announce" {
		number, err := strconv.Atoi(p[0])
		must(err)
		count, err := strconv.Atoi(p[3])
		must(err)
		began := time.Now()
		r := announce(ctx, many, string(unhex(p[2])), count)
		r["number"], r["kind"], r["ms"] = number, p[1], time.Since(began).Seconds()*1000
		print(r)
		return
	}
	ctx, cancel := context.WithTimeout(ctx, 60*time.Second)
	defer cancel()
	number, err := strconv.Atoi(p[0])
	must(err)
	key := unhex(p[2])
	r := map[string]any{"number": number, "kind": p[1]}
	began := time.Now()
	switch p[1] {
	case "closest":
		near, _ := d.GetClosestPeers(ctx, string(key))
		r["peers"] = hexed(near)
	case "put":
		r["ok"] = d.PutValue(ctx, string(key), unhex(p[3])) == nil
	case "get":
		want, err := strconv.Atoi(p[3])
		must(err)
		var best []byte
		if ch, err := d.SearchValue(ctx, string(key), dht.Quorum(want)); err == nil {
			for v := range ch {
				best = v
			}
		}
		r["value"] = hex.EncodeToString(best)
	case "provide":
		r["ok"] = d.Provide(ctx, cid.NewCidV1(cid.Raw, key), true) == nil
	case "find":
		want, err := strconv.Atoi(p[3])
		must(err)
		found := []peer.ID{}
		for x := range d.FindProvidersAsync(ctx, cid.NewCidV1(cid.Raw, key), want) {
			if len(found) == 0 {
				r["first_ms"] = time.Since(began).Seconds() * 1000
			}
			found = append(found, x.ID)
		}
		r["peers"] = hexed(found)
	case "table":
		r["peers"] = hexed(d.RoutingTable().ListPeers())
	case "size":
		r["count"], _ = d.NetworkSize()
	case "conns":
		r["count"] = len(d.Host().Network().Conns())
	case "refresh":
		<-d.ForceRefresh() // the ordinary one passes by what was refreshed in the last ten minutes
	default:
		must(io.ErrUnexpectedEOF)
	}
	r["ms"] = time.Since(began).Seconds() * 1000
	print(r)
}
