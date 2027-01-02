#!/bin/sh
# congestion.sh PEERD: the measurements behind "CUBIC or BBR" in pkg/swarm/README.md, with congestion.py. An hour, as root, and nothing
# else may run. Build go and rust first (interop/build).
set -eu
cd "$(dirname "$0")"
export PEERS="b=$(realpath "$1")"
m() { echo "## $*"; python3 congestion.py "$@" | sed -n '/^|/p'; }
# Random loss on a line without a limit. CUBIC takes long there, so it gets less to send; its speed hardly depends on that.
m 5 20,0,0,0/20,0.1,0,0/20,1,0,0/20,3,0,0/100,1,0,0 upload:10000000,download:10000000 b=cubic b=bbr
m 5 20,0,0,0/20,0.1,0,0/20,1,0,0/20,3,0,0/100,1,0,0 upload:100000000,download:100000000 b=bbr
# Other receivers
m 5 20,1,0,0 upload:10000000,download:10000000 b=cubic:go b=bbr:go b=cubic:rust b=bbr:rust
m 5 20,1,0,0 upload:100000000,download:100000000 b=bbr:go b=bbr:rust
# A line that is full, without loss: the queue, and both at once
m 5 20,0,100mbit,50/20,0,100mbit,200/20,0,100mbit,1000/50,0,20mbit,200 upload:30000000,pair:30000000 b=cubic b=bbr b=bbr+b=cubic b=cubic+b=cubic
m 5 20,1,100mbit,200 upload:10000000,pair:10000000 b=cubic b=bbr b=bbr+b=cubic
