#!/usr/bin/env python3
"""sum.py FILE...: median [quartiles] seconds, wire packets, by condition; paired ratio to the first sender by seed."""
import sys, re, statistics as S, collections, math
d = collections.OrderedDict()
for f in sys.argv[1:]:
    for l in open(f):
        w, *kv = l.split(); k = dict(x.split("=",1) for x in kv)
        c = " ".join(f"{n}={k[n]}" for n in ("rtt","jit","loss","burst","size")); d.setdefault(c, collections.OrderedDict()).setdefault(w, {})[k["seed"]] = (float(k["s"]) if k["s"] != "error" else None, int(k["sent"]), int(k["lost"]))
for c, ws in d.items():
    print("##", c); base = None
    for w, r in sorted(ws.items()):
        v = sorted(x[0] for x in r.values() if x[0]); bad = sum(1 for x in r.values() if not x[0])
        if not v: print(f"  {w:14} all failed"); continue
        q = lambda p: v[min(len(v)-1, int(p*len(v)))]
        if base is None: base = r
        ra = [math.log(r[s][0]/base[s][0]) for s in r if s in base and r[s][0] and base[s][0]]
        m = S.mean(ra) if ra else 0; e = S.stdev(ra)/len(ra)**.5*2 if len(ra) > 1 else 0
        print(f"  {w:14} n={len(v):3} median {S.median(v):7.2f} [{q(.25):.2f} {q(.75):.2f}] worst {v[-1]:7.2f}  packets {S.median(x[1] for x in r.values()):6.0f}  x{math.exp(m):.2f} ({math.exp(m-e):.2f}-{math.exp(m+e):.2f})" + (f" FAILED {bad}" if bad else ""))
