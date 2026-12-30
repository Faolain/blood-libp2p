#!/usr/bin/env python3
"""share.py ROUNDS CONNECTIONS BYTES LINE SERVER...: many downloads at once over one slow line, by turns, and how evenly they share it.
LINE is RATE,RTT_MS,QUEUE_PACKETS,LOSS_PCT, such as 100mbit,20,200,0. SERVER as in interop/cores/load.py: go, rust or NAME=PATH[:threads=N].
Needs root: the two ends are network namespaces, with trains cut before the queue, so that packets are lost one by one.
For each: seconds until the last has all, the slowest one's time over the fastest's, Jain's index of their rates (1 is even), and those that failed."""
import json, os, pathlib, statistics, subprocess, sys, time
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent.parent / "cores"))
import load as L

A, B = f"p2pa{os.getpid()}", f"p2pb{os.getpid()}"

def sh(line): subprocess.run(line.split(), check=True)

def lay(rate, rtt, queue, loss):
    for ns in (A, B): sh(f"ip netns add {ns}")
    sh(f"ip link add va netns {A} type veth peer name vb netns {B}")
    for ns, dev, ip in ((A, "va", "10.77.0.1/24"), (B, "vb", "10.77.0.2/24")):
        sh(f"ip -n {ns} addr add {ip} dev {dev}")
        sh(f"ip -n {ns} link set lo up")
        sh(f"ip -n {ns} link set {dev} up")
        sh(f"ip netns exec {ns} ethtool -K {dev} tx-udp-segmentation off gso off tso off gro off")
    sh(f"ip netns exec {A} tc qdisc add dev va root handle 1: tbf rate {rate} burst 16kb limit {int(queue) * 1514}")
    sh(f"ip netns exec {A} tc qdisc add dev va parent 1:1 handle 10: netem limit {queue}" + (f" loss {loss}%" if float(loss) else ""))
    sh(f"ip netns exec {B} tc qdisc add dev vb root netem delay {rtt}ms limit 100000")

def start(ns, server, **opts):
    args = ["ip", "netns", "exec", ns, *L.command(server), "--transport", "quic", "--security", "tls", "--do", "perf", "--timeout", "120"]
    for k, v in opts.items(): args += ["--" + k, str(v)]
    return subprocess.Popen(args, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)

def one(server, count, size):
    l = start(A, server, mode="listen", seed="01" * 32, listen="/ip4/10.77.0.1/udp/0/quic-v1")
    ds = []
    try:
        for line in l.stdout:
            if '"listening"' in line: break
        addr = json.loads(line)["addr"]
        ds = [start(B, "go", mode="dial", seed="%064x" % (i + 1000), peer=addr, bench="download", streams=1, bytes=size) for i in range(count)]
        t0 = time.monotonic()
        took = []
        for d in ds:
            for line in d.communicate()[0].splitlines():
                if '"perf"' in line and "seconds" in line: took.append(float(json.loads(line)["seconds"]))
        return time.monotonic() - t0, took
    finally:
        for p in ds + [l]:
            if p.poll() is None: p.terminate()
            p.wait()

if __name__ == "__main__":
    rounds, count, size, line, *servers = sys.argv[1:]
    rows = {s: [] for s in servers}
    try:
        lay(*line.split(","))
        for r in range(int(rounds)):
            for s in servers if r % 2 == 0 else servers[::-1]:
                wall, took = one(s, int(count), int(size))
                rate = [1 / t for t in took] or [0]
                jain = sum(rate) ** 2 / (len(rate) * sum(x * x for x in rate)) if any(rate) else 0
                rows[s].append((wall, max(took, default=0) / min(took, default=1), jain, int(count) - len(took)))
    finally:
        for ns in (A, B): subprocess.run(["ip", "netns", "del", ns])
    print(f"{line}, {count} downloads of {size}, median of {rounds} (least to most)")
    for s, rs in rows.items():
        walls = [r[0] for r in rs]
        print(f"  {s.split('=')[0]:<8} {statistics.median(walls):6.2f} s ({min(walls):.2f} to {max(walls):.2f})  slowest/fastest {statistics.median(r[1] for r in rs):.2f}  even {statistics.median(r[2] for r in rs):.3f}  failed {sum(r[3] for r in rs)}", flush=True)
