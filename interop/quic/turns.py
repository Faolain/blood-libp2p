#!/usr/bin/env python3
"""Compare builds and implementations over QUIC by turns, with the jobs of interop/bench.

  turns.py --rounds 12 --cpus 2,3/4,5 --benches upload-8,download-8 --name NAME old=PATH new=PATH go rust old+go go+new

Each contender is one implementation or build, with itself, or DIALER+LISTENER. `NAME=PATH` names a binary of Blood's
peer. A round runs every contender once per job, and each round starts one further on, so that drift of the machine hits
all. With --counters, `perf stat` counts each side's instructions and cycles, warm-up and handshake included: they say
what a byte costs even while neighbours of the VM slow it down (needs kernel.perf_event_paranoid at 1 or less).
A run during which the hypervisor stole more than --steal percent of the CPUs is repeated, up to three times.
Prints and writes out/turns-NAME.{json,md}: median and middle half of the rate, CPU seconds per GB of each side.
"""
import argparse, importlib.machinery, importlib.util, json, os, pathlib, statistics, subprocess, sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
loader = importlib.machinery.SourceFileLoader("bench", str(ROOT / "bench"))
spec = importlib.util.spec_from_loader("bench", loader)
B = importlib.util.module_from_spec(spec)
loader.exec_module(B)
MiB = 1 << 20
# Longer than bench's: eight streams of 32 MiB last half a second, much of it slow start and noise.
JOBS = dict(B.BENCHES) | {
    "big-up-1": (dict(bench="upload", streams=1, bytes=1024 * MiB), {}),
    "big-up-8": (dict(bench="upload", streams=8, bytes=128 * MiB), {}),
    "big-down-1": (dict(bench="download", streams=1, bytes=1024 * MiB), {}),
    "big-down-8": (dict(bench="download", streams=8, bytes=128 * MiB), {}),
    "long-ping": (dict(bench="ping", count=100000), {}),
    "long-streams": (dict(bench="streams", count=100000, streams=8), {}),
    "long-reqres": (dict(bench="reqres", count=100000, streams=8, bytes=1024), {}),
    "long-gossip": (dict(bench="gossip", count=100000, bytes=256), {}),
    "big-up-100": (dict(bench="upload", streams=100, bytes=10 * MiB), {}),
    "big-down-100": (dict(bench="download", streams=100, bytes=10 * MiB), {}),
}


def ticks():
    f = [int(x) for x in open("/proc/stat").readline().split()[1:]]
    return sum(f[:8]), f[7]


