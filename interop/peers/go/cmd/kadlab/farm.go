package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"math/rand"
	"os"
	"sort"
	"strconv"
	"sync"
	"sync/atomic"
	"time"

	dht "github.com/libp2p/go-libp2p-kad-dht"
	pb "github.com/libp2p/go-libp2p-kad-dht/pb"
	recpb "github.com/libp2p/go-libp2p-record/pb"
	"github.com/libp2p/go-libp2p/core/host"
	"github.com/libp2p/go-libp2p/core/network"
	"github.com/libp2p/go-libp2p/core/peer"
	"github.com/libp2p/go-libp2p/core/peerstore"
	"github.com/libp2p/go-msgio"
	ma "github.com/multiformats/go-multiaddr"
	"google.golang.org/protobuf/proto"
)

type member struct {
	number int
	id     peer.ID
	key    [32]byte
	addr   ma.Multiaddr
	h      host.Host
	d      *dht.IpfsDHT
	mute   atomic.Bool
}

// What the farm's servers were told to keep, since the last `took`.
type taken struct {
	Node int    `json:"node"`
	From string `json:"from"`
	Kind string `json:"kind"`
	Key  string `json:"key"`
	At   int64  `json:"at"`
}

func farm(ctx context.Context, path string) {
	f, err := os.Open(path)
	must(err)
	var all []*member
	eachLine(f, func(p []string) {
		n, err := strconv.Atoi(p[0])
		must(err)
		id, err := peer.IDFromPrivateKey(keyOf(p[0]))
		must(err)
		addr, err := ma.NewMultiaddr(fmt.Sprintf("/ip4/%s/udp/%d/quic-v1", p[1], port))
		must(err)
		m := &member{number: n, id: id, key: sha256.Sum256([]byte(id)), addr: addr}
		all = append(all, m)
		if p[2] != "go" {
			return
		}
		m.h = newHost(p[0], p[1], 400, 600)
	})
	var lock sync.Mutex
	var log []taken
	counts := map[string]int{}
	var wg sync.WaitGroup
	for _, m := range all {
		if m.h == nil {
			continue
		}
		wg.Add(1)
		go func() {
			defer wg.Done()
			hook := func(ctx context.Context, s network.Stream, req *pb.Message) {
				from := s.Conn().RemotePeer()
				lock.Lock()
				counts[req.GetType().String()]++
				if t := req.GetType(); t == pb.Message_PUT_VALUE || t == pb.Message_ADD_PROVIDER {
					log = append(log, taken{m.number, hex.EncodeToString([]byte(from)), t.String(), hex.EncodeToString(req.GetKey()), time.Now().UnixMilli()})
				}
				lock.Unlock()
				for m.mute.Load() {
					time.Sleep(time.Second)
				}
			}
			m.d = newDHT(m.h, dht.ModeServer, dht.DisableAutoRefresh(), dht.OnRequestHook(hook))
		}()
	}
	wg.Wait()
	byNumber := map[int]*member{}
	ids := map[string]string{}
	for _, m := range all {
		byNumber[m.number] = m
		ids[strconv.Itoa(m.number)] = hex.EncodeToString([]byte(m.id))
	}
	hand := newHost("hand", "", 100000, 200000)
	for _, m := range all {
		hand.Peerstore().AddAddr(m.id, m.addr, peerstore.PermanentAddrTTL)
	}
	print(map[string]any{"ids": ids})
	eachLine(os.Stdin, func(p []string) {
		some := func(from int) []*member {
			r := []*member{}
			for _, x := range p[from:] {
				n, err := strconv.Atoi(x)
				must(err)
				r = append(r, byNumber[n])
			}
			return r
		}
		switch p[0] {
		case "tables": // SEED PERCENT_KEPT GONE...: gives every server a table as it would have after a long time
			seed, _ := strconv.ParseInt(p[1], 10, 64)
			kept, _ := strconv.Atoi(p[2])
			gone := map[int]bool{}
			for _, m := range some(3) {
				gone[m.number] = true
			}
			fill(all, seed, kept, gone)
			print(map[string]any{"ok": true})
		case "mute":
			on := map[int]bool{}
			for _, m := range some(1) {
				on[m.number] = true
			}
			for _, m := range all {
				m.mute.Store(on[m.number])
			}
			print(map[string]any{"ok": true})
		case "took":
			lock.Lock()
			print(map[string]any{"log": log, "counts": counts})
			log, counts = nil, map[string]int{}
			lock.Unlock()
		case "counts": // the same without the log, which can be long
			lock.Lock()
			print(map[string]any{"counts": counts})
			log, counts = nil, map[string]int{}
			lock.Unlock()
		case "put": // KEY VALUE NODES...: has these keep a record
			print(map[string]any{"stored": ask(ctx, hand, some(3), func() *pb.Message {
				m := pb.NewMessage(pb.Message_PUT_VALUE, unhex(p[1]), 0)
				m.Record = &recpb.Record{Key: unhex(p[1]), Value: unhex(p[2])}
				return m
			}, func(r *pb.Message) any { return true })})
		case "value": // KEY NODES...: what each has
			print(map[string]any{"has": ask(ctx, hand, some(2), func() *pb.Message {
				return pb.NewMessage(pb.Message_GET_VALUE, unhex(p[1]), 0)
			}, func(r *pb.Message) any { return hex.EncodeToString(r.GetRecord().GetValue()) })})
		case "providers":
			print(map[string]any{"has": ask(ctx, hand, some(2), func() *pb.Message {
				return pb.NewMessage(pb.Message_GET_PROVIDERS, unhex(p[1]), 0)
			}, func(r *pb.Message) any {
				ids := []string{}
				for _, x := range r.GetProviderPeers() {
					ids = append(ids, hex.EncodeToString(x.GetId()))
				}
				return ids
			})})
		default:
			must(fmt.Errorf("unknown command %q", p[0]))
		}
	})
}

