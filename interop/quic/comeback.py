#!/usr/bin/env python3
"""comeback.py PEERS BLOOD [ROUNDS]: what a Blood listener does with the old connection when a peer connects again with the same key.

  dead    the first dialer is killed (QUIC) or stopped with SIGSTOP (all), then another with its key dials: seconds until the old connection ends
  alive   both live on, while the listener sends as fast as it can to the first: none may end. With --line in a network namespace of its own,
          as root, over a slow line: comeback.py PEERS BLOOD 1 --line "delay 150ms loss 3% rate 1mbit". --only quic, tcp or ws

PEERS is the folder interop/peers with go, rust and js built. Loopback only. Peers run as the user `peer` if this runs as root.
"""
import concurrent.futures, json, os, pathlib, signal, subprocess, sys, threading, time

only = sys.argv[sys.argv.index("--only") + 1] if "--only" in sys.argv else None
line = sys.argv[sys.argv.index("--line") + 1] if "--line" in sys.argv else None
args = [a for a in sys.argv[1:] if a not in ("--line", line, "--only", only)]
peers, blood, rounds = pathlib.Path(args[0]), args[1], int(args[2]) if len(args) > 2 else 3
PROGRAM = {"blood": [blood]} | {k: ["sh", str(peers / k / "peer.sh")] for k in ("go", "rust", "js")}
LISTEN = {"quic": "/ip4/127.0.0.1/udp/0/quic-v1", "tcp": "/ip4/127.0.0.1/tcp/0", "ws": "/ip4/127.0.0.1/tcp/0/ws"}
WAIT = 40 if line else 15
if line and os.environ.get("COMEBACK_NS") is None:
    ns = f"comeback{os.getpid()}"
    subprocess.run(["ip", "netns", "add", ns], check=True)
    try:
        for c in (["ip", "link", "set", "lo", "up"], ["tc", "qdisc", "add", "dev", "lo", "root", "netem", "limit", "2000", *line.split()]):
            subprocess.run(["ip", "netns", "exec", ns, *c], check=True)
        sys.exit(subprocess.run(["ip", "netns", "exec", ns, sys.executable, *sys.argv], env=os.environ | {"COMEBACK_NS": ns}).returncode)
    finally:
        subprocess.run(["ip", "netns", "del", ns])


class Peer:
    def __init__(self, who, *more):
        self.events = []
        drop = {"user": "peer", "group": "peer", "extra_groups": []} if os.getuid() == 0 else {}
        self.p = subprocess.Popen([*PROGRAM[who], *more, "--timeout", "150"], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, start_new_session=True, **drop)
        threading.Thread(target=self.read, daemon=True).start()

    def read(self):
        for said in self.p.stdout:
            self.events.append((time.monotonic(), json.loads(said)))

    def wait(self, name, count=1, limit=30):
        until = time.monotonic() + limit
        while time.monotonic() < until:
            got = [(t, e) for t, e in list(self.events) if e["event"] == name]
            if len(got) >= count:
                return got[count - 1]
            time.sleep(0.005)
        return None

    def signal(self, what):
        try:
            os.killpg(self.p.pid, what)
        except ProcessLookupError:
            pass


def trial(client, transport, how):
    run = [Peer("blood", "--mode", "listen", "--transport", transport, "--seed", "07" * 32, "--do", "perf", "--listen", LISTEN[transport])]
    try:
        addr = run[0].wait("listening")[1]["addr"]
        dial = ["--mode", "dial", "--transport", transport, "--seed", "09" * 32, "--peer", addr, "--do", "perf", "--bench", "download", "--bytes", "20000000000000"]
        run.append(Peer(client, *dial))
        first = run[0].wait("connected")
        if not first:
            return "no first connection"
        time.sleep(4 if line else 1.5)
        if how != "alive":
            run[1].signal(signal.SIGKILL if how == "killed" else signal.SIGSTOP)
            time.sleep(0.3)
        # The second only pings, if it can, so that the first has the line.
        run.append(Peer(client, *dial[:-5], "ping", "--count", "1000000"))
        second = run[0].wait("connected", 2)
        if not second:
            return "no second connection"
        if how == "alive":
            time.sleep(WAIT)
            # js's second dialer stops by itself after ten seconds. Only the older connection is ever asked.
            ends = [f"{t - second[0]:.1f} {e['why']}" for t, e in run[0].events if e["event"] == "disconnected" and e["conn"] == first[1]["conn"]]
            return f"ENDED {ends}" if ends else "stay" if run[1].p.poll() is None else "dialer stopped"
        end = run[0].wait("disconnected", 1, WAIT + 20)
        if not end:
            return "over 35"
        return f"{end[0] - second[0]:.2f}" if end[1]["conn"] == first[1]["conn"] else "WRONG ONE ENDED"
    finally:
        for p in run:
            p.signal(signal.SIGCONT)
            p.signal(signal.SIGKILL)


ways = [("quic", "alive"), ("tcp", "alive"), ("ws", "alive")]
if not line:
    ways += [("quic", "killed"), ("quic", "frozen"), ("tcp", "frozen"), ("ws", "frozen")]
ways = [w for w in ways if only in (None, w[0])]
with concurrent.futures.ThreadPoolExecutor(1 if line else 4) as pool:
    jobs = {(t, h, c): [pool.submit(trial, c, t, h) for _ in range(rounds)] for t, h in ways for c in ("go", "rust", "js", "blood")}
    for (t, h, c), runs in jobs.items():
        print(f"{t:5} {h:7} {c:6}", *[r.result() if r.exception() is None else f"failed: {r.exception()!r}" for r in runs], flush=True)