def count(pid, log):
    return subprocess.Popen(["perf", "stat", "-x,", "-e", "instructions,cycles", "-o", log, "-p", str(pid)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def counted(log):
    n = {}
    for line in pathlib.Path(log).read_text().splitlines():
        f = line.split(",")
        if len(f) > 2 and f[0].isdigit():
            n[f[2].split(":")[0].split("/")[-1] or f[2]] = int(f[0])
    return n


def measure(dial, listen, builds, stack, opts, cpus, log, timeout, counters):
    """bench.measure with a binary for each side."""
    perfs = []
    impl = lambda who: "blood" if who in builds else who
    l = d = None
    out = {}
    try:
        os.environ["BLOOD_PEER"] = builds.get(listen, "")
        l = B.Peer(impl(listen), "listener", stack, cpus[0], log, timeout + 10, mode="listen")
        addr = l.wait_for("listening")["addr"]
        if counters:
            perfs.append(count(l.proc.pid, f"{log}.listener.perf"))
        l.drain()
        os.environ["BLOOD_PEER"] = builds.get(dial, "")
        d = B.Peer(impl(dial), "dialer", stack, cpus[1], log, timeout, mode="dial", peer=addr, **opts)
        if counters:
            perfs.append(count(d.proc.pid, f"{log}.dialer.perf"))
        d.wait_for("perf-start")
        before, t0 = (B.cpu(d.proc.pid), B.cpu(l.proc.pid)), ticks()
        perf = d.wait_for("perf")
        after, t1 = (B.cpu(d.proc.pid), B.cpu(l.proc.pid)), ticks()
        d.wait_for("done")
        out = {k: perf[k] for k in ("ops", "bytes", "seconds", "latency_us") if k in perf}
        out |= dict(dialer_cpu_s=after[0] - before[0], listener_cpu_s=after[1] - before[1], dialer_peak=d.peak, listener_peak=l.peak,
                    steal=100 * (t1[1] - t0[1]) / max(1, t1[0] - t0[0]))
    except RuntimeError as e:
        out["error"] = str(e)
    finally:
        for p in (d, l):
            if p:
                p.stop()
        for p in perfs:
            p.wait()
    if counters and "error" not in out:
        out |= {side: counted(f"{log}.{side}.perf") for side in ("dialer", "listener")}
    return out


def quart(xs):
    if len(xs) < 2:
        return xs[0], xs[0], xs[0]
    q = statistics.quantiles(xs, n=4, method="inclusive")
    return q[1], q[0], q[2]


def table(runs, jobs, who):
    lines = []
    for job in jobs:
        load = "bytes" in JOBS[job][0] and JOBS[job][0]["bench"] in ("upload", "download")
        lines += ["", f"### {job}", "", "| | " + ("MB/s" if load else "per second") + " | CPU s per " + ("GB" if load else "1000") + ", dialer / listener | instructions " + ("a byte | cycles a byte" if load else "each | cycles each") + " | peak MB | runs |", "|---|---|---|---|---|---|---|"]
        for w in who:
            rs = [r for r in runs if r["job"] == job and r["who"] == w]
            ok = [r for r in rs if "error" not in r]
            if not ok:
                lines.append(f"| {w} | failed: {rs[0]['error'][:80] if rs else ''} | | | | | 0/{len(rs)} |")
                continue
            m, a, b = quart([r["bytes"] / r["seconds"] / 1e6 if load else r["ops"] / r["seconds"] for r in ok])
            per = lambda k: statistics.median(r[k] / (r["bytes"] / 1e9 if load else r["ops"] / 1e3) for r in ok)
            # The warm-up is a tenth of the job.
            each = lambda k: " / ".join(f"{statistics.median(r[side].get(k, 0) / (1.1 * r['bytes' if load else 'ops']) for r in ok):,.{int(load)}f}" for side in ("dialer", "listener")) if "dialer" in ok[0] else ""
            lines.append(f"| {w} | {m:,.0f} ({a:,.0f}-{b:,.0f}) | {per('dialer_cpu_s'):.2f} / {per('listener_cpu_s'):.2f} | {each('instructions')} | {each('cycles')} | "
                         f"{statistics.median(r['dialer_peak'] for r in ok) / 1e6:.0f} / {statistics.median(r['listener_peak'] for r in ok) / 1e6:.0f} | {len(ok)}/{len(rs)} |")
    return "\n".join(lines) + "\n"


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("who", nargs="+")
    ap.add_argument("--benches", default="upload-1,upload-8,download-1,download-8")
    ap.add_argument("--stack", default="quic/tls")
    ap.add_argument("--rounds", type=int, default=12)
    ap.add_argument("--cpus", default="2,3/4,5", help="listener's CPUs / dialer's CPUs")
    ap.add_argument("--steal", type=float, default=2.0)
    ap.add_argument("--counters", action="store_true")
    ap.add_argument("--timeout", type=int, default=90)
    ap.add_argument("--name", default="latest")
    a = ap.parse_args()
    builds, who = {}, []
    for w in a.who:
        name, _, path = w.partition("=")
        if path:
            builds[name] = path
        who.append(name)
    jobs = a.benches.split(",")
    logs = B.OUT / "bench-logs" / ("turns-" + a.name)
    logs.mkdir(parents=True, exist_ok=True)
    runs, load = [], os.getloadavg()[0]
    for r in range(a.rounds):
        for job in jobs:
            k = r % len(who)
            for w in who[k:] + who[:k]:
                dial, _, listen = w.partition("+")
                for _try in range(3):
                    x = measure(dial, listen or dial, builds, a.stack, JOBS[job][0], a.cpus.split("/"), logs / f"{job}.{w}.{r}", a.timeout, a.counters)
                    if x.get("steal", 0) <= a.steal:
                        break
                runs.append(dict(job=job, who=w, round=r) | x)
        print(f"round {r + 1}/{a.rounds}", file=sys.stderr, flush=True)
    head = (f"{a.stack}, {a.rounds} rounds, CPUs {a.cpus} (listener/dialer) of {os.cpu_count()}, load {load:.2f} at the start, "
            f"steal {max((x.get('steal', 0) for x in runs), default=0):.1f}% at most.\nMedian (middle half of the runs). DIALER+LISTENER, or one with itself.\n")
    text = head + table(runs, jobs, who)
    (B.OUT / f"turns-{a.name}.json").write_text(json.dumps(dict(args=vars(a), runs=runs), indent=1) + "\n")
    (B.OUT / f"turns-{a.name}.md").write_text(text)
    print(text)


if __name__ == "__main__":
    main()
