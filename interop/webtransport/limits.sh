#!/bin/sh
# Trials with peers that allow little, in the VM only. LIMITED is go/main.go built against a copy of
# go-libp2p that takes its limits from the environment: Q_CONN, Q_STREAM and Q_STREAMS for QUIC, WT_DATA and
# WT_STREAMS for the session. The latter must not count, as we set none: see pkg/h3/README.md.
set -u
web=${WEB:-/tmp/webpeer} go=${LIMITED:-/srv/interop/wt/go-limited/gopeer}
port=$((40000 + $$ % 20000))
trial() { # NAME LISTENER DIALER, each `blood OPTIONS` or `go VARIABLES`
  name=$1 log=$(mktemp) out=$(mktemp); port=$((port + 1))
  case $2 in
    go*) env ${2#go} "$go" listen 127.0.0.1 $port 50 > "$log" 2>&1 & ;;
    *) "$web" listen 127.0.0.1:$port 1 50 ${2#blood} > "$log" 2>&1 & ;;
  esac
  pid=$!; sleep 1
  addr=$(sed -n 's/^listening \(.*webtransport.*\)/\1/p' "$log")
  case $3 in
    go*) env TIME=40 ${3#go} "$go" dial "$addr" 100 2000000 ;;
    *) "$web" dial "$addr" 2 100 2000000 time=40 ${3#blood} ;;
  esac > "$out" 2>&1
  kill $pid
  if grep -q '^done' "$out"; then echo "ok      $name"; else echo "FAILED  $name"; tail -4 "$out"; grep -v ^listening "$log" | tail -4; fi
}
work="pile=20 many=200"
trial "session data 50 kB, writer dials" "go WT_DATA=50000" "blood $work"
trial "session data 50 kB, stream window 16 kB" "go WT_DATA=50000 Q_STREAM=16384" "blood $work"
trial "session data 50 kB, stream window 4 kB" "go WT_DATA=50000 Q_STREAM=4096" "blood $work"
trial "session streams 5" "go WT_STREAMS=5" "blood $work"
trial "session data 50 kB and streams 5" "go WT_DATA=50000 WT_STREAMS=5 Q_STREAM=16384" "blood $work"
trial "session data 50 kB, writer listens" "blood" "go WT_DATA=50000 Q_STREAM=16384"
trial "QUIC stream window 16 kB, go listens" "go Q_STREAM=16384" "blood $work"
trial "QUIC connection window 32 kB, go listens" "go Q_CONN=32768" "blood many=200"
trial "QUIC streams 5, go listens" "go Q_STREAMS=5" "blood $work"
trial "QUIC stream window 16 kB, go dials" "blood" "go Q_STREAM=16384"
trial "QUIC connection window 32 kB, go dials" "blood" "go Q_CONN=32768"
trial "Blood allows 16 kB a stream" "blood swindow=16384" "blood $work"
trial "Blood allows 32 kB in all" "blood window=32768" "blood many=200"
trial "Blood allows 5 streams" "blood streams=5" "blood $work"
trial "Blood allows 16 kB a stream, 32 kB in all, 5 streams; go dials" "blood swindow=16384 window=32768 streams=5" "go"
