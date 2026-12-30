#!/bin/sh
# The trials of run.sh over a bad network, in the VM only and with sudo: two namespaces joined by a cable
# that loses and reorders datagrams and delays them 50 ms each way.
#   lossy.sh LOSS_PERCENT TIMES WHICH...     WHICH as in run.sh, without js
set -u
web=${WEB:-/tmp/webpeer} go=${GO:-/srv/interop/wt/go/gopeer} as=${AS:-peer}
loss=$1 times=$2; shift 2
a=wtnat-a$$ b=wtnat-b$$
cleanup() { sudo ip netns pids $a 2>/dev/null | xargs -r sudo kill 2>/dev/null; sudo ip netns del $a 2>/dev/null; sudo ip netns del $b 2>/dev/null; }
trap cleanup EXIT
trap 'exit 1' INT TERM
sudo ip netns add $a && sudo ip netns add $b || exit 1
sudo ip link add wtnat-0 netns $a type veth peer name wtnat-1 netns $b || exit 1
for x in "$a wtnat-0 10.77.0.1" "$b wtnat-1 10.77.0.2"; do
  n=${x%% *}; r=${x#* }; d=${r%% *}; ip=${r#* }
  sudo ip -n $n addr add $ip/24 dev $d; sudo ip -n $n link set $d up; sudo ip -n $n link set lo up
  # The jitter puts about every datagram of a burst out of order.
  sudo ip netns exec $n tc qdisc add dev $d root netem limit 20000 delay 50ms 5ms loss $loss%
done
in_a="sudo ip netns exec $a sudo -u $as" in_b="sudo ip netns exec $b sudo -u $as"
for which; do
  ok=0
  for i in $(seq "$times"); do
    log=$(mktemp) out=$(mktemp)
    case $which in
      *-blood) $in_a "$web" listen 10.77.0.1:4001 1 200 > "$log" 2>&1 & ;;
      *) $in_a "$go" listen 10.77.0.1 4001 200 > "$log" 2>&1 & ;;
    esac
    sleep 1.5
    addr=$(sed -n 's/^listening \(.*webtransport.*\)/\1/p' "$log")
    case $which in
      blood-*) $in_b "$web" dial "$addr" 2 50 5000000 local=10.77.0.2 time=180 ;;
      *) $in_b env TIME=180 "$go" dial "$addr" 50 5000000 ;;
    esac > "$out" 2>&1
    if grep -q '^done' "$out"; then ok=$((ok+1)); else echo "--- $which $i failed"; cat "$out" "$log"; fi
    sed -n 's/.*sent.* ms[= ]\([0-9]*\)/\1/p' "$out" | sed "s/^/$which loss=$loss echo_ms=/"
    sudo ip netns pids $a | xargs -r sudo kill
    sleep 0.5
  done
  echo "$which loss=$loss $ok/$times"
done
sudo ip netns exec $b tc -s qdisc show dev wtnat-1 | grep -i "sent\|dropped"
