#!/bin/sh
# Makes the network namespace `soak`: a machine that has the addresses 45.0.0.0 to 52.255.255.255 all to itself and no
# way out. Peers there can each have an address of their own that looks public. Run it as root, once.
set -eu
ip netns add soak
ip -n soak link set lo up
for i in 45 46 47 48 49 50 51 52; do ip -n soak route add local $i.0.0.0/8 dev lo; done
# js tells nobody about a public address that no other peer has confirmed, so go, rust and js listen here.
ip -n soak route add local 10.9.0.0/16 dev lo
