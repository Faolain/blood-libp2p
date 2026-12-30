#!/bin/bash
# slowline.mjs with its caller behind a slow link: RATE DELAY LOSS OUTAGE QUEUE, each way. OUTAGE is how many seconds of every 15 nothing passes, QUEUE how many packets wait. As root, from the workspace root; the browsers run as SUDO_USER.
set -u
rate=${1:-1500kbit} delay=${2:-70ms} loss=${3:-0.5%} outage=${4:-0} queue=${5:-200}
a=near$$ b=far$$ dir=$(sudo -u "$SUDO_USER" mktemp -d)
# Both ends in namespaces of their own: a new link outside would tell every browser there that the network has changed.
ip netns add $a
ip netns add $b
ip -n $a link add line type veth peer name line netns $b
ip -n $a addr add 10.77.0.1/24 dev line
ip -n $b addr add 10.77.0.2/24 dev line
for n in $a $b; do
  ip -n $n link set lo up
  ip -n $n link set line up
  ip netns exec $n tc qdisc add dev line root netem delay $delay loss $loss rate $rate limit $queue
done
ip -n $a route add default via 10.77.0.2
ip -n $b route add default via 10.77.0.1
# Until IPv6 has its addresses, Chrome would see the network change.
sleep 4
half() { local n=$1; shift; ip netns exec $n sudo -u "$SUDO_USER" env HOME="$(getent passwd "$SUDO_USER" | cut -d: -f6)" RUNS="${RUNS:-1}" PAIRS="${PAIRS:-ours-ours,ours-js,js-ours,js-js}" node web/test/slowline.mjs "$@"; }
half $a called "$dir" 10.77.0.1 &
called=$!
if [ "$outage" != 0 ]; then
  (while ip netns exec $a true 2> /dev/null; do
    sleep $((15 - outage))
    for l in 100% "$loss"; do
      for n in $a $b; do ip netns exec $n tc qdisc change dev line root netem delay $delay loss $l rate $rate limit $queue 2> /dev/null; done
      [ "$l" = 100% ] && sleep "$outage"
    done
  done) &
fi
half $b caller "$dir"
result=$?
sudo -u "$SUDO_USER" touch "$dir/stop"
wait $called
ip netns del $a
ip netns del $b
exit $result
