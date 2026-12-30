#!/usr/bin/env python3
"""trials.py [--impls blood,go,js] [--only TEXT] [--big BYTES]: every pair of peers asks and answers over HTTP, on streams
and as web servers (`--web`), and logs in. Prints a table, and writes out/trials.json. Runs in the VM, after `build`."""
import argparse, hashlib, json, os, subprocess, sys, tempfile, time
from concurrent.futures import ThreadPoolExecutor

HERE = os.path.dirname(os.path.abspath(__file__))
HOME = os.environ.get("HTTP_HOME", "/srv/interop/http")
NODE = os.environ.get("NODE", "/opt/node/bin/node")
OPEN, CLOSED = "/interop/http/1.0.0", "/interop/private/1.0.0"
CMD = {"blood": [HOME + "/bin/peer-blood", "--do", "http"], "go": [HOME + "/bin/peer-go"], "js": [NODE, HERE + "/peers/js/peer.js"]}
CMD["curl"] = []  # over HTTPS only
CMD["node"] = CMD["js"] + ["--via", "agent"]  # node's own HTTP client over a stream of js-libp2p. It has no login.


def known(server, client, trial, web):
    """Faults of others: @libp2p/http 2.0.6 writes chunk sizes in decimal on a stream, and its login there signs a host with a port that it
    doesn't send. go-libp2p 0.55.0 refuses a login over HTTPS whose host has a port, which its own client and js send. js 3.6.2 resets small requests of go without a body before any handler sees them; nobody knows why."""
    if web:
        return server == "go" and (client == "js" and ("login" in trial and trial != "no login" or "token" in trial or trial == "client's key wrong") or client == "go" and trial == "login")
    if (server, client) == ("js", "go"):
        return trial in ("plain", "error 500", "error 404", "large answer", "answer as it comes", "50 in a row", "found by its name")
    return client == "js" and trial in ("request in pieces", "echo", "login")


