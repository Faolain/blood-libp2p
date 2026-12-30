#!/usr/bin/env python3
"""turns.py ROUNDS JOBS STACK CPUS SERVER...: compares builds in turns, by what a byte costs them. JOBS as in split.py, with commas.
The CPU's own counters say how many instructions and cycles that was, which a busy host disturbs less than it does the time.
Env as in split.py. A server may be there twice, to see how far equal builds differ."""
import statistics, subprocess, sys, time
import split as S

def counted(server, scale):
    stat = []
    def start(pid):
        stat.append(subprocess.Popen(["sudo", "perf", "stat", "-x,", "-e", "instructions:u,cycles:u,instructions:k,cycles:k", "-p", str(pid)], stderr=subprocess.PIPE, text=True))
        time.sleep(.3)
    r = S.run(server, scale, False, start)
    text = stat[0].communicate(timeout=20)[1]
    n = [int(line.split(",")[0]) for line in text.splitlines() if line.split(",")[0].isdigit()]
    return r, n

if __name__ == "__main__":
    rounds, jobs, stack, ncpu, *servers = sys.argv[1:]
    for job in jobs.split(","):
        S.job_is(job, stack, int(ncpu))
        rows = {i: [] for i in range(len(servers))}
        scale = {}
        for r in range(int(rounds)):
            order = list(rows)
            if r % 2: order.reverse()
            for i in order:
                if i not in scale: scale[i] = max(S.run(servers[i], 1e9, False)[0] * S.SECS, 2e8)
                (rate, busy, wall, ok, steal), n = counted(servers[i], scale[i])
                total = rate * wall
                rows[i].append((rate / 1e6, *[x / total for x in n], busy, ok))
        print(f"\n### {job} {stack} {ncpu} CPU, median of {rounds}: MB/s (least-most), CPUs busy, instructions/B user, cycles/B user, instructions/B kernel, cycles/B kernel, all cycles/B (first quarter), against the first server round by round")
        cycles = {i: [r[2] + r[4] for r in rs] for i, rs in rows.items()}
        for i, rs in rows.items():
            m = [statistics.median(c) for c in zip(*rs)]
            beside = statistics.median(a / b for a, b in zip(cycles[i], cycles[0]))
            print(f"  {servers[i].split('=')[0]:<12} {m[0]:6.0f} ({min(r[0] for r in rs):.0f}-{max(r[0] for r in rs):.0f})  {m[5]:4.2f}  {m[1]:6.2f} {m[2]:6.2f}  {m[3]:6.2f} {m[4]:6.2f}  {statistics.median(cycles[i]):6.2f} ({sorted(cycles[i])[len(rs) // 4]:.2f})  {beside:5.3f}  ok {m[6]:.0f}")
        sys.stdout.flush()
