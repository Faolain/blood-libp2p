#!/usr/bin/env python3
"""Which key exchange Blood and each other implementation agree on over TCP, and that a ping then goes through.

  interop/groups.py --blood BIN --peers DIR [--impls go,rust,js] [--security tls]

`--security noise-hybrid` or `noise-any` does the same for the draft handshake of Noise, with peers that have it.

BIN is a built `p2p.peerd`; DIR has IMPL/peer.sh. Runs only in the VM, on loopback. Each case runs both ways: with Blood as it comes, with Blood
taking one group only, and with a peer that has the others. A case that has to fail is right when it does.
"""
import argparse, json, pathlib, subprocess, sys

SEEDS = ["01" * 32, "02" * 32]


def run(listener, dialer):
    """The dialer's and the listener's lines of a connection, or None where there was none."""
    a = subprocess.Popen([*listener, "--mode", "listen", "--listen", "/ip4/127.0.0.1/tcp/0", "--seed", SEEDS[0], "--timeout", "15"],
                         stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
    try:
        address = None
        for line in a.stdout:
            event = json.loads(line)
            if event.get("event") in ("listening", "ready") and (event.get("addrs") or event.get("addr")):
                address = event.get("addr") or event["addrs"][0]
                break
        if not address:
            sys.exit(f"no address from {listener[:3]}")
        b = subprocess.run([*dialer, "--mode", "dial", "--peer", address, "--seed", SEEDS[1], "--timeout", "10"],
                           stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, timeout=30)
        theirs = [json.loads(x) for x in b.stdout.splitlines() if x.startswith("{")]
    finally:
        a.terminate()
        rest, _ = a.communicate(timeout=10)
    ours = [json.loads(x) for x in rest.splitlines() if x.startswith("{")]
    return theirs, ours, b.returncode


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--blood", required=True)
    p.add_argument("--peers", type=pathlib.Path, required=True)
    p.add_argument("--impls", default="blood,go,rust,js")
    p.add_argument("--security", default="tls")
    a = p.parse_args()
    wrong = 0
    for impl in a.impls.split(","):
        for groups in ["", "X25519MLKEM768", "X25519", "P-256"] if a.security == "tls" else [""]:
            ours = [a.blood, "--security", a.security, *(["--groups", groups] if groups else [])]
            # The js peer that was given the draft has it in the place of `noise`.
            theirs = [a.blood if impl == "blood" else str(a.peers / impl / "peer.sh"), "--security", "noise" if impl.startswith("js") and a.security != "tls" else a.security]
            if impl != "blood":
                theirs = ["sh", *theirs]
            for blood_dials in (True, False):
                dialer, listener, code = run(theirs, ours) if blood_dials else run(ours, theirs)
                mine = dialer if blood_dials else listener
                agreed = [e["key_exchange"] for e in mine if e.get("event") == "connected"]
                pings = sum(e.get("event") in ("pong", "ping") for e in dialer)
                ok = code == 0 and pings > 0
                got = agreed[0] if agreed else "no connection"
                if not ok and groups in ("", "X25519"):
                    wrong += 1
                print(f"{impl:8} {'blood dials' if blood_dials else 'blood listens':14} blood takes {groups or 'its default':15} -> {got:15} {'pings' if ok else 'fails'}", flush=True)
    return wrong


if __name__ == "__main__":
    sys.exit(main())
