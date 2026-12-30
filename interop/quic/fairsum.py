"""Reads fair-*.out of net4.py with CONC=1 and two pairs: the share of the first pair. Both send S from the same moment, so the
one that ends first at t1 got S of what the link carried until then, 2S/t2 being its rate."""
import sys, re, statistics as S
for f in sys.argv[1:]:
    r = {}; order = []
    for l in open(f):
        m = re.match(r"(\S+) .*? (quic|tcp) upload s=([\d.]+)", l)
        if m: r.setdefault((m[1], m[2]), []).append(float(m[3])); 
    if len(r) != 2: print(f, "bad", {k: len(v) for k, v in r.items()}); continue
    names = open(f.replace(".out", ".who")).read().split(); key = lambda w: ((w.split(":")[0] + "->" + w.split(":")[1]), (w.split(":") + ["quic"])[2])
    a, b = r[key(names[0])], r[key(names[1])]; sh = []
    for x, y in zip(a, b):
        t1, t2 = min(x, y), max(x, y); first = min(1, t2 / (2 * t1)); sh.append(first if x <= y else 1 - first)
    sh.sort(); print(f"{f.split('/')[-1]:34} {names[0]:12} share {S.mean(sh)*100:4.0f}% +-{S.stdev(sh)/len(sh)**.5*200:3.0f}  (min {sh[0]*100:.0f} max {sh[-1]*100:.0f}, n={len(sh)}) against {names[1]}")
