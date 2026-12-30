#!/bin/sh
# Datagrams between Blood, go (webtransport-go and quic-go below go-libp2p), Chrome and Firefox (below js-libp2p), over
# loopback, in the VM only. Both sides ask and answer, with a stream of 50 MB (browsers 5 MB) at the same time.
#   run.sh [WHICH...]     blood-blood blood-go go-blood go-go (each over QUIC and WebTransport), chrome-blood chrome-go
#                         firefox-blood firefox-go, off (Blood with datagrams turned off)
# DG is `p2p.dgpeer`, built from main.blood and package.blood here in pkg/dgpeer of a workspace; DGGO is go/main.go, with
# the go.mod of interop/peers/go; JS is ../js after its build.sh, beside its serve.js.
set -u
dg=${DG:-/srv/interop/wt/bin/dgpeer-new} go=${DGGO:-/srv/interop/wt/go-dg/dggo} js=${JS:-$(dirname "$0")/../js}
firefox=${FIREFOX:-/srv/interop/wt/firefox/firefox}
unset FIREFOX
d=$(mktemp -d) pid=
trap '[ -z "$pid" ] || kill $pid 2>/dev/null' EXIT
listen() { # blood|go ADDRESS OPTIONS-OF-BLOOD
  : > $d/l
  case $1 in
    blood) "$dg" listen "$2" 1 100 ask=1 secs=3 rate=1000 $3 > $d/l 2>&1 & ;;
    go) ASK=1 SECS=3 RATE=1000 "$go" listen "$2" 100 > $d/l 2>&1 & ;;
  esac
  pid=$!
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    addr=$(sed -n 's/^listening //p' $d/l | tail -1)
    [ -n "$addr" ] && return
    sleep 0.5
  done
}
dial() { # blood|go|chrome|firefox OPTIONS-OF-BLOOD
  case $1 in
    blood) "$dg" dial "$addr" 2 sizes=1 secs=4 rate=5000 size=1000 stream=50000000 $2 ;;
    go) SIZES=1 SECS=4 RATE=5000 SIZE=1000 STREAM=50000000 "$go" dial "$addr" ;;
    chrome) (cd "$js" && PAGE=datagrams.bundle.js ${NODE:-node} serve.js "$addr" 5 1000) ;;
    firefox) (cd "$js" && FIREFOX=$firefox PAGE=datagrams.bundle.js ${NODE:-node} serve.js "$addr" 5 1000) ;;
  esac
}
trial() { # DIALER LISTENER ADDRESS [OPTIONS OF THE DIALER] [OF THE LISTENER]
  echo "=== $1 -> $2 $3 ${4:-}${5:+ listener $5}"
  listen $2 "$3" "${5:-}"
  dial $1 "${4:-}"
  sleep 0.5; kill $pid; pid=
  grep -v ^listening $d/l | sed 's/^/    listener: /'
}
quic=/ip4/127.0.0.1/udp/0/quic-v1
[ $# -gt 0 ] || set -- blood-blood blood-go go-blood go-go chrome-blood chrome-go firefox-blood firefox-go off
for which; do
  case $which in
    off)
      trial blood blood $quic off=1
      trial go blood $quic "" off=1
      for x in blood go chrome firefox; do trial $x blood $quic/webtransport "" off=1; done ;;
    chrome-* | firefox-*) trial ${which%-*} ${which#*-} $quic/webtransport ;;
    *) for t in "" /webtransport; do trial ${which%-*} ${which#*-} $quic$t; done ;;
  esac
done
