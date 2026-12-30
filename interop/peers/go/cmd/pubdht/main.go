// Asks the public DHT the same as pkg/pubdht, for comparison. Arguments, job file and output are the same.
//
//	pubdht bootstrap      prints the addresses of go-libp2p-kad-dht's bootstrap peers
//	pubdht SEEDS JOBS     answers the jobs
//	pubdht SEEDS N        prints about N servers of the DHT, each near a random key
//
// It is a client, and whatever it would store or announce at another peer is refused here.
package main

import (
	"bufio"
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/ipfs/boxo/ipns"
	"github.com/ipfs/go-cid"
	"github.com/libp2p/go-libp2p"
	dht "github.com/libp2p/go-libp2p-kad-dht"
	pb "github.com/libp2p/go-libp2p-kad-dht/pb"
	"github.com/libp2p/go-libp2p/core/host"
	"github.com/libp2p/go-libp2p/core/network"
	"github.com/libp2p/go-libp2p/core/peer"
	"github.com/libp2p/go-libp2p/core/protocol"
	"github.com/libp2p/go-libp2p/core/routing"
	"github.com/libp2p/go-libp2p/p2p/net/connmgr"
	"google.golang.org/protobuf/proto"
)

// The time kubo gives a name to resolve, and ours for any query.
const limit = 60 * time.Second

var refused atomic.Int64

// readOnly opens DHT streams that refuse to carry a record away from here.
type readOnly struct{ host.Host }

func (h readOnly) NewStream(ctx context.Context, p peer.ID, pids ...protocol.ID) (network.Stream, error) {
	s, err := h.Host.NewStream(ctx, p, pids...)
	if err != nil {
		return nil, err
	}
	return &readStream{Stream: s}, nil
}

type readStream struct {
	network.Stream
	held []byte
}

func (s *readStream) Write(b []byte) (int, error) {
	s.held = append(s.held, b...)
	for {
		n, k := binary.Uvarint(s.held)
		if k <= 0 || uint64(len(s.held)-k) < n {
			return len(b), nil
		}
		end := k + int(n)
		var m pb.Message
		if err := proto.Unmarshal(s.held[k:end], &m); err != nil {
			return 0, err
		}
		if m.Type == pb.Message_PUT_VALUE || m.Type == pb.Message_ADD_PROVIDER {
			refused.Add(1)
			return 0, errors.New("this node only reads")
		}
		if _, err := s.Stream.Write(s.held[:end]); err != nil {
			return 0, err
		}
		s.held = s.held[end:]
	}
}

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

func answer(d *dht.IpfsDHT, line string) {
	f := strings.Split(line, " ")
	if len(f) != 4 {
		must(fmt.Errorf("bad job %q", line))
	}
	number, err := strconv.Atoi(f[0])
	must(err)
	want, err := strconv.Atoi(f[3])
	must(err)
	ctx, cancel := context.WithTimeout(context.Background(), limit)
	defer cancel()
	ctx, events := dht.RegisterForLookupEvents(ctx)
	var asked, answered atomic.Int64
	var end atomic.Value
	go func() {
		for e := range events {
			if e.Request != nil {
				asked.Add(int64(len(e.Request.Waiting)))
			}
			if e.Response != nil {
				answered.Add(int64(len(e.Response.Queried)))
			}
			if e.Terminate != nil {
				end.Store(e.Terminate.Reason.String())
			}
		}
	}()
	ctx, steps := routing.RegisterForQueryEvents(ctx)
	why := map[string]int{}
	var whyLock sync.Mutex
	go func() {
		for e := range steps {
			if e.Type == routing.QueryError {
				whyLock.Lock()
				why[reason(e.Extra)]++
				whyLock.Unlock()
			}
		}
	}()
	began := time.Now()
	ms := func() int64 { return time.Since(began).Milliseconds() }
	r := map[string]any{"event": "answer", "number": number, "kind": f[1], "found": false}
	switch f[1] {
	case "get":
		id, err := peer.Decode(f[2])
		must(err)
		var best []byte
		ch, err := d.SearchValue(ctx, "/ipns/"+string(id), dht.Quorum(want))
		if err == nil {
			for v := range ch {
				if best == nil {
					r["first_ms"] = ms()
				}
				best = v
			}
		}
		if best != nil {
			sum := sha256.Sum256(best)
			r["found"], r["value"], r["record"] = true, hex.EncodeToString(sum[:]), hex.EncodeToString(best)
			if rec, err := ipns.UnmarshalRecord(best); err == nil {
				r["sequence"], _ = rec.Sequence()
				if until, err := rec.Validity(); err == nil {
					r["expires"] = until.Unix()
				}
			}
		}
	case "find":
		c, err := cid.Decode(f[2])
		must(err)
		all, with := []string{}, 0
		for p := range d.FindProvidersAsync(ctx, c, want) {
			if len(all) == 0 {
				r["first_ms"] = ms()
			}
			all = append(all, p.ID.String())
			if len(p.Addrs) > 0 {
				with++
			}
		}
		r["found"], r["providers"], r["with_addrs"] = len(all) > 0, all, with
	case "peer":
		id, err := peer.Decode(f[2])
		must(err)
		info, _ := d.FindPeer(ctx, id)
		addrs := []string{}
		for _, a := range info.Addrs {
			addrs = append(addrs, a.String())
		}
		r["found"], r["addrs"] = len(addrs) > 0, addrs
	default:
		must(fmt.Errorf("bad job %q", line))
	}
	r["ms"], r["asked"], r["answered"], r["end"] = ms(), asked.Load(), answered.Load(), end.Load()
	whyLock.Lock()
	r["failures"] = why
	b, _ := json.Marshal(r)
	whyLock.Unlock()
	print(json.RawMessage(b))
}