func ask(ctx context.Context, h host.Host, who []*member, what func() *pb.Message, read func(*pb.Message) any) map[string]any {
	r := map[string]any{}
	var lock sync.Mutex
	var wg sync.WaitGroup
	for _, m := range who {
		wg.Add(1)
		go func() {
			defer wg.Done()
			ctx, cancel := context.WithTimeout(ctx, 8*time.Second)
			defer cancel()
			var got any
			if s, err := h.NewStream(ctx, m.id, name); err == nil {
				s.SetDeadline(time.Now().Add(8 * time.Second))
				if a, err := roundTrip(s, msgio.NewVarintReaderSize(s, network.MessageSizeMax), what()); err == nil {
					got = read(a)
				}
				s.Reset()
			}
			lock.Lock()
			r[strconv.Itoa(m.number)] = got
			lock.Unlock()
		}()
	}
	wg.Wait()
	return r
}

func send(s network.Stream, m *pb.Message) error {
	b, err := proto.Marshal(m)
	if err != nil {
		return err
	}
	return msgio.NewVarintWriter(s).WriteMsg(b)
}

func roundTrip(s network.Stream, r msgio.ReadCloser, m *pb.Message) (*pb.Message, error) {
	if err := send(s, m); err != nil {
		return nil, err
	}
	b, err := r.ReadMsg()
	if err != nil {
		return nil, err
	}
	defer r.ReleaseMsg(b)
	a := new(pb.Message)
	return a, proto.Unmarshal(b, a)
}

func shared(a, b [32]byte) int {
	for i := range a {
		if x := a[i] ^ b[i]; x != 0 {
			n := i * 8
			for x&0x80 == 0 {
				x <<= 1
				n++
			}
			return n
		}
	}
	return 256
}

// fill gives each server of the farm up to 20 random peers in every bucket. Those in `gone` stay in a table with
// a chance of `kept` percent.
func fill(all []*member, seed int64, kept int, gone map[int]bool) {
	var wg sync.WaitGroup
	for _, m := range all {
		if m.d == nil {
			continue
		}
		wg.Add(1)
		go func() {
			defer wg.Done()
			dice := rand.New(rand.NewSource(seed*100_003 + int64(m.number)))
			table := m.d.RoutingTable()
			for _, p := range table.ListPeers() {
				table.RemovePeer(p)
			}
			buckets := map[int][]*member{}
			order := dice.Perm(len(all))
			for _, i := range order {
				o := all[i]
				if o == m || (gone[o.number] && dice.Intn(100) >= kept) {
					continue
				}
				at := shared(m.key, o.key)
				buckets[at] = append(buckets[at], o)
			}
			deep := make([]int, 0, len(buckets))
			for at := range buckets {
				deep = append(deep, at)
			}
			sort.Ints(deep)
			for _, at := range deep {
				for _, o := range buckets[at][:min(20, len(buckets[at]))] {
					m.h.Peerstore().AddAddr(o.id, o.addr, peerstore.PermanentAddrTTL)
					table.TryAddPeer(o.id, true, false)
				}
			}
		}()
	}
	wg.Wait()
}
