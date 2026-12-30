// The unencrypted baseline for interop/bench: the perf jobs over one plain TCP connection.
// Parallel streams have no equivalent here, so N streams become one flow of N times the bytes.
package main

import (
	"bufio"
	"encoding/binary"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"net"
	"os"
	"sort"
	"strings"
	"time"
)

func emit(event string, kv map[string]any) {
	kv["event"], kv["impl"] = event, "raw"
	b, _ := json.Marshal(kv)
	fmt.Println(string(b))
}

func check(err error, stage string) {
	if err != nil {
		emit("error", map[string]any{"stage": stage, "message": err.Error()})
		os.Exit(1)
	}
}

// Requests are two u64s: bytes that follow, bytes wanted back.
func serve(c net.Conn) {
	defer c.Close()
	r, zeros := bufio.NewReaderSize(c, 1<<16), make([]byte, 1<<16)
	for {
		var h [16]byte
		if _, err := io.ReadFull(r, h[:]); err != nil {
			return
		}
		if _, err := io.CopyN(io.Discard, r, int64(binary.BigEndian.Uint64(h[:]))); err != nil {
			return
		}
		// One byte more than asked, so that an upload is acknowledged too.
		if send(c, zeros, binary.BigEndian.Uint64(h[8:])+1) != nil {
			return
		}
	}
}

func send(c net.Conn, zeros []byte, n uint64) error {
	for n > 0 {
		k := min(n, uint64(len(zeros)))
		if _, err := c.Write(zeros[:k]); err != nil {
			return err
		}
		n -= k
	}
	return nil
}

func main() {
	opt := map[string]*string{}
	for _, n := range []string{"mode", "do", "transport", "security", "muxer", "seed", "listen", "topic", "msgid"} {
		opt[n] = flag.String(n, "", "")
	}
	peer, bench := flag.String("peer", "", ""), flag.String("bench", "upload", "")
	count, size, streams := flag.Int("count", 3, ""), flag.Uint64("bytes", 1<<20, ""), flag.Uint64("streams", 1, "")
	timeout := flag.Int("timeout", 30, "")
	flag.Parse()
	time.AfterFunc(time.Duration(*timeout)*time.Second, func() { os.Exit(map[bool]int{true: 1}[*opt["mode"] == "dial"]) })
	if *opt["mode"] != "dial" {
		l, err := net.Listen("tcp", "127.0.0.1:0")
		check(err, "listen")
		emit("listening", map[string]any{"addr": l.Addr().String(), "peer": ""})
		for {
			c, err := l.Accept()
			check(err, "listen")
			go serve(c)
		}
	}
	zeros := make([]byte, 1<<16)
	dial := func() net.Conn { c, err := net.Dial("tcp", *peer); check(err, "dial"); return c }
	conn := dial()
	round := func(c net.Conn, up, down uint64) {
		h := binary.BigEndian.AppendUint64(binary.BigEndian.AppendUint64(nil, up), down)
		if up < 1<<15 {
			_, err := c.Write(append(h, zeros[:up]...))
			check(err, "perf")
		} else {
			_, err := c.Write(h)
			check(err, "perf")
			check(send(c, zeros, up), "perf")
		}
		_, err := io.CopyN(io.Discard, c, int64(down)+1)
		check(err, "perf")
	}
	job := func(count int, size uint64) (took []time.Duration, bytes uint64) {
		switch *bench {
		case "upload":
			round(conn, size**streams, 0)
			return nil, size * *streams
		case "download":
			round(conn, 0, size**streams)
			return nil, size * *streams
		}
		for range count {
			t := time.Now()
			switch *bench {
			case "ping":
				round(conn, 32, 31)
				bytes += 64
			case "reqres":
				round(conn, size, size)
				bytes += 2 * size
			case "connect":
				c := dial()
				took = append(took, time.Since(t))
				c.Close()
				continue
			default:
				check(fmt.Errorf("%s has no raw TCP equivalent", *bench), "unsupported")
			}
			took = append(took, time.Since(t))
		}
		return
	}
	if strings.HasSuffix(*bench, "load") {
		job(0, *size/10)
	} else {
		job(max(1, *count/10), *size)
	}
	emit("perf-start", map[string]any{})
	start := time.Now()
	took, bytes := job(*count, *size)
	res := map[string]any{"bench": *bench, "seconds": time.Since(start).Seconds(), "bytes": bytes, "ops": max(len(took), 1)}
	if len(took) > 0 {
		sort.Slice(took, func(i, j int) bool { return took[i] < took[j] })
		us := func(d time.Duration) float64 { return float64(d.Nanoseconds()) / 1000 }
		res["latency_us"] = map[string]float64{"min": us(took[0]), "median": us(took[len(took)/2]), "p99": us(took[len(took)*99/100])}
	}
	emit("perf", res)
	emit("done", map[string]any{})
}
