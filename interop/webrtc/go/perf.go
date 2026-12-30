package main

import (
	"context"
	"encoding/binary"
	"fmt"
	"io"
	"sort"
	"time"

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

func drain(r io.Reader) (uint64, error) {
	n, err := io.CopyBuffer(struct{ io.Writer }{io.Discard}, struct{ io.Reader }{r}, make([]byte, 65536))
	return uint64(n), err
}

func servePerf(s network.Stream) {
	var head [8]byte
	_, err := io.ReadFull(s, head[:])
	if err == nil {
		_, err = drain(s)
	}
	if err == nil {
		err = sendZeros(s, binary.BigEndian.Uint64(head[:]))
	}
	if err != nil {
		s.Reset()
		return
	}
	s.Close()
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
	n, err := drain(s)
	if err == nil && n != down {
		err = fmt.Errorf("short download: %d of %d", n, down)
	}
	return err
}

// runPerf warms up with a tenth of the job, then does and reports it.
func runPerf(ctx context.Context, h host.Host, info peer.AddrInfo, bench string, count, size int) error {
	h.Peerstore().AddAddrs(info.ID, info.Addrs, peerstore.PermanentAddrTTL)
	job := func(count, size int) (took []time.Duration, err error) {
		switch bench {
		case "upload":
			return nil, transfer(ctx, h, info.ID, uint64(size), 0)
		case "download":
			return nil, transfer(ctx, h, info.ID, 0, uint64(size))
		case "connect":
			for range count {
				if err := h.Network().ClosePeer(info.ID); err != nil {
					return nil, err
				}
				start := time.Now()
				// Not h.Connect, which also waits for identify.
				if _, err := h.Network().DialPeer(ctx, info.ID); err != nil {
					return nil, err
				}
				took = append(took, time.Since(start))
			}
			return took, nil
		}
		return nil, fmt.Errorf("unknown --bench %s", bench)
	}
	if _, err := job(max(count/10, 1), max(size/10, 1)); err != nil {
		return err
	}
	out("perf-start")
	start := time.Now()
	took, err := job(count, size)
	seconds := time.Since(start).Seconds()
	if err != nil {
		return err
	}
	if bench != "connect" {
		out("perf", "bench", bench, "ops", 1, "bytes", size, "seconds", seconds)
		return nil
	}
	sort.Slice(took, func(i, j int) bool { return took[i] < took[j] })
	us := func(i int) float64 { return float64(took[i].Nanoseconds()) / 1000 }
	out("perf", "bench", bench, "ops", count, "bytes", 0, "seconds", seconds,
		"latency_us", map[string]float64{"min": us(0), "median": us(count / 2), "p99": us(count * 99 / 100)})
	return nil
}
