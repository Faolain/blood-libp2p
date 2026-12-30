#!/bin/sh
# Runs inside the boat VM, where tools/iso-remote copies it before each run.
#   iso-run.sh AGENT VERB pkg/NAME... [-- extra blood args]
set -eu
agent=$1 verb=$2; shift 2
cd "$HOME/iso/$agent"
exec 9>"$HOME/iso/$agent.lock"
flock 9
export PATH="$HOME/.blood/bin:$PATH" BLOOD_JOBS="${BLOOD_JOBS:-2}"
targets=''
while [ $# -gt 0 ]; do
  [ "$1" = -- ] && { shift; break; }
  targets="$targets ${1%/}"; shift
done
sum=$(cat workspace.blood pkg/*/package.blood | cksum)
if [ ! -f package.lock ] || [ "$sum" != "$(cat .locksum 2>/dev/null)" ]; then
  blood pkg lock >&2
  printf '%s' "$sum" > .locksum
fi
# shellcheck disable=SC2086
blood "$verb" $targets "$@"
