#!/usr/bin/env python3
"""How much one server does with 1, 2, 4 or 8 CPUs under many clients. Over loopback, on a machine of its own.

  load.py --servers go,rust,blood --cpus 1,2,4 --stack tcp/noise --jobs upload:10,connect:16 [--loader rust] [--seconds 4]

A job is BENCH:DIALERS[:STREAMS[:BYTES]], and with +ping behind it one more dialer pings all the time: `p99` is then its. Each dialer
is a process with one connection, but `connect` opens one after the other. The server has the first CPUs to itself, and the dialers
have the others; with all CPUs for the server they share them. A rate is all the work (MB for bulk data) by the time from the first
start to the last end. `srv` is the CPUs that the server keeps busy in that time and `ldr` those of the dialers: if `ldr` is as high as
the CPUs they have, the server could do more. A server is given as IMPL or NAME=PATH of a Blood peer, with :KEY=VALUE for more of its options. With
:nodes=N there are N of them, each with a CPU of its own and its share of the dialers.
"""
import argparse, json, os, pathlib, re, statistics, subprocess, sys, threading, time

PEERS = pathlib.Path(os.environ.get("PEERS", "/srv/interop/ws/interop/peers"))
TICK = os.sysconf("SC_CLK_TCK")
ALL = os.cpu_count()


def cpu(pid):
    f = pathlib.Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()
    return (int(f[11]) + int(f[12])) / TICK


def steal():
    f = pathlib.Path("/proc/stat").read_text().split("\n")[0].split()
    return int(f[8]) / TICK


def command(server):
    name, _, path = server.partition("=")
    path, *more = path.split(":") if path else [""]
    extra = [x for kv in more for x in ("--" + kv.split("=")[0], kv.split("=")[1])]
    return [path] + extra if path else ["sh", str(PEERS / name / "peer.sh")]


class Peer:
    def __init__(self, cmd, cpus, **opts):
        args = ["taskset", "-c", cpus, *cmd]
        for k, v in opts.items():
            args += ["--" + k, str(v)]
        env = {"PATH": os.environ["PATH"], "HOME": "/tmp"}
        self.proc = subprocess.Popen(args, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, env=env)
        self.at, self.got, self.pings, self.cv = {}, {}, [], threading.Condition()
        threading.Thread(target=self.read, daemon=True).start()

    def read(self):
        for line in self.proc.stdout:
            now = time.monotonic()
            try:
                e = json.loads(line)
            except ValueError:
                continue
            if e.get("event") == "ping":
                self.pings.append((now, e))
            with self.cv:
                if e.get("event") not in self.at:
                    self.at[e.get("event")], self.got[e.get("event")] = now, e
                self.cv.notify_all()
        with self.cv:
            self.at["end"] = time.monotonic()
            self.cv.notify_all()

    def wait(self, name, secs):
        with self.cv:
            self.cv.wait_for(lambda: name in self.at or "end" in self.at, secs)
            return self.got.get(name)

    def stop(self):
        if self.proc.poll() is None:
            self.proc.terminate()
        try:
            self.proc.wait(3)
        except subprocess.TimeoutExpired:
            self.proc.kill()
            self.proc.wait()


def sample(ls, ds, seen):
    """CPU seconds of the server and of all dialers, those that have gone included, the time, and what the host took from us."""
    for d in ds:
        try:
            seen[d] = cpu(d.proc.pid)
        except OSError:
            pass
    return sum(cpu(l.proc.pid) for l in ls), sum(seen.values()), time.monotonic(), steal()


