package main

import (
	"context"
	"crypto/sha256"
	"flag"
	"fmt"
	"math/rand"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	pb "github.com/libp2p/go-libp2p-kad-dht/pb"
	recpb "github.com/libp2p/go-libp2p-record/pb"
	"github.com/libp2p/go-libp2p/core/network"
	"github.com/libp2p/go-libp2p/core/peer"
	"github.com/libp2p/go-msgio"
	"github.com/multiformats/go-multihash"
)

// load has clients ask one server as fast as it answers. As go's DHT does, a client sends its requests one after
// the other on the same stream, and opens a new one for each only with `fresh`.
func load(ctx context.Context, args []string) {
	f := flag.NewFlagSet("load", flag.ExitOnError)
	clients := f.Int("clients", 50, "")
	lines := f.Int("lines", 2, "requests that a client has open at once")
	kind := f.String("kind", "find", "find, get, providers, provide, put, or mix")
	seconds := f.Float64("seconds", 10, "")
	keys := f.Int("keys", 1000, "")
	total := f.Int64("total", 0, "stop after so many requests")
	name1 := f.String("name", "load", "names the clients")
	ips := f.String("ips", "", "A.B: the clients listen on addresses there")
	fresh := f.Bool("fresh", false, "a stream for each request")
	size := f.Int("size", 200, "bytes in a record")
	must(f.Parse(args))
	to, err := peer.AddrInfoFromString(f.Arg(0))
	must(err)
	type one struct {
		s network.Stream
		r msgio.ReadCloser
	}
	var ready, wg sync.WaitGroup
	var sent, failed atomic.Int64
	var lock sync.Mutex
	var times []time.Duration
	start := make(chan struct{})
	var end time.Time
	for c := range *clients {
		ip := ""
		if *ips != "" {
			ip = fmt.Sprintf("%s.%d.%d", *ips, c/250, c%250+1)
		}
		ready.Add(*lines)
		h := newHost(fmt.Sprintf("%s-%d", *name1, c), ip, 100, 200)
		must(h.Connect(ctx, *to))
		defer h.Close() // or the server keeps them until they are idle
		self := &pb.Message_Peer{Id: []byte(h.ID()), Addrs: [][]byte{to.Addrs[0].Bytes()}}
		for l := range *lines {
			wg.Add(1)
			go func() {
				defer wg.Done()
				dice := rand.New(rand.NewSource(int64(c*1000 + l)))
				open := func() *one {
					s, err := h.NewStream(ctx, to.ID, name)
					if err != nil {
						failed.Add(1)
						return nil
					}
					return &one{s, msgio.NewVarintReaderSize(s, network.MessageSizeMax)}
				}
				ready.Done()
				<-start
				var on *one
				var mine []time.Duration
				for time.Now().Before(end) {
					n := sent.Add(1)
					if *total > 0 && n > *total {
						break
					}
					k := *kind
					if k == "mix" { // about what a public server sees
						k = []string{"find", "find", "find", "find", "providers", "providers", "providers", "providers", "provide", "get"}[dice.Intn(10)]
					}
					which := dice.Intn(*keys)
					if *total > 0 {
						which = int(n)
					}
					sum := sha256.Sum256(fmt.Append(nil, "key-", which))
					hash, _ := multihash.Encode(sum[:], multihash.SHA2_256)
					began := time.Now()
					if on == nil || *fresh {
						if on != nil {
							on.s.Close()
						}
						if on = open(); on == nil {
							continue
						}
					}
					var err error
					switch k {
					case "find":
						_, err = roundTrip(on.s, on.r, pb.NewMessage(pb.Message_FIND_NODE, hash, 0))
					case "get":
						_, err = roundTrip(on.s, on.r, pb.NewMessage(pb.Message_GET_VALUE, fmt.Append(nil, "/v/", which), 0))
					case "providers":
						_, err = roundTrip(on.s, on.r, pb.NewMessage(pb.Message_GET_PROVIDERS, hash, 0))
					case "provide":
						m := pb.NewMessage(pb.Message_ADD_PROVIDER, hash, 0)
						m.ProviderPeers = []*pb.Message_Peer{self}
						// No answer comes, so an empty question behind it says when it has been handled.
						if err = send(on.s, m); err == nil {
							_, err = roundTrip(on.s, on.r, pb.NewMessage(pb.Message_PING, nil, 0))
						}
					case "put":
						key := fmt.Append(nil, "/v/", which)
						m := pb.NewMessage(pb.Message_PUT_VALUE, key, 0)
						m.Record = &recpb.Record{Key: key, Value: []byte("1:" + strings.Repeat("x", *size))}
						_, err = roundTrip(on.s, on.r, m)
					}
					if err != nil {
						failed.Add(1)
						on.s.Reset()
						on = nil
						continue
					}
					mine = append(mine, time.Since(began))
				}
				lock.Lock()
				times = append(times, mine...)
				lock.Unlock()
			}()
		}
	}
	ready.Wait()
	end = time.Now().Add(time.Duration(*seconds * float64(time.Second)))
	began := time.Now()
	close(start)
	wg.Wait()
	took := time.Since(began).Seconds()
	sort.Slice(times, func(i, j int) bool { return times[i] < times[j] })
	at := func(q float64) float64 {
		if len(times) == 0 {
			return 0
		}
		return float64(times[int(q*float64(len(times)-1))].Microseconds()) / 1000
	}
	print(map[string]any{"kind": *kind, "answered": len(times), "failed": failed.Load(), "seconds": took,
		"per_second": float64(len(times)) / took, "p50_ms": at(.5), "p90_ms": at(.9), "p99_ms": at(.99), "max_ms": at(1)})
}
