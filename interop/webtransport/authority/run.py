"""WebTransport with certificates from an authority. In the VM only.   run.py PEERD GOPEER JS_DIR [ROUNDS]

GOPEER is go/main.go with a copy of go-libp2p that gopatch.py has changed. JS_DIR has serve.js and authority.bundle.js, which
is page.js bundled as in ../js/build.sh. Chrome gets the authority through an NSS database in a home directory of its own.
certs.sh makes the certificates.

The flag --webtransport-developer-mode lets Chrome take authorities that didn't come with it, and nothing more:
names, dates, signatures and unknown authorities are checked as ever, which the cases that have to fail show.
"""
import json, os, pathlib, re, signal, subprocess, sys, tempfile

HERE = pathlib.Path(__file__).resolve().parent
PEERD, GO, JS = (str(pathlib.Path(a).resolve()) for a in sys.argv[1:4])
ROUNDS = int(sys.argv[4]) if len(sys.argv) > 4 else 1
work = pathlib.Path(tempfile.mkdtemp(prefix="wt-authority-"))
subprocess.run(["sh", str(HERE / "certs.sh"), str(work)], check=True)
tally, port = {}, 23000


def note(name, ok, text):
    t = tally.setdefault(name, [0, 0])
    t[0] += ok
    t[1] += 1
    if not ok:
        print("FAIL", name, "\n", text[-1500:], flush=True)


def stop(p):
    p.send_signal(signal.SIGTERM)
    return p.communicate(timeout=15)[0]


def started(cmd, find):
    p = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    seen = ""
    for line in p.stdout:
        seen += line
        if m := re.search(find, line):
            return p, m[1]
    raise RuntimeError(seen)


def blood(cert, name=""):
    more = f"/sni/{name}" if name else ""
    cmd = [PEERD, "--mode", "listen", "--seed", "11" * 32, "--timeout", "60", "--do", "echo", "--transport", "webtransport",
           "--listen", f"/ip4/127.0.0.1/udp/0/quic-v1{more}/webtransport"]
    if cert:
        cmd += ["--tls-cert", f"{work}/{cert}.pem", "--tls-key", f"{work}/{cert}.key"]
    return started(cmd, r'"addr": ?"([^"]*webtransport[^"]*)"')


def go(cert, naming="name"):
    global port
    port += 1
    return started([GO, "listen", str(port), f"{work}/{cert}.pem", f"{work}/{cert}.key", naming], r"^listening (\S+)")


def run(cmd, env=None):
    try:
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=70, env=env)
    except subprocess.TimeoutExpired:
        return False, "hung"
    return r.returncode == 0, r.stdout + r.stderr[-500:]


def dial_blood(at, roots, do="echo"):
    ok, out = run([PEERD, "--mode", "dial", "--seed", "22" * 32, "--timeout", "15", "--transport", "webtransport", "--do", do, "--peer", at, "--tls-ca", f"{work}/{roots}.crt"])
    return ok and '"done"' in out, out


def dial_go(at, roots):
    ok, out = run([GO, "dial", at, f"{work}/{roots}.crt"])
    return ok and "done" in out, out


def chrome(at, roots):
    home = pathlib.Path(tempfile.mkdtemp(prefix="wt-home-"))
    if roots:
        for db in (home / ".pki/nssdb", home / ".local/share/pki/nssdb"):
            db.mkdir(parents=True)
            subprocess.run(["certutil", "-N", "--empty-password", "-d", f"sql:{db}"], check=True)
            subprocess.run(["certutil", "-A", "-n", "trial", "-t", "C,,", "-i", f"{work}/{roots}.crt", "-d", f"sql:{db}"], check=True)
    env = dict(os.environ, HOME=str(home), PAGE="authority.bundle.js", BROWSER_FLAGS=f"--webtransport-developer-mode\n--host-resolver-rules=MAP peer.example 127.0.0.1\n--log-net-log={home}/net.json")
    if "/dns4/" in at:
        at = at.replace("localhost", "peer.example")  # Chrome has ideas of its own about localhost.
    ok, out = run([os.environ.get("NODE", "node"), JS + "/serve.js", at, "20", "0"], env)
    if "CERTIFICATE_VERIFY_FAILED" in (home / "net.json").read_text(errors="replace"):
        out += "its log: CERTIFICATE_VERIFY_FAILED\n"
    return ok and "ping count 20" in out and "with 0 hashes" in out, out


