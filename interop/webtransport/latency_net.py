#!/usr/bin/env python3
"""net.py ID DELAY_MS JITTER_MS LOSS_PCT RATE LIMIT TIMES BYTES TRANSPORT BENCH PAIR...   PAIR = listener:dialer
RATE e.g. 0 (none) or 100mbit. Prints one line per run. Env: GSO=1 keeps offload on, ENVB=... extra env for blood, CAP=file"""
import subprocess as sp, sys, os, json, time, signal, re
ident, delay, jitter, loss, rate, limit, times, size, transport, bench, *pairs = sys.argv[1:]
a, b = f"lat-a{ident}", f"lat-b{ident}"
def sh(c, check=True): return sp.run(c, shell=True, check=check, capture_output=True, text=True).stdout
BIN = {"go": "/srv/interop/ws/interop/peers/go/bin/peer"}
def binary(n): return BIN.get(n, f"/tmp/lat/peerd-{n}")
def end():
    for n in (a, b):
        pids = sh(f"sudo ip netns pids {n}", False).split()
        if pids: sh("sudo kill " + " ".join(pids), False)
    time.sleep(0.2)
    for n in (a, b): sh(f"sudo ip netns del {n}", False)
signal.signal(signal.SIGTERM, lambda *_: sys.exit(1))
try:
    sh(f"sudo ip netns add {a}; sudo ip netns add {b}")
    sh(f"sudo ip link add l0 netns {a} type veth peer name l1 netns {b}")
    for n, d, ip in ((a, "l0", "10.88.0.1"), (b, "l1", "10.88.0.2")):
        sh(f"sudo ip -n {n} addr add {ip}/24 dev {d}; sudo ip -n {n} link set {d} up; sudo ip -n {n} link set lo up")
        if not os.environ.get("GSO"): sh(f"sudo ip netns exec {n} ethtool -K {d} gso off tso off gro off tx-udp-segmentation off", False)
        j = f"{jitter}ms" if float(jitter) else ""
        r = f"rate {rate}" if rate != "0" else ""
        sh(f"sudo ip netns exec {n} tc qdisc add dev {d} root netem limit {limit} delay {delay}ms {j} loss {loss}% {r}")
    def stats():
        o = []
        for n, d in ((a, "l0"), (b, "l1")):
            t = sh(f"sudo ip netns exec {n} tc -s qdisc show dev {d}")
            o.append(int(re.search(r"dropped (\d+)", t)[1]))
        u = [int(sh(f"sudo ip netns exec {n} cat /proc/net/snmp | awk '/^Udp:/{{x=$6}} END{{print x}}'").strip() or 0) for n in (a, b)]
        return o + u
    env = os.environ.get("ENVB", "")
    default_transport = transport
    lock = __import__("threading").Lock()
    def one(pair, i, port, env):
        l, d, *t = pair.split(":")
        transport = t[0] if t else default_transport
        addr = f"/ip4/10.88.0.1/udp/{port}/quic-v1" if transport == "quic" else f"/ip4/10.88.0.1/tcp/{port}"
        el = env if l != "go" else ""; ed = env if d != "go" else ""
        log = f"/tmp/lat/run-{ident}-{l}-{d}-{i}-{port}"
        lf = open(log + ".l", "w")
        lp = sp.Popen(f"exec sudo ip netns exec {a} sudo -u user env {el} {binary(l)} --mode listen --do perf --transport {transport} --seed {'01'*32} --listen {addr} --timeout 150", shell=True, stdout=lf, stderr=lf)
        pid = None
        for _ in range(50):
            time.sleep(0.1)
            m = re.search(r'"addr":"([^"]*)"|"addrs":\["([^"]*)"', open(log + ".l").read())
            if m: pid = (m[1] or m[2]).split("/p2p/")[-1]; break
        s0 = stats()
        r = sp.run(f"sudo ip netns exec {b} sudo -u user env {ed} {binary(d)} --mode dial --do perf --transport {transport} --seed {'02'*32} --peer {addr}/p2p/{pid} --bench {bench} --bytes {size} --timeout 140", shell=True, capture_output=True, text=True)
        open(log + ".d", "w").write(r.stdout + r.stderr)
        secs = None
        for x in r.stdout.splitlines():
            try: e = json.loads(x)
            except Exception: continue
            if e.get("event") == "perf": secs = e["seconds"]
            if e.get("event") == "error": secs = "error " + str(e.get("message"))[:80]
        s1 = stats(); dd = [y - x for x, y in zip(s0, s1)]
        sh(f"sudo pkill -f -- '--listen {addr} '", False); lp.wait()
        with lock: print(f"{l}->{d} listener:dialer d={delay} j={jitter} loss={loss} rate={rate} {transport} {bench} s={secs} netdrop={dd[0]},{dd[1]} rcvbuf={dd[2]},{dd[3]}", flush=True)
    port = 4000 + __import__("zlib").crc32(ident.encode()) % 600 * 100
    if os.environ.get("CONC"):   # all pairs at once
        import threading
        for i in range(int(times)):
            ts = []
            for k, pair in enumerate(pairs):
                port += 1; ts.append(threading.Thread(target=one, args=(pair, i, port, env)))
            for t in ts: t.start()
            for t in ts: t.join()
    else:
        for pair in pairs:
            for i in range(int(times)): port += 1; one(pair, i, port, env)
finally:
    end()
