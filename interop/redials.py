#!/usr/bin/env python3
"""Redials between a Blood peer that resumes TLS sessions and every other, both ways. Prints how many connections each side says were resumed,
and fails if a job does, or if a listener ever names another dialer.

  redials.py [COUNT] [STACK...] [DIALER,LISTENER...]

`on` and `off` are the Blood peer with and without --resume. Only it says what was resumed. BLOOD_PEER
names its binary, or it is peers/blood/bin/peer. Quick closes may go unseen by a listener.
rust's peer hangs up as soon as it is connected, over QUIC often before a ticket has reached it: 0 to 14 of 40 are resumed then. With 5 ms in
between it was all but the first."""
import json, os, pathlib, subprocess, sys, threading

P = pathlib.Path(__file__).resolve().parent / "peers"


def cmd(i):
    return ["sh", str(P / ("blood" if i in ("on", "off") else i) / "peer.sh")] + (["--resume", "1"] if i == "on" else [])


def start(i, **o):
    c = cmd(i)
    for k, v in o.items():
        c += ["--" + k, str(v)]
    return subprocess.Popen(c, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, env=os.environ | {"NODE_ENV": "production"})


def events(p):
    for l in p.stdout:
        try:
            yield json.loads(l)
        except ValueError:
            pass


bad = 0
N = next((int(a) for a in sys.argv[1:] if a.isdigit()), 40)
STACKS = [a for a in sys.argv[1:] if "/" in a] or ["quic/tls", "tcp/tls"]
PAIRS = [tuple(a.split(",")) for a in sys.argv[1:] if "," in a] or [("on", "on"), ("on", "off"), ("off", "on")] + [x for o in ("rust", "go", "js") for x in (("on", o), (o, "on"))]
for stack in STACKS:
    t, s = stack.split("/")
    for d, l in PAIRS:
        ls = start(l, mode="listen", do="perf", transport=t, security=s, seed="01" * 32, timeout=60)
        seen = []
        try:
            addr = next((e["addr"] for e in events(ls) if e.get("event") == "listening"), None)
            if not addr:
                sys.exit(f"{l} doesn't listen: is it built?")
            th = threading.Thread(target=lambda: seen.extend(e for e in events(ls) if e.get("event") == "connected"), daemon=True)
            th.start()
            ds = start(d, mode="dial", do="perf", transport=t, security=s, seed="02" * 32, timeout=50, peer=addr, bench="redial" if d in ("on", "off") else "connect", count=N)
            ev = list(events(ds))
            ds.wait()
            perf = [e for e in ev if e["event"] == "perf"]
            err = [e for e in ev if e["event"] == "error"]
        finally:
            ls.terminate()
            ls.wait()
        th.join(5)
        peers = {e.get("peer") for e in seen}
        bad += bool(err or not perf or len(peers) != 1)
        said = perf[0].get("resumed", "-") if perf else "-"
        print(f"{stack:9} {d:>9} -> {l:<9} ops {perf[0]['ops'] if perf else 0}, dialer says {said} resumed, listener says {sum(bool(e.get('resumed')) for e in seen)} of {len(seen)}, {len(peers)} identity {err or ''}", flush=True)
sys.exit(bad > 0)
