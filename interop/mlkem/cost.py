#!/usr/bin/env python3
"""What post-quantum key exchange costs a connection between two Blood nodes on loopback over TCP.

  interop/mlkem/cost.py BIN [--base OLD] [--rounds 5] [--count 1000]

BIN is a built `p2p.peerd`; OLD is an earlier build to compare the plain cases with. For each kind of connection: the time from the dial until streams
can open (the median of each round, then the median round and the range), and the bytes each side sent until the first pong, counted by a proxy. The kinds take turns.
"""
import argparse, json, socket, statistics, subprocess, threading

KINDS = {
    "tls X25519": ["--security", "tls", "--groups", "X25519"],
    "tls X25519MLKEM768": ["--security", "tls"],
    "noise": ["--security", "noise"],
    "noise hybrid": ["--security", "noise-hybrid"],
}


def listener(binary, kind, job):
    p = subprocess.Popen([binary, "--mode", "listen", "--do", job, "--seed", "01" * 32, "--timeout", "120", *kind], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
    addr = json.loads(p.stdout.readline())["addr"]
    # A pipe that nobody reads fills up, and the listener would wait for it.
    threading.Thread(target=p.stdout.read, daemon=True).start()
    return p, addr


def dial(binary, kind, job, addr, *more):
    out = subprocess.run([binary, "--mode", "dial", "--do", job, "--seed", "02" * 32, "--peer", addr, "--timeout", "60", *more, *kind], stdout=subprocess.PIPE, text=True, check=True).stdout
    return [json.loads(x) for x in out.splitlines()]


def median(binary, kind, count):
    p, addr = listener(binary, kind, "perf")
    try:
        said = dial(binary, kind, "perf", addr, "--bench", "connect", "--count", str(count))
        return next(e["latency_us"]["median"] for e in said if e["event"] == "perf")
    finally:
        p.terminate()
        p.wait()


def sent(binary, kind):
    """Bytes each side had sent when the first pong was in: (dialer, listener)"""
    p, addr = listener(binary, kind, "ping")
    part = addr.split("/")
    behind = int(part[4])
    door = socket.create_server(("127.0.0.1", 0))
    counts = [0, 0]

    def serve():
        a, _ = door.accept()
        b = socket.create_connection(("127.0.0.1", behind))

        def move(x, y, i):
            try:
                while data := x.recv(65536):
                    counts[i] += len(data)
                    y.sendall(data)
                y.shutdown(socket.SHUT_WR)
            except OSError:
                pass
        for t in [threading.Thread(target=move, args=x, daemon=True) for x in ((a, b, 0), (b, a, 1))]:
            t.start()

    threading.Thread(target=serve, daemon=True).start()
    part[4] = str(door.getsockname()[1])
    try:
        dial(binary, kind, "ping", "/".join(part), "--count", "1")
    finally:
        p.terminate()
        p.wait()
    return tuple(counts)


def main():
    a = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    a.add_argument("bin")
    a.add_argument("--base")
    a.add_argument("--rounds", type=int, default=5)
    a.add_argument("--count", type=int, default=1000)
    a = a.parse_args()
    cases = [(name, a.bin, kind) for name, kind in KINDS.items()]
    if a.base:
        cases += [("before: tls", a.base, ["--security", "tls"]), ("before: noise", a.base, ["--security", "noise"])]
    times = {name: [] for name, _, _ in cases}
    for _ in range(a.rounds):
        for name, binary, kind in cases:
            times[name].append(median(binary, kind, a.count))
    for name, binary, kind in cases:
        t = times[name]
        d, l = sent(binary, kind)
        print(f"{name:20} {statistics.median(t):8.0f} us ({min(t):.0f} to {max(t):.0f})   dialer {d} B, listener {l} B")


if __name__ == "__main__":
    main()
