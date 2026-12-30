package main

import (
	"context"
	"encoding/binary"
	"errors"
	"io"
	"sort"
	"sync"
	"time"

	pubsub "github.com/libp2p/go-libp2p-pubsub"
	"github.com/libp2p/go-libp2p/core/host"
	"github.com/libp2p/go-libp2p/core/network"
	"github.com/libp2p/go-libp2p/core/peer"
	"github.com/libp2p/go-libp2p/core/peerstore"
)

const perfProtocol = "/perf/1.0.0"

var zeros [65536]byte

func sendZeros(w io.Writer, n uint64) error {
	for n > 0 {
		k := min(n, uint64(len(zeros)))
		if _, err := w.Write(zeros[:k]); err != nil {
			return err
		}
		n -= k
	}
	return nil
}

func servePerf(h host.Host) {
	h.SetStreamHandler(perfProtocol, func(s network.Stream) {
		var head [8]byte
		if _, err := io.ReadFull(s, head[:]); err != nil {
			s.Reset()
			return
		}
		if _, err := io.CopyBuffer(struct{ io.Writer }{io.Discard}, struct{ io.Reader }{s}, make([]byte, 65536)); err != nil {
			s.Reset()
			return
		}
		if err := sendZeros(s, binary.BigEndian.Uint64(head[:])); err != nil {
			s.Reset()
			return
		}
		s.Close()
	})
}

func transfer(ctx context.Context, h host.Host, id peer.ID, up, down uint64) error {
	s, err := h.NewStream(ctx, id, perfProtocol)
	if err != nil {
		return err
	}
	defer s.Close()
	var head [8]byte
	binary.BigEndian.PutUint64(head[:], down)
	if _, err := s.Write(head[:]); err != nil {
		return err
	}
	if err := sendZeros(s, up); err != nil {
		return err
	}
	if err := s.CloseWrite(); err != nil {
		return err
	}
	n, err := io.CopyBuffer(struct{ io.Writer }{io.Discard}, struct{ io.Reader }{s}, make([]byte, 65536))
	if err == nil && uint64(n) != down {
		err = errors.New("short download")
	}
	return err
}

// parallel runs op count times, width at a time, and returns each duration.
func parallel(count, width int, op func() error) ([]time.Duration, error) {
	var mu sync.Mutex
	var first error
	took := make([]time.Duration, 0, count)
	work := make(chan struct{}, count)
	for range count {
		work <- struct{}{}
	}
	close(work)
	var wg sync.WaitGroup
	for range min(width, count) {
		wg.Go(func() {
			for range work {
				start := time.Now()
				err := op()
				mu.Lock()
				took = append(took, time.Since(start))
				if err != nil && first == nil {
					first = err
				}
				stop := first != nil
				mu.Unlock()
				if stop {
					return
				}
			}
		})
	}
	wg.Wait()
	return took, first
}

