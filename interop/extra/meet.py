#!/usr/bin/env python3
"""Rendezvous over time, in about 100 seconds: Blood stays registered at a rust point that keeps nobody for more than 20 seconds,
through a restart of the point and a time in which it doesn't answer, and a Blood point forgets a rust peer in time.
Run in the VM from interop/, with BLOOD_PEER set."""
import json, pathlib, signal, subprocess, threading, time

ROOT = pathlib.Path(__file__).resolve().parent.parent
SEED = {n: f"{i:02x}" * 32 for i, n in enumerate(["point", "one", "two", "asker", "bpoint"], 0x31)}
PORT = 24871
T0 = time.time()


class P:
    def __init__(self, impl, who, mode, do, **k):
        cmd = ["sh", str(ROOT / "peers" / impl / "peer.sh"), "--mode", mode, "--do", do, "--seed", SEED[who], "--timeout", "200"]
        for a, b in k.items():
            cmd += ["--" + a.replace("_", "-"), str(b)]
        self.events = []
        self.proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
        threading.Thread(target=self.read, daemon=True).start()

    def read(self):
        for line in self.proc.stdout:
            self.events.append((time.time() - T0, json.loads(line)))

    def wait(self, name, limit=10, after=0):
        end = time.time() + limit
        while time.time() < end:
            for t, e in self.events:
                if e["event"] == name and t >= after:
                    return t, e
            time.sleep(0.05)
        return None

    def all(self, name): return [(round(t, 1), e) for t, e in self.events if e["event"] == name]

    def end(self):
        self.proc.terminate()
        try:
            self.proc.wait(5)
        except subprocess.TimeoutExpired:
            self.proc.kill()


def found(impl, at):
    p = P(impl, "asker", "dial", "rendezvous-discover", peer=at, key="room")
    p.proc.wait(20)
    got = p.wait("rendezvous", 1)
    return sorted(got[1]["peers"]) if got else [str(p.events[-1:])]


bad = []


def check(ok, what):
    print(f"{time.time() - T0:6.1f}s {'ok  ' if ok else 'FAIL'} {what}", flush=True)
    if not ok:
        bad.append(what)


def rust_point(): return P("rust", "point", "listen", "rendezvous", listen=f"/ip4/127.0.0.1/tcp/{PORT}", min_ttl=20)


peers = []
try:
    point = rust_point()
    peers.append(point)
    at = point.wait("listening")[1]["addr"]
    b = P("blood", "bpoint", "listen", "rendezvous", min_ttl=20)
    peers.append(b)
    bat = b.wait("listening")[1]["addr"]
    one = P("blood", "one", "listen", "rendezvous-register", peer=at, key="room", ttl=20)
    two = P("blood", "two", "listen", "rendezvous-discover", peer=at, key="room", count=1)
    peers += [one, two]
    me = one.wait("listening")[1]["peer"]
    check(one.wait("rendezvous") is not None, "Blood registered at the rust point")
    time.sleep(6)
    check(any(e["peer"] == me for _, e in two.all("connected")), "the searching Blood node found it there and connected")
    r = P("rust", "one", "dial", "rendezvous-register", peer=bat, key="room", ttl=20)
    r.proc.wait(20)
    check(found("rust", bat) == [me] and found("blood", bat) == [me], "a Blood point tells rust and Blood of a rust peer")
    time.sleep(22)
    check(found("rust", bat) == [], "and has forgotten it 20 seconds later")
    check(found("rust", at) == [me], "Blood is still registered at the rust point after its 20 seconds")
    check(len(one.all("rendezvous")) == 1 and len(point.all("registered")) >= 2, f"renewed quietly, registrations: {[t for t, _ in point.all('registered')]}")
    point.proc.kill()
    point.proc.wait()
    time.sleep(1)
    point = rust_point()
    peers.append(point)
    back = point.wait("registered", 40)
    check(back is not None and found("rust", at) == [me], "back at the point after its restart")
    point.proc.send_signal(signal.SIGSTOP)
    lost = one.wait("no_rendezvous", 45, time.time() - T0)
    check(lost is not None and "TimedOut" in lost[1]["why"], f"noticed that the point doesn't answer: {lost and lost[1]['why']}")
    point.proc.send_signal(signal.SIGCONT)
    then = time.time() - T0
    check(point.wait("registered", 45, then + 1) is not None, "and registered again once it did")
    one.end()
    check(point.wait("unregistered", 5) is not None and found("rust", at) == [], "taken back at the end")
finally:
    for p in peers:
        try:
            p.proc.send_signal(signal.SIGCONT)
        except ProcessLookupError:
            pass
        p.end()
print("failed: " + "; ".join(bad) if bad else "all ok")
raise SystemExit(1 if bad else 0)
