#!/bin/sh
# The WebTransport trials, in the VM only. WEB and GO are the programs built from this directory:
# `p2p.webpeer` (copy the .blood files to pkg/webpeer of a workspace, and pkg/engines/hub.blood with
# the namespace p2p.webpeer) and
# go/main.go (with the go.mod of interop/peers/go). js/ needs a bundle, see js/build.sh, and Chrome, or a Firefox
# that FIREFOX names.
#   run.sh blood-blood | go-blood | blood-go | js-blood | js-go
# The dialer pings 1000 times, echoes 5 MB, sees a reset and resets a stream itself.
# Beside it: lossy.sh (a bad network), limits.sh (peers that allow little), rotate.sh (certificates that
# change).
set -eu
web=${WEB:-/tmp/webpeer} go=${GO:-/srv/interop/wt/go/gopeer}
log=$(mktemp)
port=$((20000 + $$ % 20000))
case $1 in
  *-blood) "$web" listen 127.0.0.1:$port 1 60 > "$log" 2>&1 & ;;
  *) "$go" listen 127.0.0.1 $port 60 > "$log" 2>&1 & ;;
esac
server=$!
trap 'kill $server 2>/dev/null; echo "--- listener"; cat "$log"' EXIT
for _ in 1 2 3 4 5 6 7 8 9 10; do
  addr=$(sed -n 's/^listening \(.*webtransport.*\)/\1/p' "$log")
  [ -n "$addr" ] && break
  sleep 0.5
done
case $1 in
  js-*) (cd "$(dirname "$0")/js" && ${NODE:-node} serve.js "$addr" 100 ${SIZE:-1000000}) ;;
  blood-*) "$web" dial "$addr" 2 1000 5000000 ;;
  *) "$go" dial "$addr" 1000 5000000 ;;
esac
sleep 0.5
