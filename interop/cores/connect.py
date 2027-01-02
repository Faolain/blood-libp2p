#!/usr/bin/env python3
"""What opening connections one after the other costs each side.

  connect.py ROUNDS COUNT DIALER,LISTENER...

A peer is blood, go, rust or js, or the path of a Blood peer. Prints medians: connections per second, latency, and for each side the
CPU time of a connection (in brackets that of the kernel) and how often its threads gave up the CPU. The pairs run by turns.
STACK is quic/tls by default. CPUS is LISTENER:DIALER, 0,1:2,3 by default. BENCH is another job that
connects, such as redial. PERF=dialer or PERF=listener records two seconds of the
last round in /tmp/connect-perf/perf.data.
"""
import json, os, pathlib, statistics, subprocess, sys, threading

PEERS = pathlib.Path(__file__).resolve().parent.parent / "peers"
TICK = os.sysconf("SC_CLK_TCK")
TRANSPORT, SECURITY = os.environ.get("STACK", "quic/tls").split("/")
CPUS = os.environ.get("CPUS", "0,1:2,3").split(":")


def used(pid):
    """Microseconds on a CPU, ticks of user and kernel, and context switches."""
    ran = switches = 0
    for t in pathlib.Path(f"/proc/{pid}/task").iterdir():
        try:
            ran += int((t / "schedstat").read_text().split()[0])
            switches += sum(int(l.split()[1]) for l in (t / "status").read_text().splitlines() if "ctxt" in l)
        except OSError:
            pass
    f = pathlib.Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()
    return ran / 1e3, int(f[11]), int(f[12]), switches


def start(impl, cpus, **opts):
    cmd = [impl] if "/" in impl else ["sh", str(PEERS / impl / "peer.sh")]
    cmd = ["taskset", "-c", cpus, *cmd, "--do", "perf", "--transport", TRANSPORT, "--security", SECURITY, "--timeout", "60"]
    for k, v in opts.items():
        cmd += ["--" + k, str(v)]
    return subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, env=os.environ | {"NODE_ENV": "production"})


def until(peer, name):
    for line in peer.stdout:
        e = json.loads(line)
        if e.get("event") == name:
            return e
        if e.get("event") == "error":
            raise RuntimeError(str(e))
    raise RuntimeError("ended before " + name)


def one(dialer, listener, count, perf):
    peers = [start(listener, CPUS[0], seed="01" * 32, mode="listen")]
    try:
        addr = until(peers[0], "listening")["addr"]
        # A listener that prints each connection stops once the pipe is full.
        threading.Thread(target=peers[0].stdout.read, daemon=True).start()
        peers.insert(0, start(dialer, CPUS[1], seed="02" * 32, mode="dial", peer=addr, bench=os.environ.get("BENCH", "connect"), count=count))
        until(peers[0], "perf-start")
        before = [used(p.pid) for p in peers]
        if perf:
            pathlib.Path("/tmp/connect-perf").mkdir(exist_ok=True)
            pid = peers[0 if perf == "dialer" else 1].pid
            rec = subprocess.Popen(["sudo", "perf", "record", "-q", "-F", "2500", "--call-graph", "dwarf,16384", "-p", str(pid), "-o", "/tmp/connect-perf/perf.data", "--", "sleep", "2"])
        r = until(peers[0], "perf")
        after = [used(p.pid) for p in peers]
        if perf:
            rec.wait()
        x = [count / r["seconds"], r["latency_us"]["median"], r["latency_us"]["p99"]]
        for a, b in zip(before, after):
            ran, user, kernel, switches = (v - u for u, v in zip(a, b))
            x += [ran / count, ran / count * kernel / max(user + kernel, 1), switches / count]
        return x
    finally:
        for p in peers:
            p.kill()
            p.wait()


if __name__ == "__main__":
    rounds, count, pairs = int(sys.argv[1]), int(sys.argv[2]), [a.split(",") for a in sys.argv[3:]]
    got = [[] for _ in pairs]
    for r in range(rounds):
        for k in range(len(pairs)):
            i = (k + r) % len(pairs)
            try:
                got[i].append(one(*pairs[i], count, os.environ.get("PERF") if r == rounds - 1 else None))
            except RuntimeError as e:
                print("failed", pairs[i], e)
    print(f"{'dialer,listener':<30}{'per s':>7} {'range':<15}{'med us':>7}{'p99':>6} |{'dialer us':>10}{'kernel':>8}{'switches':>9} |{'listener us':>12}{'kernel':>8}{'switches':>9}")
    for pair, runs in zip(pairs, got):
        if runs:
            c = list(zip(*runs))
            m = [statistics.median(x) for x in c]
            print(f"{','.join(x.split('/')[-1] for x in pair):<30}{m[0]:>7.0f} {f'{min(c[0]):.0f} to {max(c[0]):.0f}':<15}{m[1]:>7.0f}{m[2]:>6.0f} |"
                  f"{m[3]:>10.0f}{m[4]:>8.0f}{m[5]:>9.1f} |{m[6]:>12.0f}{m[7]:>8.0f}{m[8]:>9.1f}")
