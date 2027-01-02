#!/usr/bin/env python3
"""congestion.py ROUNDS LINES JOBS WHO...: whole nodes over a slow or lossy line, by turns, with CUBIC and BBR. Linux, needs root.
  LINES  with / between: RTT_MS,LOSS_PCT,RATE,QUEUE_PACKETS such as 20,1,0,0/100,1,100mbit,500. RTT is the round trip, half of it in each
         direction; so is LOSS for each direction. RATE 0 is no limit, and then the queue has room for everything.
  JOBS   with commas: upload:BYTES, download:BYTES, and pair:BYTES, in which two dialers upload at once, each to a listener of its own
  WHO    SENDER=CONTROL[:RECEIVER], for a pair two of them with a + between. SENDER and RECEIVER are go, rust or a name from $PEERS
         (NAME=PATH,...), CONTROL is cubic, bbr or -, for peers that have no choice. The sender is who sends the data: the dialer of an upload,
         the listener of a download.
Each end is a network namespace. Trains are cut before the line, so that packets are lost one by one, which the count of lost packets shows.
While a job runs, a third process on the sender's side pings the other end through the same queue: that is the delay others feel.
Prints a line for each run, then a table: Mbit/s as median (least to most), the median of the pings, and what the line lost or had no room for."""
import json, os, pathlib, re, signal, statistics, subprocess, sys, time

HERE = pathlib.Path(__file__).resolve().parent.parent
PEERS = dict(x.split("=", 1) for x in os.environ.get("PEERS", "").split(",") if x)
A, R, B = (f"cc{x}{os.getpid()}" for x in "arb")

def sh(line, check=True): return subprocess.run(line.split(), check=check, capture_output=True, text=True).stdout

def lay(line):
    """A and B with a router R between. A train is cut when it leaves for R, so the queue in R and the loss behind it meet single packets:
    netem on the sender's own device would lose whole trains, and far too few of them."""
    rtt, loss, rate, queue = line.split(",")
    for ns in (A, R, B): sh(f"ip netns del {ns}", False)
    for ns in (A, R, B):
        sh(f"ip netns add {ns}")
        sh(f"ip -n {ns} link set lo up")
    sh(f"ip netns exec {R} sysctl -qw net.ipv4.ip_forward=1")
    for ns, end, net in ((A, "a", 1), (B, "b", 2)):
        sh(f"ip link add v{end} netns {ns} type veth peer name r{end} netns {R}")
        for where, dev, host in ((ns, f"v{end}", 1), (R, f"r{end}", 254)):
            sh(f"ip netns exec {where} ethtool -K {dev} tx-udp-segmentation off gso off tso off gro off")
            sh(f"ip -n {where} addr add 10.77.{net}.{host}/24 dev {dev}")
            sh(f"ip -n {where} link set {dev} up")
        sh(f"ip -n {ns} route add default via 10.77.{net}.254")
        if rate != "0": sh(f"ip netns exec {R} tc qdisc add dev r{end} root netem rate {rate} limit {queue}")
        # (tbf would let bursts through, which BBR takes for a faster line.)
        # Behind the queue, where the packets come in
        sh(f"ip -n {ns} link add in{end} type ifb")
        sh(f"ip -n {ns} link set in{end} up")
        sh(f"ip netns exec {ns} tc qdisc add dev in{end} root netem limit 200000 delay {float(rtt) / 2}ms" + (f" loss {loss}%" if float(loss) else ""))
        sh(f"ip netns exec {ns} tc qdisc add dev v{end} ingress")
        sh(f"ip netns exec {ns} tc filter add dev v{end} parent ffff: protocol ip u32 match u32 0 0 action mirred egress redirect dev in{end}")

def drops():
    """Packets refused by full queues, lost on the line, and delivered or lost there, since it was laid"""
    full = lost = all_ = 0
    for ns in (A, R, B):
        for part in sh(f"ip netns exec {ns} tc -s qdisc show").split("qdisc ")[1:]:
            n = int(re.search(r"dropped (\d+)", part)[1])
            if part.startswith("netem") and ns == R: full += n
            elif part.startswith("netem"):
                lost += n
                all_ += n + int(re.search(r"Sent \d+ bytes (\d+) pkt", part)[1])
    return full, lost, all_

def start(ns, who, **opts):
    name, _, control = who.partition("=")
    cmd = [PEERS[name]] if name in PEERS else [str(HERE / "peers" / name / "peer.sh")]
    args = ["ip", "netns", "exec", ns, *cmd, "--transport", "quic", "--security", "tls", "--do", "perf", "--timeout", "200"]
    if control not in ("", "-"): args += ["--congestion", control]
    for k, v in opts.items(): args += ["--" + k, str(v)]
    return subprocess.Popen(args, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)

