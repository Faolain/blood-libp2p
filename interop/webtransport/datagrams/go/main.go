// The go side of the datagram trials: go-libp2p connects, and the datagrams go over the webtransport-go session or the
// quic-go connection below. See ../main.blood for what is in a datagram.
//
//	dggo listen MULTIADDR SECONDS
//	dggo dial MULTIADDR
//
// Environment: RATE, SIZE and SECS of the questions, which a listener asks as well if ASK is set; SIZES=1 first tries
// lengths around the limit; STREAM, bytes to echo on a stream at the same time.
package main

import (
	"context"
	"encoding/binary"
	"fmt"
	"io"
	"os"
	"sort"
	"strconv"
	"sync"
	"sync/atomic"
	"time"

	"github.com/libp2p/go-libp2p"
	"github.com/libp2p/go-libp2p/core/network"
	"github.com/libp2p/go-libp2p/core/peer"
	libquic "github.com/libp2p/go-libp2p/p2p/transport/quic"
	libwebtransport "github.com/libp2p/go-libp2p/p2p/transport/webtransport"
	"github.com/quic-go/quic-go"
	wt "github.com/quic-go/webtransport-go"
)

const echo = "/dg/echo/1.0.0"

func check(what string, err error) {
	if err != nil {
		fmt.Println("error", what, err)
		os.Exit(1)
	}
}

func env(name string, usual int) int {
	if n, err := strconv.Atoi(os.Getenv(name)); err == nil {
		return n
	}
	return usual
}

type line interface {
	SendDatagram([]byte) error
	ReceiveDatagram(context.Context) ([]byte, error)
}

func lineOf(c network.Conn) (line, string) {
	var s *wt.Session
	if c.As(&s) {
		return s, "webtransport-go"
	}
	var q *quic.Conn
	if c.As(&q) {
		return q, "quic-go"
	}
	return nil, ""
}

func fill(kind byte, n uint32, size int) []byte {
	b := make([]byte, size)
	b[0] = kind
	binary.BigEndian.PutUint32(b[1:], n)
	for i := 5; i < size; i++ {
		b[i] = byte(int(n)*31 + i*7)
	}
	return b
}

func right(b []byte) bool {
	if len(b) < 5 {
		return false
	}
	n := int(binary.BigEndian.Uint32(b[1:]))
	for i := 5; i < len(b); i++ {
		if b[i] != byte(n*31+i*7) {
			return false
		}
	}
	return true
}

type side struct {
	sent, back, answered, unanswered, wrong, empty, longest, late atomic.Int64
	mu                                                            sync.Mutex
	at                                                            map[uint32]time.Time
	rtts                                                          []time.Duration
}

func (s *side) hear(l line) {
	newest := uint32(0)
	for {
		b, err := l.ReceiveDatagram(context.Background())
		if err != nil {
			return
		}
		if int64(len(b)) > s.longest.Load() {
			s.longest.Store(int64(len(b)))
		}
		switch {
		case len(b) == 0:
			s.empty.Add(1)
		case !right(b):
			s.wrong.Add(1)
		case b[0] == 0:
			b[0] = 1
			if l.SendDatagram(b) == nil {
				s.answered.Add(1)
			} else {
				s.unanswered.Add(1)
			}
		default:
			n := binary.BigEndian.Uint32(b[1:])
			s.mu.Lock()
			if at, ok := s.at[n]; ok {
				delete(s.at, n)
				s.rtts = append(s.rtts, time.Since(at))
				s.back.Add(1)
			}
			s.mu.Unlock()
			if n < newest {
				s.late.Add(1)
			} else {
				newest = n
			}
		}
	}
}

func (s *side) question(l line, size int) error {
	n := uint32(s.sent.Load())
	s.mu.Lock()
	s.at[n] = time.Now()
	s.mu.Unlock()
	err := l.SendDatagram(fill(0, n, size))
	if err == nil {
		s.sent.Add(1)
	}
	return err
}

