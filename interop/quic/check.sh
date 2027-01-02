#!/bin/sh
# check.sh: the QUIC shim under the sanitizers, against the model of a peer in ack_gap_fuzz.c, in sim.c and in handshake.c, and with several
# threads in resume_threads.c. Two minutes.
# Linux with the libraries of interop/setup/native. `tools/ci shim` runs it.
set -eu
cd "$(dirname "$0")"
out=$(mktemp -d)
build() {
    ${CC:-cc} -std=gnu11 -g -O1 -fsanitize="${3:-address,undefined}" -fno-sanitize-recover=undefined -I/usr/local/include -DSHIM='"../../pkg/quic/p2p_quic_shim.c"' "$1" -o "$2" \
        -L/usr/local/lib -Wl,-rpath,/usr/local/lib -lngtcp2_crypto_ossl -lngtcp2 -lssl -lcrypto -lm
}
build ../webtransport/ack_gap_fuzz.c "$out/fuzz"
build sim.c "$out/sim"
build handshake.c "$out/handshake"
"$out/fuzz" 3000 1
"$out/fuzz" 3000 2

# Sessions that are resumed, and that were changed on the way
for how in 1 bad; do
    ONLY=1 "$out/handshake" 3000 "resume=$how" > "$out/said" || { tail -3 "$out/said"; exit 1; }
    grep resumed "$out/said"
done

# Connections on several threads, which share tickets. The thread sanitizer sees into the shim and ngtcp2, but not how OpenSSL, which isn't
# built for it, keeps its threads apart. Without a fixed layout of memory it doesn't start on every kernel.
build resume_threads.c "$out/threads"
"$out/threads" 200
build resume_threads.c "$out/threads" thread
printf 'called_from_lib:libcrypto.so\ncalled_from_lib:libssl.so\n' > "$out/hushed"
TSAN_OPTIONS="suppressions=$out/hushed" setarch -R "$out/threads" 200 > "$out/said" 2>&1 || { cat "$out/said"; exit 1; }
cat "$out/said"

# Loses batches on a path so short that all hangs on the acknowledgements. No pause may be longer than a few probes take.
sim() {
    echo "sim $*"
    "$out/sim" "$@" > "$out/said" || { tail -3 "$out/said"; exit 1; }
    awk -F'pause=' '/pause=/ { split($2, a, " "); if (a[1] > most) most = a[1]; n++ }
        END { printf "  %d runs, longest pause %.1f ms\n", n, most; exit !(n > 0 && most < 500) }' "$out/said" || exit 1
}
sim 0.3 0 0.3 20000000 60-80 forget=1 check=1 burst=20 train=400
sim 0.3 0.1 0.3 20000000 1-20 forget=1 check=1 burst=20 train=200
sim 20 4 1 2000000 1-10 forget=1 check=1 both=1 dup=1 bad=1 keys=50 nat=300
sim 20 4 1 2000000 1-10 check=1 both=1 dup=1 bad=1 keys=50 nat=300

# BBR is there to leave the queue of a line nearly empty. Without its own pace a whole window would stand in it, here 50 ms.
echo "BBR's queue"
"$out/sim" 50 0 0 20000000 1-3 rate=2500 queue=200 cc=2 > "$out/said" || { tail -3 "$out/said"; exit 1; }
awk -F'wait=' '/wait=/ { if ($2 > most) most = $2; n++ } END { printf "  %d runs, %.1f ms in the queue at most\n", n, most; exit !(n > 0 && most < 20) }' "$out/said"
echo ok
