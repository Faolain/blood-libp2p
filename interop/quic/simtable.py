#!/usr/bin/env python3
"""simtable.py NAME=SIM[,NAME=SIM] LINE...: CUBIC and BBR in builds of sim.c, alone and side by side on one line.
LINE is RTT_MS,JITTER_MS,LOSS_PCT,BYTES,SEEDS,RATE_KB_S,QUEUE_PACKETS, with rate 0 for a line without a limit.
For each: median and worst seconds, packets that found the queue full, and with two flows the share of the BBR one: both send as much
from the same moment, so the one that ends first at t1 got S of what the line carried, 2S/t2 being its rate."""
import os, re, statistics, subprocess, sys
from concurrent.futures import ThreadPoolExecutor

def runs(sim, line, how):
    rtt, jit, loss, size, seeds, rate, queue = line.split(",")
    limit = [f"rate={rate}", f"queue={queue}"] if rate != "0" else []
    a, _, b = seeds.partition("-")
    def one(seed):
        out = subprocess.run([sim, rtt, jit, loss, size, str(seed), *limit, *how.split()], capture_output=True, text=True).stdout
        return [dict(kv.split("=") for kv in l.split()) for l in out.splitlines() if l.startswith("rtt=")]
    with ThreadPoolExecutor(int(os.environ.get("JOBS", "3"))) as pool:
        return list(pool.map(one, range(int(a), int(b or a) + 1)))

def share(r):
    x, y = float(r[0]["s"]), float(r[1]["s"])
    first = min(1, max(x, y) / (2 * min(x, y)))
    return first if x <= y else 1 - first

sims = dict(x.split("=") for x in sys.argv[1].split(","))
for line in sys.argv[2:]:
    for name, sim in sims.items():
        for how in ("cc=1", "cc=2", "cc=2 flows=2 other=1"):
            rs = runs(sim, line, how)
            bad = [r for r in rs if len(r) != (2 if "flows" in how else 1)]
            rs = [r for r in rs if r not in bad]
            s = [float(r[0]["s"]) for r in rs]
            over = statistics.median(int(r[0]["over"]) for r in rs)
            tail = f"  BBR's share {100 * statistics.mean(map(share, rs)):.0f}%" if "flows" in how else ""
            print(f"{line:38} {name:7} {how:21} {statistics.median(s):7.2f} s, worst {max(s):7.2f}, over {over:6.0f}{tail}{f'  FAILED {len(bad)}' if bad else ''}", flush=True)