func runPerf(ctx context.Context, h host.Host, info peer.AddrInfo, bench string, room *gossipRoom, count, streams, size int) error {
	id := info.ID
	var once func(count, size int) ([]time.Duration, int, error)
	switch bench {
	case "upload":
		once = func(_, size int) ([]time.Duration, int, error) {
			t, err := parallel(streams, streams, func() error { return transfer(ctx, h, id, uint64(size), 0) })
			return t, streams * size, err
		}
	case "download":
		once = func(_, size int) ([]time.Duration, int, error) {
			t, err := parallel(streams, streams, func() error { return transfer(ctx, h, id, 0, uint64(size)) })
			return t, streams * size, err
		}
	case "streams":
		once = func(count, _ int) ([]time.Duration, int, error) {
			t, err := parallel(count, streams, func() error { return transfer(ctx, h, id, 0, 0) })
			return t, 0, err
		}
	case "reqres":
		once = func(count, _ int) ([]time.Duration, int, error) {
			t, err := parallel(count, streams, func() error { return transfer(ctx, h, id, uint64(size), uint64(size)) })
			return t, 2 * size * count, err
		}
	case "ping":
		s, err := h.NewStream(ctx, id, "/ipfs/ping/1.0.0")
		if err != nil {
			return err
		}
		defer s.Reset()
		buf := make([]byte, 32)
		once = func(count, _ int) ([]time.Duration, int, error) {
			t, err := parallel(count, 1, func() error {
				if _, err := s.Write(buf); err != nil {
					return err
				}
				_, err := io.ReadFull(s, buf)
				return err
			})
			return t, 64 * count, err
		}
	case "connect":
		h.Peerstore().AddAddrs(id, info.Addrs, peerstore.PermanentAddrTTL)
		once = func(count, _ int) ([]time.Duration, int, error) {
			took := []time.Duration{}
			for range count {
				if err := h.Network().ClosePeer(id); err != nil {
					return nil, 0, err
				}
				start := time.Now()
				// Not h.Connect, which also waits for identify.
				if _, err := h.Network().DialPeer(ctx, id); err != nil {
					return nil, 0, err
				}
				took = append(took, time.Since(start))
			}
			return took, 0, nil
		}
	case "gossip":
		send, err := room.window(ctx, h.ID())
		if err != nil {
			return err
		}
		once = func(count, size int) ([]time.Duration, int, error) {
			return make([]time.Duration, count), count * size, send(count, size)
		}
	default:
		return errors.New("unknown --bench " + bench)
	}
	warmSize := size
	if bench == "upload" || bench == "download" {
		warmSize = max(size/10, 1)
	}
	if _, _, err := once(max(count/10, 1), warmSize); err != nil {
		return err
	}
	emit("perf-start")
	start := time.Now()
	took, bytes, err := once(count, size)
	elapsed := time.Since(start)
	if err != nil {
		return err
	}
	fields := []any{"bench", bench, "ops", len(took), "bytes", bytes, "seconds", elapsed.Seconds()}
	if bench != "upload" && bench != "download" && bench != "gossip" {
		sort.Slice(took, func(i, j int) bool { return took[i] < took[j] })
		us := func(d time.Duration) float64 { return float64(d.Nanoseconds()) / 1000 }
		fields = append(fields, "latency_us", map[string]float64{"min": us(took[0]), "median": us(took[len(took)/2]), "p99": us(took[len(took)*99/100])})
	}
	emit("perf", fields...)
	return nil
}

func joinBoth(ctx context.Context, h host.Host, topic string) (data, ack *pubsub.Topic, err error) {
	ps, err := pubsub.NewGossipSub(ctx, h, pubsub.WithMessageIdFn(sharedID))
	if err != nil {
		return nil, nil, err
	}
	if data, err = ps.Join(topic); err != nil {
		return nil, nil, err
	}
	ack, err = ps.Join(topic + "-ack")
	return data, ack, err
}

// serveGossip acknowledges every 8th message.
func serveGossip(ctx context.Context, h host.Host, topic string) error {
	data, ack, err := joinBoth(ctx, h, topic)
	if err != nil {
		return err
	}
	in, err := data.Subscribe()
	if err != nil {
		return err
	}
	if _, err := ack.Subscribe(); err != nil {
		return err
	}
	go func() {
		for n := 1; ; n++ {
			if _, err := in.Next(ctx); err != nil {
				return
			}
			if n%8 == 0 {
				ack.Publish(ctx, []byte("ack"))
			}
		}
	}()
	return nil
}

// gossipRoom is the dialer's side of the gossip measurement. rust-libp2p asks for gossipsub as soon as it is connected, and
// once refused never again on that connection, so the dialer joins before it dials.
type gossipRoom struct {
	data, ack *pubsub.Topic
	in        *pubsub.Subscription
}

func joinRoom(ctx context.Context, h host.Host, topic string) (*gossipRoom, error) {
	data, ack, err := joinBoth(ctx, h, topic)
	if err != nil {
		return nil, err
	}
	if _, err := data.Subscribe(); err != nil {
		return nil, err
	}
	in, err := ack.Subscribe()
	return &gossipRoom{data, ack, in}, err
}

func (r *gossipRoom) window(ctx context.Context, me peer.ID) (func(count, size int) error, error) {
	for len(r.data.ListPeers()) == 0 || len(r.ack.ListPeers()) == 0 {
		select {
		case <-ctx.Done():
			return nil, errors.New("the listener never subscribed")
		case <-time.After(20 * time.Millisecond):
		}
	}
	time.Sleep(1500 * time.Millisecond)
	next := uint64(0)
	return func(count, size int) error {
		open := 0
		wait := func() error {
			for {
				m, err := r.in.Next(ctx)
				if err != nil {
					return err
				}
				if m.GetFrom() != me {
					open -= 8
					return nil
				}
			}
		}
		for range count {
			b := make([]byte, max(size, 8))
			binary.BigEndian.PutUint64(b, next)
			next++
			if open == 16 {
				if err := wait(); err != nil {
					return err
				}
			}
			if err := r.data.Publish(ctx, b); err != nil {
				return err
			}
			open++
		}
		for open > 0 {
			if err := wait(); err != nil {
				return err
			}
		}
		return nil
	}, nil
}
