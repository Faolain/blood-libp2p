#!/bin/sh
# Datagrams over a bad or narrow network, in the VM only and with sudo: two namespaces joined by a cable.
#   bad.sh "NETEM" DIALER LISTENER quic|web OPTIONS...
# NETEM is what `tc ... netem` takes for each direction, such as "delay 20ms 5ms loss 5%" or "delay 10ms rate 50mbit";
# DIALER and LISTENER are blood or go; OPTIONS go to a dialer of Blood's (secs=, rate=, size=, stream=), and to one of
# go's as SECS=, RATE=, SIZE=, STREAM=. OTHER=... goes to the listener in the same way.
set -u
dg=${DG:-/srv/interop/wt/bin/dgpeer-new} go=${DGGO:-/srv/interop/wt/go-dg/dggo} as=${AS:-peer}
net=$1 dialer=$2 listener=$3 kind=$4; shift 4
a=dgnet-a$$ b=dgnet-b$$ d=$(mktemp -d)
cleanup() {
  for n in $a $b; do sudo ip netns pids $n 2>/dev/null | xargs -r sudo kill 2>/dev/null; done
  sudo ip netns del $a 2>/dev/null; sudo ip netns del $b 2>/dev/null
}
trap cleanup EXIT
trap 'exit 1' INT TERM
sudo ip netns add $a && sudo ip netns add $b || exit 1
sudo ip link add dg0 netns $a type veth peer name dg0 netns $b || exit 1
for x in "$a 10.231.0.1" "$b 10.231.0.2"; do
  n=${x% *}
  sudo ip -n $n addr add ${x#* }/24 dev dg0; sudo ip -n $n link set dg0 up; sudo ip -n $n link set lo up
  # Without this, whole trains count as one packet.
  sudo ip netns exec $n ethtool -K dg0 gso off tso off gro off >/dev/null 2>&1
  sudo ip netns exec $n tc qdisc add dev dg0 root netem limit ${QUEUE:-20000} $net || exit 1
done
at=/ip4/10.231.0.1/udp/4001/quic-v1; [ $kind = web ] && at=$at/webtransport
case $listener in
  blood) sudo ip netns exec $a sudo -u $as "$dg" listen $at 1 200 ${OTHER:-} > $d/l 2>&1 & ;;
  go) sudo ip netns exec $a sudo -u $as env ${OTHER:-} "$go" listen $at 200 > $d/l 2>&1 & ;;
esac
sleep 1.5
addr=$(sed -n 's/^listening //p' $d/l | tail -1)
echo "=== $net: $dialer -> $listener $kind $* ${OTHER:-}"
case $dialer in
  blood) sudo ip netns exec $b sudo -u $as "$dg" dial "$addr" 2 "$@" ;;
  go) sudo ip netns exec $b sudo -u $as env "$@" "$go" dial "$addr" ;;
esac
sleep 0.5
grep -v ^listening $d/l | sed 's/^/    listener: /'
