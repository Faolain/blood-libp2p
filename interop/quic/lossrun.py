#!/usr/bin/env python3
"""lossrun.py PORT OUT RTT_MS JITTER_MS LOSS_PCT BURST BYTES SEEDS WHO...  WHO = SENDER or SENDER:RECEIVER (go, tcp-cubic, tcp-reno or a peerd-NAME in $LOSS_DIR, /tmp/loss if not set, beside the relay)
One line per run. Env JOBS (parallel), RATE kB/s, QUEUE packets, LOG=dir for window logs, BENCH=download, ORDER=1 for jitter without reordering."""
import subprocess as sp, sys, os, json, re, time, threading, queue
port0, out, rtt, jit, loss, burst, size, seeds, *who = sys.argv[1:]
port0 = int(port0); jobs = queue.Queue(); lock = threading.Lock(); L = os.environ.get("LOG"); D = os.environ.get("LOSS_DIR", "/tmp/loss")
BIN = lambda n: "/srv/interop/ws/interop/peers/go/bin/peer" if n == "go" else f"{D}/peerd-{n}"
def one(slot, w, seed):
    s, _, r = w.partition(":"); r = r or "q0"; lp = port0 + slot * 2; rp = lp + 1; tag = f"{w.replace(':','_')}-{rtt}-{jit}-{loss}-{burst}-{seed}"
    lf = f"{D}/run/l{lp}"; f = open(lf, "w")
    srv = sp.Popen([BIN(r), "--mode", "listen", "--do", "perf", "--transport", "quic", "--seed", "01"*32, "--listen", f"/ip4/127.0.0.1/udp/{lp}/quic-v1", "--timeout", "290"], stdout=f, stderr=f)
    pid = None
    for _ in range(100):
        time.sleep(0.05); m = re.search(r'12D3Koo\w+', open(lf).read())
        if m: pid = m[0]; break
    rel = sp.Popen([D + "/relay", str(rp), str(lp), str(int(float(rtt)*500)), str(int(float(jit)*1000)), str(int(float(loss)*10000)), burst, seed, *([os.environ["RATE"], os.environ["QUEUE"]] if "RATE" in os.environ else [])], stderr=sp.PIPE, text=True)
    time.sleep(0.1); env = dict(os.environ)
    if L: os.makedirs(f"{L}/{tag}", exist_ok=True); env.update(QLOGDIR=f"{L}/{tag}", BQ_LOG=f"{L}/{tag}/cwnd")
    p = sp.run([BIN(s), "--mode", "dial", "--do", "perf", "--transport", "quic", "--seed", "02"*32, "--peer", f"/ip4/127.0.0.1/udp/{rp}/quic-v1/p2p/{pid}", "--bench", os.environ.get("BENCH", "upload"), "--bytes", size, "--timeout", "280"], capture_output=True, text=True, env=env)
    secs = "error"
    for x in p.stdout.splitlines():
        try: e = json.loads(x)
        except Exception: continue
        if e.get("event") == "perf": secs = f"{float(e['seconds']):.3f}"
    rel.terminate(); st = rel.communicate()[1].strip().split(); srv.terminate(); srv.wait()
    with lock:
        line = f"{w}{'/down' if 'BENCH' in os.environ else ''} rtt={rtt} jit={jit}{'o' if 'ORDER' in os.environ else ''} loss={loss} burst={burst} size={size} seed={seed} s={secs} sent={st[2]} lost={st[4]} over={st[6]} bytes={st[8]}"
        open(out, "a").write(line + "\n")
        if secs == "error": open(out + ".err", "a").write(line + p.stdout[-300:] + p.stderr[-300:] + "\n")
def work(slot):
    while True:
        try: j = jobs.get_nowait()
        except queue.Empty: return
        one(slot, *j)
a, _, b = seeds.partition("-")
for sd in range(int(a), int(b or a) + 1):
    for w in who: jobs.put((w, str(sd)))
os.makedirs(D + "/run", exist_ok=True)
ts = [threading.Thread(target=work, args=(i,)) for i in range(int(os.environ.get("JOBS", "8")))]
[t.start() for t in ts]; [t.join() for t in ts]
