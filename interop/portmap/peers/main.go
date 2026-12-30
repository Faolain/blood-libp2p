// go-libp2p behind a home router, with NATPortMap: prints its addresses whenever they change.
package main

import (
	"fmt"
	"os"
	"os/signal"
	"sort"
	"strings"
	"syscall"
	"time"

	"github.com/libp2p/go-libp2p"
)

func main() {
	h, err := libp2p.New(libp2p.ListenAddrStrings(strings.Split(os.Args[1], ",")...), libp2p.NATPortMap())
	if err != nil { panic(err) }
	stop := make(chan os.Signal, 1)
	signal.Notify(stop, syscall.SIGTERM, syscall.SIGINT)
	start := time.Now()
	said := ""
	for {
		var all []string
		for _, a := range h.Addrs() { all = append(all, a.String()) }
		sort.Strings(all)
		now := strings.Join(all, " ")
		if now != said {
			fmt.Printf("%.1f %s %s\n", time.Since(start).Seconds(), h.ID(), now)
			said = now
		}
		select {
		case <-stop:
			h.Close()
			fmt.Println("closed")
			return
		case <-time.After(100 * time.Millisecond):
		}
	}
}
