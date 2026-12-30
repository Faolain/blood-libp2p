#!/bin/bash
# all.sh NAME SERVERS CPUS [STACKS] [JOBS]: the jobs of load.py that show where more CPUs help, as user `peer` in the VM.
# Results go to /srv/interop/cores/NAME-STACK.json and to stdout.
set -u
here=$(cd "$(dirname "$0")" && pwd)
sudo mkdir -p /srv/interop/cores
sudo cp "$here/load.py" /srv/interop/cores/
sudo chown -R peer /srv/interop/cores
cd /tmp || exit 1
jobs=${5:-upload:1,upload:10,upload:100,download:1,download:10,download:100,connect:32,reqres:64:1:1024}
for s in ${4:-tcp/noise quic/tls}; do
  sudo -u peer env -i PATH=/usr/bin:/bin python3 /srv/interop/cores/load.py --rounds "${ROUNDS:-2}" --seconds "${SECONDS_EACH:-2}" --steal "${STEAL:-99}" --cpus "$3" \
    --servers "$2" --loader "${LOADER:-rust}" --stack "$s" --jobs "$jobs" --out "/srv/interop/cores/$1-${s/\//-}.json"
done
