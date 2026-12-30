until grep -q ALLDONE /tmp/loss/m5.log; do sleep 3; done
cd /tmp/lat; cp /tmp/loss/peerd-n6 /tmp/loss/peerd-q0 /tmp/loss/peerd-old /tmp/lat/
k=0
for q in 25 100 1000; do for w in "go:q0 go:go" "go:n6 go:go" "go:old go:go" "go:q0 go:go:tcp" "go:n6 go:go:tcp" "go:go go:go:tcp"; do k=$((k+1))
f=/tmp/loss/fair-q$q-$(echo $w | tr ': ' '--'); echo "$w" > $f.who
GOENV="QUIC_GO_DISABLE_GSO=true" CONC=1 python3 /tmp/loss/net4.py w$k 25 0 0 20mbit $q 10 20000000 quic upload $w > $f.out 2>&1 &
[ $((k % 3)) = 0 ] && wait; done; done; wait; echo ALLDONE
