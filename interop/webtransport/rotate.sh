#!/bin/sh
# A listener changes its certificate while connections are open, in the VM only. Before the change go and
# Blood connect and go on pinging. After it all dial the address from before, and the one from after.
set -u
web=${WEB:-/tmp/webpeer} go=${GO:-/srv/interop/wt/go/gopeer}
port=$((40000 + $$ % 20000)) d=$(mktemp -d)
"$web" listen 127.0.0.1:$port 1 60 rotate=5 > $d/l 2>&1 & pid=$!
trap 'kill $pid 2>/dev/null' EXIT
while ! grep -qs ^listening $d/l; do sleep 0.2; done
old=$(sed -n 's/^listening //p' $d/l)
(EVERY=100 "$go" dial "$old" 100 1000000 > $d/go-stays 2>&1) &
("$web" dial "$old" 2 100 1000000 every=100 > $d/blood-stays 2>&1) &
while ! grep -q ^rotated $d/l; do sleep 0.2; done
new=$(sed -n 's/^rotated //p' $d/l)
[ "$old" != "$new" ] || echo "FAILED  the address did not change"
for w in old new; do
  eval addr=\$$w
  "$go" dial "$addr" 10 1000 > $d/go-$w 2>&1
  "$web" dial "$addr" 3 10 1000 > $d/blood-$w 2>&1
  (cd "$(dirname "$0")/js" && ${NODE:-node} serve.js "$addr" 10 1000) > $d/js-$w 2>&1
done
wait %2 %3 2>/dev/null; sleep 6
for f in go-stays blood-stays go-old go-new blood-old blood-new js-old js-new; do
  if grep -q ^done $d/$f; then echo "ok      $f"; else echo "FAILED  $f"; cat $d/$f; fi
done
echo "$old" | tr / '\n' | grep ^uEi; echo --; echo "$new" | tr / '\n' | grep ^uEi