def one(server, ncpu, stack, job, loader, scale):
    job, _, probe = job.partition("+")
    bench, dialers, streams, size = (job.split(":") + ["", ""])[:4]
    dialers, streams, size = int(dialers), int(streams or 1), int(size or 1024)
    transport, security = stack.split("/")
    base = dict(transport=transport, security=security, timeout=90)
    do = {"crowd": "gossipsub", "kad": "kad"}.get(bench, "perf")
    mine = f"0-{ncpu - 1}"
    theirs = f"{ncpu}-{ALL - 1}" if ncpu < ALL else mine
    server, _, nodes = server.partition(":nodes=")
    ls = [Peer(command(server), str(i % ncpu) if nodes else mine, mode="listen", do=do, seed="%02x" % (i + 1) * 32, **base) for i in range(int(nodes or 1))]
    ds = []
    try:
        ups = [l.wait("listening", 10) for l in ls]
        if not all(ups):
            return {"error": "no listener"}
        opts = dict(bench=bench, streams=streams)
        if bench in ("upload", "download"):
            opts["bytes"] = int(scale * 1e6 / dialers / streams)
        else:
            opts |= dict(count=max(80, int(scale / dialers / (max(dialers - 1, 1) if bench == "crowd" else 1)) // 80 * 80), bytes=size)
        if bench == "crowd":
            opts["streams"] = dialers
        ds = [Peer(command(loader), theirs, mode="dial", do="perf", seed="%064x" % (i + 1000), peer=ups[i % len(ups)]["addr"], **base, **opts) for i in range(dialers)]
        if probe:
            # Killed at the end: its pings are the ones of peerd's `--do ping`, one line each.
            pinger = Peer(command(loader), theirs, mode="dial", do="ping", seed="%064x" % 999, peer=ups[0]["addr"], count=10**9, **base)
            ds.append(pinger)
        seen = {}
        while not any("perf-start" in d.at for d in ds[:dialers]) and not all("end" in d.at for d in ds[:dialers]):
            time.sleep(0.002)
        a = sample(ls, ds, seen)
        while not all("perf" in d.at or "end" in d.at for d in ds[:dialers]):
            time.sleep(0.02)
            sample(ls, ds, seen)
        b = sample(ls, ds, seen)
        ok = [d for d in ds[:dialers] if "perf-start" in d.at]
        done = [d.got["perf"] for d in ok if "perf" in d.got]
        if not sum(p["ops"] for p in done):
            return {"error": "nothing got through"}
        wall = b[2] - a[2]
        rate = sum(p["bytes"] / 1e6 if bench in ("upload", "download") else p["ops"] for p in done) / wall
        p99 = [p["latency_us"]["p99"] for p in done if "latency_us" in p]
        if probe:
            rtts = sorted(e["rtt_us"] for t, e in pinger.pings if a[2] <= t <= b[2])
            p99 = [rtts[len(rtts) * 99 // 100]] if rtts else []
        peak = sum(int(re.search(r"VmHWM:\s+(\d+)", pathlib.Path(f"/proc/{l.proc.pid}/status").read_text())[1]) for l in ls) / 1000
        return dict(rate=rate, srv=(b[0] - a[0]) / wall, ldr=(b[1] - a[1]) / wall, steal=(b[3] - a[3]) / wall, wall=wall,
                    late=max(d.at["perf-start"] for d in ok) - min(d.at["perf-start"] for d in ok), bad=dialers - len(done), p99=max(p99, default=0), mb=peak)
    finally:
        for p in ds + ls:
            p.stop()


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    for name, default in dict(servers="go,rust", cpus="1,2,4", stack="tcp/noise", jobs="upload:10", loader="rust", out="").items():
        ap.add_argument("--" + name, default=default)
    ap.add_argument("--rounds", type=int, default=3)
    ap.add_argument("--seconds", type=float, default=3)
    ap.add_argument("--steal", type=float, default=99, help="CPUs that the host may take away during a run before it is repeated")
    a = ap.parse_args()
    rows, again = {}, {}
    guess = {}
    for r in range(a.rounds + 1):  # the first one only finds how much work takes long enough
        for job in a.jobs.split(","):
            for n in map(int, a.cpus.split(",")):
                for s in a.servers.split(","):
                    k = (job, n, s.partition("=")[0])
                    start = {"u": 1000, "d": 1000, "c": 1500, "g": 20000}.get(job[0], 30000)
                    # What the host takes from the VM says nothing about a server, so such a run is done again, whoever it was.
                    for t in range(6):
                        x = one(s, n, a.stack, job, a.loader, guess.get(k, start))
                        if x.get("steal", 0) <= a.steal:
                            break
                        again[k] = again.get(k, 0) + 1
                        time.sleep(5 * t)
                    if "error" not in x:
                        guess[k] = max(x["rate"] * a.seconds, start / 5)
                    if r or "error" in x:
                        rows.setdefault(k, []).append(x)
    print(f"{a.stack}, loader {a.loader}, median of {a.rounds} (lowest to highest)")
    print(f"{'job':<20} cpus {'server':<10} {'rate':>10} {'':<22} {'srv':>5} {'ldr':>5} {'us/op':>8} {'p99 ms':>7} {'MB':>6} bad steal wall late again")
    for (job, n, s), xs in rows.items():
        good = [x for x in xs if "error" not in x]
        if not good:
            print(f"{job:<20} {n:>4} {s:<10} {xs[0]}")
            continue
        m = {k: statistics.median(x[k] for x in good) for k in good[0]}
        span = f"({min(x['rate'] for x in good):,.0f} to {max(x['rate'] for x in good):,.0f})"
        print(f"{job:<20} {n:>4} {s:<10} {m['rate']:>10,.0f} {span:<22} {m['srv']:>5.2f} {m['ldr']:>5.2f} {m['srv'] / max(m['rate'], 1e-9) * 1e6:>8.1f} {m['p99'] / 1000:>7.1f} {m['mb']:>6.0f} {sum(x['bad'] for x in good):>3} {m['steal']:>5.2f} {m['wall']:>4.1f} {m['late']:>4.1f} {again.get((job, n, s), 0):>5}", flush=True)
    if a.out:
        pathlib.Path(a.out).write_text(json.dumps([dict(job=k[0], cpus=k[1], server=k[2], runs=v) for k, v in rows.items()]))
