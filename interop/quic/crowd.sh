#!/bin/bash
# crowd.sh ROUNDS CONNECTIONS BENCH STREAMS BYTES BIN...: many dialers against one listener, builds by turns. One line per run: wall seconds
# from the first dialer's start to the last one's end, and the listener's CPU seconds and peak memory.
set -u
rounds=$1 conns=$2 bench=$3 streams=$4 bytes=$5; shift 5
tick=$(getconf CLK_TCK)
for r in $(seq "$rounds"); do
  for bin; do
    d=$(mktemp -d /tmp/crowd.XXXXXX)
    taskset -c 2,3 "$bin" --mode listen --do perf --transport quic --seed "$(printf '01%.0s' $(seq 32))" --listen /ip4/127.0.0.1/udp/0/quic-v1 --timeout 100 > "$d/l" 2>&1 &
    l=$!
    a=
    for _ in $(seq 50); do a=$(grep -o '/ip4/127.0.0.1/udp/[0-9]*/quic-v1/p2p/[A-Za-z0-9]*' "$d/l" | head -1); [ -n "$a" ] && break; sleep 0.1; done
    t0=$(date +%s.%N)
    p=()
    for i in $(seq "$conns"); do
      taskset -c 4-7 "$bin" --mode dial --do perf --transport quic --seed "$(printf '%064x' $((i + 1000)))" --peer "$a" --bench "$bench" --streams "$streams" --count 200 --bytes "$bytes" --timeout 80 > "$d/d$i" 2>&1 &
      p+=($!)
    done
    bad=0
    for x in "${p[@]}"; do wait "$x" || bad=$((bad + 1)); done
    t1=$(date +%s.%N)
    cpu=$(awk -v t="$tick" '{print ($14 + $15) / t}' "/proc/$l/stat")
    mem=$(awk '/VmHWM/ {print $2 / 1000}' "/proc/$l/status")
    echo "$(basename "$bin") $bench $conns: $(echo "$t1 - $t0" | bc) s, listener $cpu CPU s, $mem MB, $bad failed"
    kill "$l"; wait "$l" 2>/dev/null
  done
done
