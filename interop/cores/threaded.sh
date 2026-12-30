#!/bin/bash
# threaded.sh DIR [PACKAGE...]: the test suites with threads on. Copies the packages to DIR and has every test there that provides
# sockets or engines provide threads around them as well, and changes nothing else.
set -eu
to=$1; shift
here=$(cd "$(dirname "$0")/../.." && pwd)
mkdir -p "$to"
tar -C "$here" --exclude=.git --exclude=node_modules --exclude=.blood -cf - pkg workspace.blood package.lock | tar -C "$to" -xf -
cd "$to"
sed -i -E '/Threaded/! { /^ *provide \{.*(HostSockets|SockCalls\.Unknown|NearPeers|FarPeers)/ s/ \} \{$/, SockCalls.Threaded(4), std.tasks.PoolTasks } {/ }' pkg/swarm/*_tests.blood
sed -i -E '/Threaded/! { /^ *provide \{.*QuicEngines\(\)/ s/ \} \{$/, QuicThreads(4), std.tasks.PoolTasks } {/; /^ *provide \{.*HostSockets/ s/ \} \{$/, p2p.swarm.SockCalls.Threaded(4) } {/ }' pkg/engines/*_tests.blood
# The threads send through sockets, so they need a network even where a test has none.
sed -i -E '/QuicThreads\(4\)/ { /std\.sys\.Net/! s/provide \{ /provide { std.sys.Net.Live, / }' pkg/engines/*_tests.blood
grep -c "PoolTasks" pkg/swarm/*_tests.blood pkg/engines/*_tests.blood | grep -v ":0"
for p in "$@"; do blood test "pkg/$p" --timeout=400 --all-reaching; done
