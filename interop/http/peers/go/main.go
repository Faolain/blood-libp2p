// A peer that serves or asks over HTTP with go-libp2p's p2p/http, on streams and as a plain web server, with the options and output of our
// own peer's `--do http` (interop/http/README.md).
package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/hex"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/libp2p/go-libp2p"
	"github.com/libp2p/go-libp2p/core/crypto"
	"github.com/libp2p/go-libp2p/core/network"
	"github.com/libp2p/go-libp2p/core/peer"
	"github.com/libp2p/go-libp2p/core/protocol"
	p2phttp "github.com/libp2p/go-libp2p/p2p/http"
	httpauth "github.com/libp2p/go-libp2p/p2p/http/auth"
	ma "github.com/multiformats/go-multiaddr"
	"github.com/multiformats/go-multibase"
)

var (
	mode    = flag.String("mode", "listen", "")
	_       = flag.String("do", "http", "")
	listen  = flag.String("listen", "/ip4/127.0.0.1/tcp/0", "with commas between them; those that end with /http are web servers")
	target  = flag.String("peer", "", "a multiaddr or an https URL")
	method  = flag.String("method", "GET", "")
	path    = flag.String("target", "/interop/http/1.0.0/hello", "")
	body    = flag.String("body", "none", "")
	size    = flag.Int("bytes", 1<<20, "")
	host    = flag.String("host", "", "")
	login   = flag.String("login", "0", "1, or wrong to sign with another key than the one we claim")
	names   = flag.String("names", "", "")
	token   = flag.Int("token", 3600, "seconds")
	count   = flag.Int("count", 1, "")
	find    = flag.String("find", "", "the protocol below whose path the target is, as the server's own list has it")
	pause   = flag.Int("pause", 0, "milliseconds between requests")
	timeout = flag.Int("timeout", 30, "seconds")
	tlsCert = flag.String("tls-cert", "", "")
	tlsKey  = flag.String("tls-key", "", "")
	tlsCA   = flag.String("tls-ca", "", "")

	out sync.Mutex
)

func say(event string, fields map[string]any) {
	fields["event"], fields["impl"] = event, "go"
	line, _ := json.Marshal(fields)
	out.Lock()
	defer out.Unlock()
	fmt.Println(string(line))
}

func must[T any](v T, err error) T {
	if err != nil {
		say("error", map[string]any{"message": err.Error()})
		os.Exit(1)
	}
	return v
}

// liar claims one key and signs with another.
type liar struct {
	crypto.PrivKey
	other crypto.PrivKey
}

func (l liar) Sign(d []byte) ([]byte, error) { return l.other.Sign(d) }

// filler makes up n bytes, and stops now and then so that nobody takes them for one piece.
type filler struct{ at, n int }

func (f *filler) Read(p []byte) (int, error) {
	if f.at == f.n {
		return 0, io.EOF
	}
	k := min(len(p), f.n-f.at)
	for i := range k {
		p[i] = byte((f.at + i) % 251)
	}
	f.at += k
	return k, nil
}

func serve(who func(*http.Request) string) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		say("asked", map[string]any{"method": r.Method, "path": r.URL.Path, "host": r.Host, "peer": who(r)})
		w.Header().Set("Content-Type", "text/plain")
		flush := http.NewResponseController(w)
		n, isBytes := strings.CutPrefix(r.URL.Path, "/bytes/")
		switch {
		case r.URL.Path == "/hello":
			io.WriteString(w, "hello from go")
		case r.URL.Path == "/who":
			io.WriteString(w, who(r))
		case r.URL.Path == "/fail":
			w.WriteHeader(500)
			io.WriteString(w, "it failed")
		case r.URL.Path == "/echo":
			flush.EnableFullDuplex()
			buf := make([]byte, 65536)
			for {
				k, err := r.Body.Read(buf)
				w.Write(buf[:k])
				flush.Flush()
				if err != nil {
					return
				}
			}
		case r.URL.Path == "/count":
			d, _ := io.ReadAll(r.Body)
			h := sha256.Sum256(d)
			fmt.Fprintf(w, "%d %s", len(d), hex.EncodeToString(h[:]))
		case r.URL.Path == "/slow":
			for i := range 3 {
				fmt.Fprintf(w, "piece %d\n", i)
				flush.Flush()
				time.Sleep(300 * time.Millisecond)
			}
		case r.URL.Path == "/abort":
			w.Header().Set("Content-Length", "100")
			io.WriteString(w, "short")
			flush.Flush()
			panic(http.ErrAbortHandler)
		case isBytes:
			k, _ := strconv.Atoi(n)
			w.Header().Set("Content-Length", n)
			io.Copy(w, &filler{n: k})
		default:
			http.NotFound(w, r)
		}
	})
}