func (s *side) ask(l line) {
	if os.Getenv("SIZES") != "" {
		time.Sleep(time.Second)
		check("empty", l.SendDatagram(nil))
		for _, size := range []int{5, 62, 63, 64, 500, 1000, 1150, 1180, 1200, 1300, 1400, 1500, 65535} {
			before := s.back.Load()
			err := s.question(l, size)
			time.Sleep(100 * time.Millisecond)
			fmt.Println("size", size, "answered", s.back.Load() > before, "error", err)
		}
	}
	rate, end := env("RATE", 1000), time.Now().Add(time.Duration(env("SECS", 0))*time.Second)
	from, base := time.Now(), s.sent.Load()
	for time.Now().Before(end) {
		if rate > 0 && float64(s.sent.Load()-base) > time.Since(from).Seconds()*float64(rate) {
			time.Sleep(100 * time.Microsecond)
			continue
		}
		if err := s.question(l, env("SIZE", 200)); err != nil {
			fmt.Println("send", err)
			return
		}
	}
	time.Sleep(time.Second)
}

func (s *side) report(what string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	sort.Slice(s.rtts, func(i, j int) bool { return s.rtts[i] < s.rtts[j] })
	var mid, high time.Duration
	if n := len(s.rtts); n > 0 {
		mid, high = s.rtts[n/2], s.rtts[n*99/100]
	}
	fmt.Printf("%s sent=%d back=%d late=%d median_us=%d p99_us=%d answered=%d unanswered=%d wrong=%d empty=%d longest=%d\n",
		what, s.sent.Load(), s.back.Load(), s.late.Load(), mid.Microseconds(), high.Microseconds(),
		s.answered.Load(), s.unanswered.Load(), s.wrong.Load(), s.empty.Load(), s.longest.Load())
}

func main() {
	opts := []libp2p.Option{
		libp2p.Transport(libquic.NewTransport), libp2p.Transport(libwebtransport.New), libp2p.DisableRelay(), libp2p.DisableMetrics(),
	}
	if os.Args[1] == "listen" {
		opts = append(opts, libp2p.ListenAddrStrings(os.Args[2]))
	} else {
		opts = append(opts, libp2p.NoListenAddrs)
	}
	h, err := libp2p.New(opts...)
	check("start", err)
	defer h.Close()
	h.SetStreamHandler(echo, func(s network.Stream) { io.Copy(s, s); s.Close() })
	if os.Args[1] == "listen" {
		h.Network().Notify(&network.NotifyBundle{ConnectedF: func(_ network.Network, c network.Conn) {
			l, name := lineOf(c)
			fmt.Println("connected", c.RemotePeer(), c.ConnState().Transport, name)
			s := &side{at: map[uint32]time.Time{}}
			go func() {
				if os.Getenv("ASK") != "" {
					go func() { s.ask(l); s.report("asked") }()
				}
				s.hear(l)
				s.report("served")
			}()
		}})
		for _, a := range h.Addrs() {
			fmt.Printf("listening %s/p2p/%s\n", a, h.ID())
		}
		secs, _ := strconv.Atoi(os.Args[3])
		time.Sleep(time.Duration(secs) * time.Second)
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 150*time.Second)
	defer cancel()
	info, err := peer.AddrInfoFromString(os.Args[2])
	check("address", err)
	check("connect", h.Connect(ctx, *info))
	c := h.Network().ConnsToPeer(info.ID)[0]
	l, name := lineOf(c)
	fmt.Println("connected", c.ConnState().Transport, name)
	s := &side{at: map[uint32]time.Time{}}
	go s.hear(l)
	var streams sync.WaitGroup
	if size := env("STREAM", 0); size > 0 {
		streams.Add(1)
		go func() {
			defer streams.Done()
			began := time.Now()
			st, err := h.NewStream(ctx, info.ID, echo)
			check("stream", err)
			go func() { st.Write(make([]byte, size)); st.CloseWrite() }()
			n, err := io.Copy(io.Discard, st)
			fmt.Println("stream back", n, err, "ms", time.Since(began).Milliseconds())
			if n != int64(size) {
				os.Exit(1)
			}
		}()
	}
	s.ask(l)
	streams.Wait()
	time.Sleep(time.Duration(env("LINGER", 0)) * time.Second)
	s.report("asked")
	fmt.Println("done")
}
