#!/usr/bin/env python3
"""restart.py PEERS OLD NEW [ROUNDS]: how long a dialer takes to notice that a QUIC listener was killed and is back.

PEERS is the folder interop/peers with go, rust and js built, OLD and NEW are two builds of Blood's peer. Each trial starts a listener, has
the dialer keep it busy, kills the listener with SIGKILL, starts it again with the same key and port, and takes the time until the dialer
gives an error. Loopback only. The trials of one round run side by side, so a minute or two is enough for all.
"""
import concurrent.futures, json, pathlib, socket, subprocess, sys, time

peers, old, new = pathlib.Path(sys.argv[1]), sys.argv[2], sys.argv[3]
rounds = int(sys.argv[4]) if len(sys.argv) > 4 else 5
SEED = "07" * 32
LIMIT = 60
PROGRAM = {"old": [old], "new": [new]} | {k: ["sh", str(peers / k / "peer.sh")] for k in ("go", "rust", "js")}
LOAD = {"upload": ["--do", "perf", "--bench", "upload", "--bytes", "100000000000"], "ping": ["--do", "ping", "--count", "100000000"]}


def listener(who, port, work):
    p = subprocess.Popen([*PROGRAM[who], "--mode", "listen", "--transport", "quic", "--seed", SEED, "--do", "perf" if work == "upload" else "ping",
                          "--listen", f"/ip4/127.0.0.1/udp/{port}/quic-v1", "--timeout", "200"], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
    for line in p.stdout:
        said = json.loads(line)
        if said["event"] == "listening":
            return p, said["addr"]
    raise RuntimeError(f"{who} doesn't listen")


def trial(server, client, work):
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]
    first, addr = listener(server, port, work)
    dialer = subprocess.Popen([*PROGRAM[client], "--mode", "dial", "--transport", "quic", "--seed", "09" * 32, "--peer", addr, "--timeout", "150", *LOAD[work]],
                              stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
    second = None
    try:
        for line in dialer.stdout:
            if json.loads(line)["event"] == "connected":
                break
        time.sleep(1.5)
        if dialer.poll() is not None:
            return "ended early"
        first.kill()
        first.wait()
        second, _ = listener(server, port, work)
        t = time.monotonic()
        try:
            dialer.communicate(timeout=LIMIT)
        except subprocess.TimeoutExpired:
            return f"over {LIMIT}"
        return round(time.monotonic() - t, 2)
    finally:
        for p in (first, second, dialer):
            if p and p.poll() is None:
                p.kill()


pairs = [(s, c, w) for w in LOAD for s in ("new", "old", "go") for c in ("go", "rust", "js", "new", "old")]
with concurrent.futures.ThreadPoolExecutor(4) as pool:
    jobs = {p: [pool.submit(trial, *p) for _ in range(rounds)] for p in pairs}
    print("seconds from the listener's return to the dialer's error\nload    listener dialer")
    for (s, c, w), runs in jobs.items():
        got = []
        for r in runs:
            try:
                got.append(r.result())
            except Exception as why:
                got.append(f"failed: {why}")
        print(f"{w:7} {s:8} {c:6}", *got, flush=True)