// The kinds of dial errors, without anybody's address.
func reason(text string) string {
	for _, k := range []string{"dial backoff", "resource limit exceeded", "no addresses", "no good addresses", "context deadline exceeded", "context canceled", "connection refused", "i/o timeout", "timeout: no recent network activity", "no route to host", "network is unreachable", "peer id mismatch"} {
		if strings.Contains(text, k) {
			return k
		}
	}
	return "other"
}

func lines(path string) []string {
	f, err := os.Open(path)
	if err != nil {
		return nil
	}
	defer f.Close()
	all := []string{}
	for s := bufio.NewReader(f); ; {
		l, err := s.ReadString('\n')
		if err != nil {
			return all
		}
		all = append(all, strings.TrimSpace(l))
	}
}

func main() {
	if len(os.Args) == 2 && os.Args[1] == "bootstrap" {
		for _, a := range dht.DefaultBootstrapPeers {
			fmt.Println(a)
		}
		return
	}
	if len(os.Args) != 3 {
		must(errors.New("usage: pubdht SEEDS JOBS"))
	}
	ctx := context.Background()
	// Without a connection manager, go-libp2p's default limits are used up after some lookups, and then most dials
	// fail at once with "resource limit exceeded". These are kubo's figures.
	trim, err := connmgr.NewConnManager(32, 96, connmgr.WithGracePeriod(20*time.Second))
	must(err)
	h, err := libp2p.New(libp2p.NoListenAddrs, libp2p.UserAgent("libp2p-client/0.1"), libp2p.ConnectionManager(trim), libp2p.ResourceManager(&network.NullResourceManager{}))
	must(err)
	seeds := []peer.AddrInfo{}
	for _, l := range lines(os.Args[1]) {
		i, err := peer.AddrInfoFromString(l)
		must(err)
		seeds = append(seeds, *i)
	}
	d, err := dht.New(readOnly{h}, dht.Mode(dht.ModeClient), dht.BootstrapPeers(seeds...))
	must(err)
	must(d.Bootstrap(ctx))
	d.RefreshRoutingTable()
	for i := 0; i < 90 && d.RoutingTable().Size() < 100; i++ {
		time.Sleep(time.Second)
	}
	if n, err := strconv.Atoi(os.Args[2]); err == nil {
		for i := 0; i < n; i++ {
			key := sha256.Sum256(fmt.Append(nil, time.Now().UnixNano()))
			short, cancel := context.WithTimeout(ctx, 15*time.Second)
			near, _ := d.GetClosestPeers(short, string(key[:]))
			cancel()
			if len(near) > 0 {
				fmt.Println(near[i%len(near)])
			}
		}
		return
	}
	print(map[string]any{"event": "ready", "peers": d.RoutingTable().Size()})
	var wg sync.WaitGroup
	for read := 0; ; time.Sleep(50 * time.Millisecond) {
		all := lines(os.Args[2])
		for ; read < len(all); read++ {
			if all[read] == "end" {
				wg.Wait()
				print(map[string]any{"event": "end", "refused": refused.Load()})
				return
			}
			wg.Add(1)
			go func(l string) { defer wg.Done(); answer(d, l) }(all[read])
		}
	}
}