func main() {
	flag.Parse()
	key, _, err := crypto.GenerateEd25519Key(rand.Reader)
	must(0, err)
	opts := []libp2p.Option{libp2p.Identity(key), libp2p.DisableRelay()}
	var streams, web []ma.Multiaddr
	for _, a := range strings.Split(*listen, ",") {
		addr := must(ma.NewMultiaddr(a))
		if _, err := addr.ValueForProtocol(ma.P_HTTP); err == nil {
			web = append(web, addr)
		} else {
			streams = append(streams, addr)
		}
	}
	if *mode == "dial" {
		opts = append(opts, libp2p.NoListenAddrs)
	} else {
		opts = append(opts, libp2p.ListenAddrs(streams...))
	}
	h := must(libp2p.New(opts...))
	defer h.Close()
	proof := crypto.PrivKey(key)
	if *login == "wrong" {
		other, _, _ := crypto.GenerateEd25519Key(rand.Reader)
		proof = liar{key, other}
	}
	if *mode == "dial" {
		dial(&p2phttp.Host{StreamHost: h, ClientPeerIDAuth: &httpauth.ClientPeerIDAuth{PrivKey: proof, TokenTTL: time.Hour}})
		return
	}
	label := must(peer.ToCid(h.ID()).StringOfBase(multibase.Base36))
	known := strings.Split(*names, ",")
	valid := func(name string) bool { return slices.Contains(known, name) || name == h.ID().String() || name == label }
	ttl := time.Duration(*token) * time.Second
	s := &p2phttp.Host{StreamHost: h, ListenAddrs: web}
	if len(web) > 0 {
		s.TLSConfig = &tls.Config{Certificates: []tls.Certificate{must(tls.LoadX509KeyPair(*tlsCert, *tlsKey))}}
		// Our handlers see to the login themselves. Host.ServerPeerIDAuth answers a request without one before any handler has seen it.
	}
	onWeb := &httpauth.ServerPeerIDAuth{PrivKey: proof, TokenTTL: ttl, ValidHostnameFn: valid}
	onStream := &httpauth.ServerPeerIDAuth{PrivKey: proof, TokenTTL: ttl, NoTLS: true, ValidHostnameFn: valid}
	s.SetHTTPHandler("/interop/http/1.0.0", serve(func(r *http.Request) string { return p2phttp.ClientPeerID(r).String() }))
	s.SetHTTPHandler("/interop/private/1.0.0", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		auth := onStream
		if r.TLS != nil {
			auth = onWeb
		}
		auth.ServeHTTPWithNextHandler(w, r, func(p peer.ID, w http.ResponseWriter, r *http.Request) {
			serve(func(*http.Request) string { return p.String() }).ServeHTTP(w, r)
		})
	}))
	go func() { must(0, s.Serve()) }()
	time.Sleep(300 * time.Millisecond)
	for _, a := range s.Addrs() {
		say("listening", map[string]any{"peer": h.ID().String(), "addr": a.String() + "/p2p/" + h.ID().String()})
	}
	time.Sleep(time.Duration(*timeout) * time.Second)
}