def body(n):
    return bytes(i % 251 for i in range(251)) * (n // 251) + bytes(i % 251 for i in range(n % 251))


def lines(text):
    out = []
    for l in text.splitlines():
        try:
            out.append(json.loads(l))
        except ValueError:
            out.append({"event": "noise", "text": l})
    return out


class Server:
    def __init__(self, impl, opts, web=None):
        self.impl = impl
        self.log = tempfile.NamedTemporaryFile("w+", prefix="http-", suffix=".log")
        cmd = CMD[impl] + ["--mode", "listen", "--names", "x.test,localhost", "--timeout", "600"] + opts
        if web:
            cmd += ["--listen", "/ip4/127.0.0.1/tcp/0," + web, "--tls-cert", HOME + "/web/cert.pem", "--tls-key", HOME + "/web/key.pem"]
        self.p = subprocess.Popen(cmd, stdout=self.log, stderr=subprocess.STDOUT)
        self.addr, self.web, self.peer = "", "", ""
        for _ in range(100):
            time.sleep(0.1)
            for l in lines(open(self.log.name).read()):
                if l["event"] == "listening":
                    self.peer = l["peer"]
                    if "/http" in l["addr"]:
                        self.web = "https://localhost:" + l["addr"].split("/tcp/")[1].split("/")[0]
                    else:
                        self.addr = l["addr"]
            if self.addr and (self.web or not web):
                return
        sys.exit(f"{impl} doesn't listen: " + open(self.log.name).read())

    def stop(self):
        self.p.terminate()
        self.p.wait()


def curl(server, opts, timeout):
    """curl's answer as one of our peers would print it"""
    o = dict(zip(opts[::2], opts[1::2]))
    out = []
    for _ in range(int(o.get("--count", 1))):
        cmd = ["curl", "-s", "--cacert", HOME + "/web/ca.pem", "-m", str(timeout), "-w", "\n%{http_code} %{content_type} %{time_starttransfer} %{time_total}", server.web + o["--target"]]
        if "--body" in o:
            cmd += ["-X", o["--method"], "--data-binary", "@-"] + (["-H", "Transfer-Encoding: chunked"] if o["--body"] == "pieces" else [])
        r = subprocess.run(cmd, capture_output=True, input=body(int(o.get("--bytes", 0))))
        if r.returncode:
            return out + [{"event": "error", "message": f"curl {r.returncode}"}]
        d, tail = r.stdout.rsplit(b"\n", 1)
        code, *kind, first, total = tail.decode().split()
        out.append({"event": "http", "status": int(code), "type": " ".join(kind), "bytes": len(d), "sha256": hashlib.sha256(d).hexdigest(), "first_ms": float(first) * 1000, "all_ms": float(total) * 1000, **({"text": d.decode()} if len(d) <= 300 else {})})
    return out + [{"event": "done"}]


def ask(impl, server, opts, web, timeout=60):
    """Runs a client and answers its lines."""
    if impl == "curl":
        return curl(server, opts, timeout)
    cmd = CMD[impl] + ["--mode", "dial", "--peer", server.web if web else server.addr, "--timeout", str(timeout), "--tls-ca", HOME + "/web/ca.pem"]
    if impl == "blood":
        cmd += ["--seed", os.urandom(32).hex()]
    if "--count" not in opts:
        cmd += ["--count", "1"]
    if impl in ("js", "node"):
        i = cmd.index("--tls-ca")
        del cmd[i:i + 2]
    env = dict(os.environ, NODE_EXTRA_CA_CERTS=HOME + "/web/ca.pem")
    r = subprocess.run(cmd + opts, capture_output=True, text=True, timeout=timeout + 30, env=env)
    return lines(r.stdout)


def trials(big, web):
    name = ["--host", "localhost" if web else "x.test"]
    d = body(big)
    count = f"{big} {hashlib.sha256(d).hexdigest()}"
    whole = hashlib.sha256(d).hexdigest()
    got = lambda **want: lambda out: all(any(x["event"] == "http" for x in out) and all(x.get(k) == v for k, v in want.items()) for x in out if x["event"] == "http") and any(x["event"] == "done" for x in out)
    broke = lambda out: any(x["event"] == "error" for x in out) and not any(x["event"] == "done" for x in out)
    refused = lambda out: broke(out) or not any(x.get("status") == 200 for x in out)
    # Not that a client gave up before it had sent its proof
    turned_away = lambda out: any(x.get("status") in (400, 401) for x in out) and not any(x.get("status") == 200 or x["event"] == "error" for x in out)

    def slow(out):
        x = [x for x in out if x["event"] == "http"]
        return bool(x) and x[0]["text"] == "piece 0\npiece 1\npiece 2\n" and x[0]["all_ms"] - x[0]["first_ms"] >= 400

    def times(n, **want):
        return lambda out: got(**want)(out) and sum(x["event"] == "http" for x in out) == n

    o, c = lambda p: ["--target", OPEN + p], ["--target", CLOSED + "/who"]
    n = str(big)
    yield "plain", o("/hello"), got(status=200, type="text/plain"), []
    yield "error 500", o("/fail"), got(status=500, text="it failed"), []
    yield "error 404", o("/nothing"), got(status=404), []
    yield "found by its name", ["--find", OPEN, "--target", "/hello"], got(status=200, type="text/plain"), []
    yield "large answer", o("/bytes/" + n), got(status=200, sha256=whole), []
    yield "large request", o("/count") + ["--method", "POST", "--body", "sized", "--bytes", n], got(status=200, text=count), []
    yield "request in pieces", o("/count") + ["--method", "POST", "--body", "pieces", "--bytes", n], got(status=200, text=count), []
    yield "echo", o("/echo") + ["--method", "POST", "--body", "pieces", "--bytes", n], got(status=200, sha256=whole), []
    yield "answer as it comes", o("/slow"), slow, []
    yield "answer cut short", o("/abort"), broke, []
    yield "50 in a row", o("/hello") + ["--count", "50"], times(50, status=200), []
    yield "login", c + ["--login", "1"], got(status=200), []
    yield "login by name", c + ["--login", "1"] + name, got(status=200), []
    yield "login, 5 in a row", c + ["--login", "1", "--count", "5"] + name, times(5, status=200), []
    yield "no login", c, refused, []
    yield "client's key wrong", c + ["--login", "wrong"] + name, turned_away, []
    yield "wrong host", c + ["--login", "1", "--host", "evil.test"], refused, []
    yield "token has expired", c + ["--login", "1", "--count", "2", "--pause", "2500"] + name, times(2, status=200), ["--token", "1"]
    yield "server's key wrong", c + ["--login", "1"] + name, refused, ["--login", "wrong"]


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--impls", default="blood,go,js,node,curl", help="node and curl only ask")
    p.add_argument("--only", default="")
    p.add_argument("--big", type=int, default=5_000_000)
    p.add_argument("--web", action="store_true")
    p.add_argument("--all", action="store_true", help="also those where our peer has no part")
    a = p.parse_args()
    impls = a.impls.split(",")
    web = "/ip4/127.0.0.1/tcp/0/tls/http" if a.web else None
    todo = [t for t in trials(a.big, a.web) if a.only in t[0]]
    servers = {}
    for impl in [x for x in impls if x not in ("node", "curl")]:
        for opts in {tuple(t[3]) for t in todo}:
            # Only go's peer can lie as a server.
            if impl == "go" or "wrong" not in opts:
                servers[impl, opts] = Server(impl, list(opts), web)
    pairs = [(s, c) for s in impls if s not in ("node", "curl") for c in impls if (c != "node" if a.web else c != "curl") and (a.all or "blood" in (s, c))]
    results = []

    def one(job):
        (s, c), (name, opts, good, sopts) = job
        server = servers.get((s, tuple(sopts)))
        if not server or c in ("node", "curl") and CLOSED + "/who" in opts and "--login" in opts:
            return None
        if name == "found by its name" and c not in ("blood", "go"):
            # The others have nothing that reads the list.
            return None
        if a.web and c == "js" and name == "wrong host":
            # fetch sets the host itself.
            return None
        try:
            out = ask(c, server, opts, a.web)
        except subprocess.TimeoutExpired:
            out = [{"event": "error", "message": "it hangs"}]
        codes = [x.get("status") for x in out if x["event"] == "http"]
        if name == "no login" and s == "blood" and not a.web:
            # On a stream our server knows who asks.
            ok = codes == [200]
        elif name == "token has expired" and c == "js":
            # @libp2p/http leaves it to the application to try again.
            ok = codes in ([200, 401], [200, 400])
        else:
            ok = good(out)
        return {"server": s, "client": c, "trial": name, "ok": ok, "out": [x for x in out if x["event"] in ("http", "error", "noise")][-2:]}

    with ThreadPoolExecutor(3) as pool:
        results = [r for r in pool.map(one, [(x, t) for t in todo for x in pairs]) if r]
    for s in servers.values():
        s.stop()
    print(f"{'client to server':22}" + "".join(f"{c + ' ' + s:>12}" for s, c in pairs))
    for t in todo:
        row = {(r["server"], r["client"]): r["ok"] for r in results if r["trial"] == t[0]}
        print(f"{t[0]:22}" + "".join(f"{'-' if x not in row else 'ok' if row[x] else 'known' if known(x[0], x[1], t[0], a.web) else 'FAILED':>12}" for x in pairs))
    for r in results:
        if not r["ok"] and not known(r["server"], r["client"], r["trial"], a.web):
            print(r["trial"], r["client"], "to", r["server"], json.dumps(r["out"])[:600])
    os.makedirs(HOME + "/out", exist_ok=True)
    json.dump(results, open(HOME + "/out/trials.json", "w"), indent=1)
    sys.exit(any(not r["ok"] and not known(r["server"], r["client"], r["trial"], a.web) for r in results))


main()