def listening(p):
    for line in p.stdout:
        if '"listening"' in line: return json.loads(line)["addr"]
    raise RuntimeError("no listener")

def run(job, whos):
    """Seconds of each sender, and the pings"""
    bench, size = job.split(":")
    bench = "upload" if bench == "pair" else bench
    all_, dialers = [], []
    ping = None
    try:
        for i, who in enumerate(whos):
            sender, _, receiver = who.partition(":")
            receiver = receiver or sender.split("=")[0]
            up = bench == "upload"
            l = start(B, receiver if up else sender, mode="listen", seed="%064x" % (i + 1), listen="/ip4/10.77.2.1/udp/0/quic-v1")
            all_.append(l)
            dialers.append((sender if up else receiver, listening(l), "%064x" % (i + 100)))
        # The pings go the way of the data.
        here, there = (A, "10.77.2.1") if bench == "upload" else (B, "10.77.1.1")
        ping = subprocess.Popen(["ip", "netns", "exec", here, "ping", "-i", "0.05", "-W", "5", there], stdout=subprocess.PIPE, text=True)
        ds = [start(A, who, mode="dial", seed=seed, peer=addr, bench=bench, streams=1, bytes=size) for who, addr, seed in dialers]
        all_ += ds
        took = []
        for d in ds:
            s = [json.loads(x)["seconds"] for x in d.communicate()[0].splitlines() if '"perf"' in x and "seconds" in x]
            took.append(float(s[0]) if s else None)
        ping.send_signal(2)
        rtts = [float(x) for x in re.findall(r"time=([\d.]+)", ping.communicate()[0])]
        return took, rtts
    finally:
        for p in all_ + [ping]:
            if p and p.poll() is None: p.terminate()
            if p: p.wait()

def share(x, y):
    """Both send as much from the same moment. The one that ends first at t1 got S of what the line carried until then, 2S/t2 being its rate."""
    first = min(1, max(x, y) / (2 * min(x, y)))
    return 100 * (first if x <= y else 1 - first)

if __name__ == "__main__":
    rounds, lines, jobs, *who = sys.argv[1:]
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(1))
    got = {}
    try:
        for r in range(int(rounds)):
            for line in lines.split("/"):
                lay(line)
                for job in jobs.split(","):
                    mine = [w for w in who if ("+" in w) == job.startswith("pair")]
                    for w in mine[r % len(mine):] + mine[:r % len(mine)] if mine else []:
                        before = drops()
                        took, rtts = run(job, w.split("+"))
                        full, lost, all_ = (x - y for x, y in zip(drops(), before))
                        speed = [int(job.split(":")[1]) * 8 / t / 1e6 if t else None for t in took]
                        got.setdefault((line, job, w), []).append((took, speed, statistics.median(rtts) if rtts else 0, full, lost))
                        print(f"{r + 1} {line} {job} {w}: {' and '.join(f'{x:.1f}' if x else 'FAILED' for x in speed)} Mbit/s, ping {statistics.median(rtts) if rtts else 0:.1f} ms, full {full}, lost {lost} of {all_}", flush=True)
    finally:
        for ns in (A, R, B): sh(f"ip netns del {ns}", False)
    print("\n| Round trip, loss, rate, queue | job | who | Mbit/s | ping ms | no room | lost | runs |\n|---|---|---|---|---|---|---|---|")
    for (line, job, w), rs in got.items():
        ok = [r for r in rs if None not in r[0]]
        if not ok:
            print(f"| {line} | {job} | {w} | all failed | | | | 0/{len(rs)} |")
            continue
        mid = lambda k: statistics.median(r[k] for r in ok)
        cells = []
        for i in range(len(ok[0][1])):
            s = [r[1][i] for r in ok]
            cells.append(f"{statistics.median(s):.1f} ({min(s):.1f} to {max(s):.1f})")
        shares = [share(*r[0]) for r in ok] if len(cells) == 2 else []
        more = f"; the first had {statistics.median(shares):.0f}% ({min(shares):.0f} to {max(shares):.0f})" if shares else ""
        print(f"| {line} | {job} | {w} | {' and '.join(cells)}{more} | {mid(2):.1f} | {mid(3):.0f} | {mid(4):.0f} | {len(ok)}/{len(rs)} |")