def named(at):
    return at.replace("/ip4/127.0.0.1", "/dns4/localhost")


SIDES = {"blood": blood, "go": go}
DIALERS = {"blood": dial_blood, "go": dial_go, "chrome": chrome}
# What the refusal has to say, so that a case doesn't pass for another reason
WHY = {
    "expired": {"blood": "Expired", "go": "expired", "chrome": "CERTIFICATE_VERIFY_FAILED"},
    "wrongname": {"blood": "NameMismatch", "go": "certificate is valid for other.example", "chrome": "CERTIFICATE_VERIFY_FAILED"},
    "unknown": {"blood": "UnknownIssuer", "go": "unknown authority", "chrome": "CERTIFICATE_VERIFY_FAILED"},
    "self": {"blood": "UnknownIssuer", "go": "unknown authority", "chrome": "CERTIFICATE_VERIFY_FAILED"},
    "nochain": {"blood": "UnknownIssuer", "go": "unknown authority", "chrome": "CERTIFICATE_VERIFY_FAILED"},
}

for i in range(ROUNDS):
    for dialer, dial in DIALERS.items():
        for side, listen in SIDES.items():
            if side == dialer == "go" or (dialer, side) == ("chrome", "go"):
                continue
            way = f"{dialer}->{side}"
            for how, change in (("by name", named), ("by address", str)):
                p, at = listen("good")
                ok, out = dial(change(at), "root")
                said = stop(p)
                note(f"{way} {how}", ok and "certhash" not in at, f"{at}\n{out}\n--- listener\n{said}")
                if side == "go":
                    want = 'sni "localhost"' if how == "by name" else 'sni ""'
                    note(f"{way} {how}: server name", want in said, said)
                if i == 0 and dialer == "chrome":
                    print(out.strip(), flush=True)
            for cert, why in WHY.items():
                p, at = listen(cert)
                ok, out = dial(named(at), "root")
                said = stop(p)
                note(f"{way} refuses {cert}", not ok and why[dialer] in out and "connected" not in said, f"{at}\n{out}\n--- listener\n{said}")
                if i == 0 and dialer == "chrome":
                    print(cert, out.strip(), flush=True)
            p, at = listen("good")
            ok, out = dial(named(at), "other")
            said = stop(p)
            note(f"{way} refuses without the authority", not ok and why[dialer] in out, f"{out}\n--- listener\n{said}")
    # The name in the announced address, and a listener that keeps its name to itself
    p, at = blood("good", "localhost")
    for dialer in ("blood", "go"):
        ok, out = DIALERS[dialer](at, "root")
        note(f"{dialer}->blood by /sni", ok and "/sni/localhost/webtransport" in at, f"{at}\n{out}")
    stop(p)
    p, at = go("good", "silent")
    ok, out = dial_blood(named(at), "root")
    stop(p)
    note("blood refuses a go that doesn't name its certificate in Noise", not ok and "SessionFault.Noise" in out, out)
    # Pinned addresses go on as they were, also with an authority at hand.
    p, at = blood(None)
    ok, out = dial_blood(at, "root")
    note("blood->blood pinned", ok and "/certhash/" in at, f"{at}\n{out}")
    ok, out = dial_blood(re.sub("/certhash/[^/]+", "", at), "root")
    note("blood->blood pinned, dialed without the hash", not ok and "Authority" in out, out)
    stop(p)
    # The server sends the intermediate too, and a pinned dial takes one certificate only (alert 48).
    q, good = blood("good")
    ok, out = dial_blood(re.sub(r"/udp/\d+", re.search(r"/udp/\d+", good)[0], at), "root")
    note("blood->blood wrong hash, good certificate", not ok and "code: 304" in out, out)
    stop(q)
    q, good = blood("self")
    ok, out = dial_blood(re.sub(r"/udp/\d+", re.search(r"/udp/\d+", good)[0], at), "self")
    note("blood->blood wrong hash, one certificate that is trusted", not ok and "SessionFault.Certificate }" in out, out)
    stop(q)

for name, (good, all_) in tally.items():
    print(f"{good}/{all_} {name}")
bad = sum(a - g for g, a in tally.values())
print(f"{sum(g for g, _ in tally.values())} of {sum(a for _, a in tally.values())} passed")
sys.exit(bad > 0)
