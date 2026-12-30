#!/usr/bin/env python3
"""Blood's peer over TLS with OpenSSL (3.5 or newer) as the other side, which takes only the groups it is told to.

  interop/mlkem/tls/run.py BLOOD_PEER [ROUNDS]

Runs only in the VM, on loopback. A `*` in OpenSSL's group list marks a share that its hello carries, so that `*X25519:X25519MLKEM768` knows the hybrid
group but doesn't send a share for it. The certificate is made with the `openssl` tool as the libp2p TLS spec says.
"""
import json, pathlib, subprocess, sys, tempfile

HERE = pathlib.Path(__file__).resolve().parent
BOTH = "X25519MLKEM768"


def sh(*a, stdin=None):
    return subprocess.run(a, input=stdin, stdout=subprocess.PIPE, check=True).stdout


def certificate(at):
    """A P-256 certificate whose libp2p extension names an Ed25519 host key"""
    sh("openssl", "genpkey", "-algorithm", "ed25519", "-out", f"{at}/host.pem")
    sh("openssl", "genpkey", "-algorithm", "EC", "-pkeyopt", "ec_paramgen_curve:P-256", "-out", f"{at}/key.pem")
    host = b"\x08\x01\x12\x20" + sh("openssl", "pkey", "-in", f"{at}/host.pem", "-pubout", "-outform", "DER")[-32:]
    spki = sh("openssl", "pkey", "-in", f"{at}/key.pem", "-pubout", "-outform", "DER")
    pathlib.Path(at, "text").write_bytes(b"libp2p-tls-handshake:" + spki)
    sig = sh("openssl", "pkeyutl", "-sign", "-inkey", f"{at}/host.pem", "-rawin", "-in", f"{at}/text")
    der = lambda tag, b: bytes([tag, len(b)]) + b
    ext = der(0x30, der(4, host) + der(4, sig))
    # The tool's own configuration would add basicConstraints as a critical extension, which libp2p has no use for.
    pathlib.Path(at, "conf").write_text("[req]\ndistinguished_name = dn\nx509_extensions = ext\n[dn]\n[ext]\n1.3.6.1.4.1.53594.1.1 = critical,DER:" + ext.hex(":") + "\n")
    sh("openssl", "req", "-new", "-x509", "-config", f"{at}/conf", "-key", f"{at}/key.pem", "-subj", "/CN=interop", "-days", "2", "-out", f"{at}/cert.pem")
    # The peer ID: base58 of an identity multihash of the key
    n, out = int.from_bytes(b"\x00\x24" + host, "big"), ""
    while n:
        n, r = divmod(n, 58)
        out = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"[r] + out
    return "1" + out


def connected(lines):
    for line in lines.splitlines():
        if line.startswith("{") and (e := json.loads(line)).get("event") == "connected":
            return e["key_exchange"]


def once(tool, blood, at, peer, blood_dials, theirs, ours):
    creds = [f"{at}/cert.pem", f"{at}/key.pem"]
    mine = [blood, "--security", "tls", "--seed", "01" * 32, "--timeout", "3", *(["--groups", ours] if ours else [])]
    if blood_dials:
        a = subprocess.Popen([tool, "listen", theirs, *creds], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
        port = a.stdout.readline().strip()
        b = subprocess.run([*mine, "--mode", "dial", "--peer", f"/ip4/127.0.0.1/tcp/{port}/p2p/{peer}"], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
        said, blood_said = a.communicate(timeout=10)[0], b.stdout
    else:
        b = subprocess.Popen([*mine, "--mode", "listen", "--listen", "/ip4/127.0.0.1/tcp/0"], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
        port = json.loads(b.stdout.readline())["addrs"][0].split("/")[4]
        said = subprocess.run([tool, "dial", theirs, *creds, port], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True).stdout
        b.terminate()
        blood_said = b.communicate(timeout=10)[0]
    return said.strip() or "nothing", connected(blood_said)


def main():
    blood, rounds = sys.argv[1], int(sys.argv[2]) if len(sys.argv) > 2 else 1
    wrong = 0
    with tempfile.TemporaryDirectory() as at:
        tool = f"{at}/peer"
        sh("cc", "-O2", "-Wall", "-o", tool, str(HERE / "peer.c"), "-I/usr/local/include", "-L/usr/local/lib", "-Wl,-rpath,/usr/local/lib", "-lssl", "-lcrypto")
        peer = certificate(at)
        cases = [  # Blood dials?, OpenSSL's groups, Blood's, the group to expect, HelloRetryRequests
            (True, BOTH, "", BOTH, 0), (False, BOTH, "", BOTH, 0),
            (True, BOTH, BOTH, BOTH, 0), (False, BOTH, BOTH, BOTH, 0),
            (True, "X25519", "", "X25519", 0), (False, "X25519", "", "X25519", 0),
            (True, "P-256", "", "P-256", 1), (False, "P-256", "", "P-256", 0),
            (False, "*X25519:X25519MLKEM768", "", BOTH, 1), (False, "*P-256:X25519", "", "P-256", 0), (False, "*P-384:P-256", "", "P-256", 1),
            (True, "X448", "", None, 0), (True, "X25519", BOTH, None, 0), (False, "X25519", BOTH, None, 0),
        ]
        for dials, theirs, ours, want, retries in cases:
            for i in range(rounds):
                said, group = once(tool, blood, at, peer, dials, theirs, ours)
                name = {"secp256r1": "P-256", "prime256v1": "P-256", "x25519": "X25519"}.get(said.split(",")[0], said.split(",")[0])
                ok = group == want and (want is None or name == want and f", {retries} retries, yamux ping answered" in said)
                wrong += not ok
                if i == 0 or not ok:
                    print(f"{'right' if ok else 'WRONG'}: blood {'dials' if dials else 'listens'}, OpenSSL takes {theirs}, Blood {ours or 'its default'}: {group}; OpenSSL says {said}", flush=True)
    print(f"{len(cases) * rounds} connections, {wrong} wrong")
    return wrong != 0


if __name__ == "__main__":
    sys.exit(main())