func dial(c *p2phttp.Host) {
	ctx, cancel := context.WithTimeout(context.Background(), time.Duration(*timeout)*time.Second)
	defer cancel()
	c.DefaultClientRoundTripper = http.DefaultTransport.(*http.Transport).Clone()
	if *tlsCA != "" {
		roots := x509.NewCertPool()
		roots.AppendCertsFromPEM(must(os.ReadFile(*tlsCA)))
		c.DefaultClientRoundTripper.TLSClientConfig = &tls.Config{RootCAs: roots}
	}
	var rt http.RoundTripper = c.DefaultClientRoundTripper
	base, who := *target, ""
	if !strings.HasPrefix(*target, "https:") {
		info := must(peer.AddrInfoFromString(*target))
		// The usual answer to a new peer is to ask who it is, and that takes a moment.
		c.StreamHost.Connect(network.WithAllowLimitedConn(ctx, "interop"), *info)
		rt = must(c.NewConstrainedRoundTripper(*info))
		base, who = "", must(peer.ToCid(info.ID).StringOfBase(multibase.Base36))
	}
	if *find != "" {
		if base != "" {
			u := must(url.Parse(base))
			rt = must(c.NewConstrainedRoundTripper(peer.AddrInfo{Addrs: []ma.Multiaddr{ma.StringCast("/dns4/" + u.Hostname() + "/tcp/" + u.Port() + "/https")}}))
			base = ""
		}
		rt = must(c.NamespaceRoundTripper(rt, protocol.ID(*find), ""))
	}
	client := &http.Client{Transport: rt}
	for i := range *count {
		if i > 0 {
			time.Sleep(time.Duration(*pause) * time.Millisecond)
		}
		var r io.Reader
		switch *body {
		case "whole", "sized":
			d, _ := io.ReadAll(&filler{n: *size})
			r = bytes.NewReader(d)
		case "pieces":
			r = io.MultiReader(&filler{n: *size})
		}
		req := must(http.NewRequestWithContext(ctx, *method, base+*path, r))
		if r == nil {
			// The login wants it even where there is no body.
			req.GetBody = func() (io.ReadCloser, error) { return http.NoBody, nil }
		}
		if *body == "pieces" {
			req.GetBody = func() (io.ReadCloser, error) { return io.NopCloser(&filler{n: *size}), nil }
		}
		if *host != "" {
			req.Host = *host
		}
		start := time.Now()
		var resp *http.Response
		var err error
		server := peer.ID("")
		if *login != "0" {
			if req.Host == "" {
				req.Host = who
			}
			server, resp, err = c.ClientPeerIDAuth.AuthenticatedDo(client, req)
		} else {
			resp, err = client.Do(req)
			if err == nil {
				server = p2phttp.ServerPeerID(resp)
			}
		}
		if err != nil {
			say("error", map[string]any{"message": err.Error()})
			os.Exit(1)
		}
		one := make([]byte, 1)
		k, err := io.ReadFull(resp.Body, one)
		first := time.Since(start)
		var rest []byte
		if err == nil {
			rest, err = io.ReadAll(resp.Body)
		} else if err == io.EOF {
			err = nil
		}
		resp.Body.Close()
		if err != nil {
			say("error", map[string]any{"message": err.Error(), "bytes": k + len(rest)})
			os.Exit(1)
		}
		d := append(one[:k], rest...)
		h := sha256.Sum256(d)
		f := map[string]any{"status": resp.StatusCode, "server": server.String(), "type": resp.Header.Get("Content-Type"), "location": resp.Header.Get("Location"), "bytes": len(d), "sha256": hex.EncodeToString(h[:]), "first_ms": first.Milliseconds(), "all_ms": time.Since(start).Milliseconds()}
		if len(d) <= 300 {
			f["text"] = string(d)
		}
		say("http", f)
	}
	say("done", map[string]any{})
}
