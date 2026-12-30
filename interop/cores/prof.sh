#!/bin/bash
# prof.sh STACK JOB CPUS SERVER...: where the time of a server goes while load.py runs JOB. CALLERS=SYMBOL shows who calls that.
stack=$1 job=$2 cpus=$3; shift 3
cd /tmp || exit 1
for s; do
  data=$(mktemp -d)/perf.data
  sudo -u peer env -i PATH=/usr/bin:/bin python3 /srv/interop/cores/load.py --loader "${LOADER:-rust}" --rounds 1 --seconds 5 --cpus "$cpus" --servers "$s" --stack "$stack" --jobs "$job" > /tmp/prof.out 2>&1 &
  sleep "${WAIT:-5.5}"
  pid=$(pgrep -nu peer -f -- '--mode listen')
  sudo perf record -q -F 1500 -g -p "$pid" -o "$data" -- sleep 2 > /dev/null 2>&1
  wait
  tail -1 /tmp/prof.out | cut -c1-130
  # The thread that has the loop, by itself
  [ -n "${MAIN:-}" ] && only="--tid $pid"
  sudo perf report --percentage relative ${only:-} -i "$data" --no-children -g none --sort sym 2>/dev/null | grep -v '^#' | grep -v '^$' | head -"${TOP:-28}" | cut -c1-120
  echo "-- with callees"
  sudo perf report --percentage relative ${only:-} -i "$data" --children -g none --sort sym 2>/dev/null | grep -v '^#' | grep -v '^$' | head -"${ALLTOP:-45}" | cut -c1-120
  [ -n "${CALLERS:-}" ] && sudo perf report -i "$data" --no-children -G --sort sym --symbol-filter "$CALLERS" 2>/dev/null | grep -v '^#' | grep -v '^$' | head -60 | cut -c1-120
done
