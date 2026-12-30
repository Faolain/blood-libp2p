#!/usr/bin/env python3
"""Checks pkg/mlkem against NIST's ACVP vectors, Wycheproof, CCTV and OpenSSL. Runs in the VM only: it uses other people's data and code.

  check.py build            builds the tool out of interop/mlkem/tool and pkg/mlkem
  check.py vectors DIR      every ML-KEM-768 case of the files in DIR (see FILES)
  check.py write DIR        writes pkg/mlkem/vector_tests.blood from them
  check.py openssl ROUNDS   random keys, both ways, and altered ciphertexts, with libcrypto 3.5 or later (LIBCRYPTO)
  check.py taint            has Valgrind look for branches and addresses that depend on a secret
  check.py time ROUNDS      microseconds per operation, for us and for OpenSSL
  check.py wasm ...         the same for a WebAssembly build in Node, such as: check.py wasm vectors DIR
  check.py arm ...          and for one for arm64 Linux in qemu-aarch64, with the C library of gcc-aarch64-linux-gnu
  check.py trace QEMU N     compares where the arm64 build goes and what it touches for N secrets each. QEMU is the source of qemu 9 or later with
                            qemu-aarch64 in its folder `build`, made by: configure --target-list=aarch64-linux-user --enable-plugins
"""
import collections, ctypes, hashlib, json, os, pathlib, re, secrets, shutil, subprocess, sys, tempfile, time

HERE = pathlib.Path(__file__).resolve().parent
ROOT = HERE.parent.parent
WORK = pathlib.Path(os.environ.get("MLKEM_WORK", "/tmp/blood-mlkem"))
TOOL = [WORK / "mlkemtool"]
FILES = """from github.com/usnistgov/ACVP-Server gen-val/json-files: ML-KEM-keyGen-FIPS203-internalProjection.json, ML-KEM-encapDecap-FIPS203-internalProjection.json
from github.com/C2SP/wycheproof testvectors_v1: wp-mlkem_768_*.json; from github.com/C2SP/CCTV ML-KEM/unluckysample: unlucky-768.txt"""


def workspace(name):
    """A fresh one with pkg/mlkem and interop/mlkem/NAME in it"""
    ws = pathlib.Path(tempfile.mkdtemp(prefix="blood-mlkem-"))
    (ws / "pkg").mkdir()
    shutil.copy(ROOT / "workspace.blood", ws)
    shutil.copytree(ROOT / "pkg/mlkem", ws / "pkg/mlkem")
    shutil.copytree(HERE / name, ws / "pkg" / ("mlkem" + name))
    subprocess.run(["blood", "pkg", "lock"], cwd=ws, check=True)
    return ws


def build():
    WORK.mkdir(parents=True, exist_ok=True)
    subprocess.run(["blood", "build", "p2p.mlkemtool.main", "--release", "-o", TOOL[0]], cwd=workspace("tool"), check=True)


def ask(lines):
    out = subprocess.run(TOOL, input="\n".join(lines) + "\n", capture_output=True, text=True, check=True).stdout.splitlines()
    assert len(out) == len(lines), (len(out), len(lines))
    return out


class Tally:
    def __init__(self): self.asked, self.wanted = [], []
    def add(self, name, line, want): self.asked.append(line); self.wanted.append((name, want.lower()))
    def run(self):
        got, groups, bad = ask(self.asked), {}, 0
        for (name, want), have in zip(self.wanted, got):
            ok = have == want
            groups.setdefault(name, [0, 0])[0 if ok else 1] += 1
            bad += not ok
        for name, (good, wrong) in groups.items(): print(f"{name:<44} {good} right, {wrong} wrong")
        return bad


def vectors(folder):
    t, folder = Tally(), pathlib.Path(folder)
    for g in json.loads((folder / "ML-KEM-keyGen-FIPS203-internalProjection.json").read_text())["testGroups"]:
        if g["parameterSet"] == "ML-KEM-768":
            for x in g["tests"]: t.add("ACVP keyGen", f"keygen {x['d']}{x['z']}", f"{x['ek']} {x['dk']}")
    for g in json.loads((folder / "ML-KEM-encapDecap-FIPS203-internalProjection.json").read_text())["testGroups"]:
        if g["parameterSet"] != "ML-KEM-768": continue
        for x in g["tests"]:
            match g["function"]:
                case "encapsulation":
                    t.add("ACVP encapsulation", f"encaps {x['ek']} {x['m']}", f"{x['c']} {x['k']}")
                    t.add("ACVP encapsulation, back", f"decaps {x['dk']} {x['c']}", x["k"])
                case "decapsulation": t.add("ACVP decapsulation: " + x["reason"], f"decaps {x['dk']} {x['c']}", x["k"])
                case "encapsulationKeyCheck": t.add("ACVP encapsulation key check", f"ek {x['ek']}", "ok" if x["testPassed"] else "bad")
                case "decapsulationKeyCheck": t.add("ACVP decapsulation key check", f"dk {x['dk']}", "ok" if x["testPassed"] else "bad")
    seeds, other = [], 0
    for f in sorted(folder.glob("wp-*.json")):
        for g in json.loads(f.read_text())["testGroups"]:
            for x in g["tests"]:
                good = x["result"] == "valid"
                name = f"Wycheproof {f.stem[13:]} {x['result']}"
                if g["type"] == "MLKEMKeyGen": t.add(name, "keygen " + x["seed"], f"{x['ek']} {x['dk']}")
                elif g["type"] == "MLKEMEncapsTest": t.add(name, f"encaps {x['ek']} {x['m']}", f"{x['c']} {x['K']}" if good else "bad")
                elif g["type"] == "MLKEMDecapsValidationTest": t.add(name, f"decaps {x['dk']} {x['c']}", x["K"] if good else "bad")
                elif len(x["seed"]) == 128: seeds.append((name, x, good))
                else: other += 1
    for (name, x, good), key in zip(seeds, ask(["keygen " + x["seed"] for _, x, _ in seeds])):
        ek, dk = key.split(" ")
        if good: t.add(name + ", key", "keygen " + x["seed"], f"{x['ek']} {dk}")
        t.add(name, f"decaps {dk} {x['c']}", x["K"] if good else "bad")
    print(f"{other} cases with a seed of another length don't apply: the type of ours says 64 bytes")
    u = dict(line.split(" = ") for line in (folder / "unlucky-768.txt").read_text().splitlines() if " = " in line)
    # Its key pair is from the draft of 2023, which hashed d without the byte k, so only what comes after the key counts.
    t.add("CCTV unlucky sampling", f"encaps {u['ek']} {u['m']}", f"{u['c']} {u['K']}")
    t.add("CCTV unlucky sampling", f"decaps {u['dk']} {u['c']}", u["K"])
    return t.run()


def write(folder):
    """The few of them that pkg/mlkem keeps. Long outputs are there as SHA-256."""
    folder = pathlib.Path(folder)
    sha = lambda h: hashlib.sha256(bytes.fromhex(h)).hexdigest()
    groups = lambda f: {g.get("function"): g["tests"] for g in json.loads((folder / f).read_text())["testGroups"] if g["parameterSet"] == "ML-KEM-768"}
    keys = groups("ML-KEM-keyGen-FIPS203-internalProjection.json")[None]
    more = groups("ML-KEM-encapDecap-FIPS203-internalProjection.json")
    u = dict(line.split(" = ") for line in (folder / "unlucky-768.txt").read_text().splitlines() if " = " in line)
    first = lambda tests, good: next(x for x in tests if x["testPassed"] == good)
    rows = lambda lines: "".join(f"    [{', '.join(chr(34) + w.lower() + chr(34) for w in line)}]\n" for line in lines)
    out = f"""/// Written by `interop/mlkem/check.py write`: NIST's ACVP vectors for ML-KEM-768 (usnistgov/ACVP-Server, FIPS203), and the
/// "unlucky" one of C2SP/CCTV, whose matrix takes more than 575 bytes of SHAKE128. All other cases are run by `check.py vectors`.
namespace p2p.mlkem

/// d and z, then the SHA-256 of the encapsulation key and that of the decapsulation key
priv const KEYS: [[str; 3]; {len(keys)}] = [
{rows((x["d"] + x["z"], sha(x["ek"]), sha(x["dk"])) for x in keys)}]

/// Encapsulation key, m, the SHA-256 of the ciphertext, and the secret
priv const SEALED: [[str; 4]; 3] = [
{rows([(x["ek"], x["m"], sha(x["c"]), x["k"]) for x in more["encapsulation"][:2]] + [(u["ek"], u["m"], sha(u["c"]), u["K"])])}]

/// Decapsulation key, ciphertext and secret: a good one, a changed one, whose secret is the one of a refusal, and the unlucky one
priv const OPENED: [[str; 3]; 3] = [
{rows([(x["dk"], x["c"], x["k"]) for x in (first(more["decapsulation"], True), first(more["decapsulation"], False))] + [(u["dk"], u["c"], u["K"])])}]

/// An encapsulation key with a coefficient of q or more, and a decapsulation key with another hash
priv const BAD_EK: str = "{first(more["encapsulationKeyCheck"], False)["ek"].lower()}"
priv const BAD_DK: str = "{first(more["decapsulationKeyCheck"], False)["dk"].lower()}"

test "NIST's key generation vectors" {{
    for k in KEYS {{
        let seed: [u8; 64] = [0; 64]
        let _ = std.slice.copy_bytes(mut seed, mlkt_hex(k[0]))
        let (ek, dk) = mlkem768_keygen_from_seed(seed)
        assert mlkt_sha256_is(ek.to_bytes(), k[1]) && mlkt_sha256_is(dk.to_bytes(), k[2])
    }}
}}

test "NIST's encapsulation vectors, and one with unlucky sampling" {{
    for s in SEALED {{
        let m: [u8; 32] = [0; 32]
        let _ = std.slice.copy_bytes(mut m, mlkt_hex(s[1]))
        let .Ok(ek) = try Mlkem768EncapsKey.from_bytes(mlkt_hex(s[0])) else {{ assert false }}
        let (ct, ss) = mlkem768_encaps_deterministic(ek, m)
        assert mlkt_sha256_is(ct, s[2]) && mlkt_is_hex(ss, s[3])
    }}
}}

test "NIST's decapsulation vectors, and one with unlucky sampling" {{
    for o in OPENED {{
        let .Ok(dk) = try Mlkem768DecapsKey.from_bytes(mlkt_hex(o[0])) else {{ assert false }}
        assert mlkt_is_hex(mlkem768_decaps(dk, mlkt_hex(o[1])) ?? [0; 32], o[2])
    }}
}}

test "keys that NIST calls invalid" {{
    assert mlkt_is_err<Mlkem768EncapsKey>(try Mlkem768EncapsKey.from_bytes(mlkt_hex(BAD_EK)), .InvalidEncapsKey)
    assert mlkt_is_err<Mlkem768DecapsKey>(try Mlkem768DecapsKey.from_bytes(mlkt_hex(BAD_DK)), .InvalidDecapsKey)
}}
"""
    (ROOT / "pkg/mlkem/vector_tests.blood").write_text(out)


class OpenSsl:
    def __init__(self):
        c = self.c = ctypes.CDLL(os.environ.get("LIBCRYPTO", "/usr/local/lib/libcrypto.so.4"))
        for f in ("EVP_PKEY_Q_keygen", "EVP_PKEY_new_raw_public_key_ex", "EVP_PKEY_new_raw_private_key_ex", "EVP_PKEY_CTX_new_from_pkey"):
            getattr(c, f).restype = ctypes.c_void_p
        c.OpenSSL_version.restype = ctypes.c_char_p
        self.version = c.OpenSSL_version(0).decode()

    def raw(self, call, key, size):
        b, n = ctypes.create_string_buffer(size), ctypes.c_size_t(size)
        assert call(ctypes.c_void_p(key), b, ctypes.byref(n)) == 1 and n.value == size
        return b.raw

    def generate(self):
        k = self.c.EVP_PKEY_Q_keygen(None, None, b"ML-KEM-768")
        assert k
        return k, self.raw(self.c.EVP_PKEY_get_raw_public_key, k, 1184), self.raw(self.c.EVP_PKEY_get_raw_private_key, k, 2400)

    def public(self, ek): return self.c.EVP_PKEY_new_raw_public_key_ex(None, b"ML-KEM-768", None, ek, ctypes.c_size_t(len(ek)))
    def private(self, dk): return self.c.EVP_PKEY_new_raw_private_key_ex(None, b"ML-KEM-768", None, dk, ctypes.c_size_t(len(dk)))
    def free(self, k): self.c.EVP_PKEY_free(ctypes.c_void_p(k))

    def encaps(self, key):
        x = ctypes.c_void_p(self.c.EVP_PKEY_CTX_new_from_pkey(None, ctypes.c_void_p(key), None))
        ct, ss, n, m = ctypes.create_string_buffer(1088), ctypes.create_string_buffer(32), ctypes.c_size_t(1088), ctypes.c_size_t(32)
        assert self.c.EVP_PKEY_encapsulate_init(x, None) == 1 and self.c.EVP_PKEY_encapsulate(x, ct, ctypes.byref(n), ss, ctypes.byref(m)) == 1
        self.c.EVP_PKEY_CTX_free(x)
        return ct.raw, ss.raw

    def decaps(self, key, ct):
        x = ctypes.c_void_p(self.c.EVP_PKEY_CTX_new_from_pkey(None, ctypes.c_void_p(key), None))
        ss, m = ctypes.create_string_buffer(32), ctypes.c_size_t(32)
        assert self.c.EVP_PKEY_decapsulate_init(x, None) == 1 and self.c.EVP_PKEY_decapsulate(x, ss, ctypes.byref(m), ct, ctypes.c_size_t(len(ct))) == 1
        self.c.EVP_PKEY_CTX_free(x)
        return ss.raw


def spoil(ct):
    b = bytearray(ct)
    b[secrets.randbelow(len(b))] ^= 1 << secrets.randbelow(8)
    return bytes(b)


def openssl(rounds):
    o, t = OpenSsl(), Tally()
    print(o.version)
    seeds = [secrets.token_hex(64) for _ in range(rounds)]
    ours = [a.split(" ") for a in ask(["keygen " + s for s in seeds])]
    for ek, dk in ours:  # our keys, their encapsulation
        pub = o.public(bytes.fromhex(ek))
        assert pub, "OpenSSL refuses our key"
        ct, ss = o.encaps(pub)
        t.add("we open what OpenSSL sealed to our key", f"decaps {dk} {ct.hex()}", ss.hex())
        key, bad = o.private(bytes.fromhex(dk)), spoil(ct)
        assert key, "OpenSSL refuses our decapsulation key"
        t.add("altered ciphertext, same secret as OpenSSL", f"decaps {dk} {bad.hex()}", o.decaps(key, bad).hex())
        o.free(pub); o.free(key)
    theirs = [o.generate() for _ in range(rounds)]  # their keys, our encapsulation
    wrong = 0
    for (key, ek, dk), line in zip(theirs, ask([f"encaps {ek.hex()} {secrets.token_hex(32)}" for _, ek, _ in theirs])):
        ct, ss = (bytes.fromhex(p) for p in line.split(" "))
        wrong += o.decaps(key, ct) != ss
        t.add("OpenSSL's decapsulation keys accepted", f"dk {dk.hex()}", "ok")
        o.free(key)
    print(f"{'OpenSSL opens what we sealed to its key':<44} {rounds - wrong} right, {wrong} wrong")
    return wrong + t.run()


def timing(rounds):
    print("Blood    keygen, encaps, decaps in us:", " ".join(f"{int(n) / 1000:.1f}" for n in ask([f"time {rounds}"])[0].split(" ")))
    o = OpenSsl()
    key, _, _ = o.generate()
    ct, _ = o.encaps(key)
    row = []
    for job in (lambda: o.free(o.c.EVP_PKEY_Q_keygen(None, None, b"ML-KEM-768")), lambda: o.encaps(key), lambda: o.decaps(key, ct)):
        at = time.perf_counter()
        for _ in range(rounds): job()
        row.append(f"{(time.perf_counter() - at) / rounds * 1e6:.1f}")
    print("OpenSSL, through Python's ctypes:     ", " ".join(row))


def taint():
    ws = workspace("taint")
    subprocess.run(["blood", "build", "p2p.mlkemtaint", "--release", "--symbols", "--emit", "staticlib", "--emit-header", "kem.h", "-o", "libkem.a"], cwd=ws, check=True)
    subprocess.run("cc -g -O1 -I. pkg/mlkemtaint/main.c libkem.a -lm -lpthread -ldl -o taint", shell=True, cwd=ws, check=True)
    print("in", ws)
    for job in ("control", "keygen", "encaps", "decaps"):
        p = subprocess.run(["valgrind", "--error-limit=no", "--num-callers=6", "./taint", job], cwd=ws, capture_output=True, text=True)
        places = collections.Counter()
        for block in re.split(r"==\d+== \n", p.stderr):
            if "depends on uninitialised" in block or "Use of uninitialised" in block:
                places[" < ".join(re.findall(r"(?:at|by) 0x[0-9A-F]+: (\S+)", block)[:3])] += 1
        print(f"{job}: exit {p.returncode}, {p.stdout.strip()} {sum(places.values())} places")
        for where, n in places.items(): print(f"   {n} x {where}")


def trace(qemu, rounds):
    """Every instruction and every address, but for the sampling of the matrix, whose seed is public and depends on the secret of the key"""
    ws, qemu = workspace("taint"), pathlib.Path(qemu).resolve()
    run = lambda *args: subprocess.run(args, cwd=ws, check=True, capture_output=True, text=True).stdout
    run("blood", "build", "p2p.mlkemtaint", "--release", "--symbols", "--target", "aarch64-unknown-linux-gnu", "--emit", "staticlib", "--emit-header", "kem.h", "-o", "libkem.a")
    run("aarch64-linux-gnu-gcc", "-O1", "-static", "-I.", "pkg/mlkemtaint/trace.c", "libkem.a", "-lm", "-lpthread", "-ldl", "-o", "trace")
    flags = run("pkg-config", "--cflags", "glib-2.0").split()
    run("gcc", "-shared", "-fPIC", "-O2", f"-I{qemu}/include/qemu", *flags, str(HERE / "trace.c"), "-o", "trace.so")
    symbols = {name: address for address, _, name in re.findall(r"^(\w+) (\w) (.+)$", run("aarch64-linux-gnu-nm", "trace"), re.M)}
    code = run("aarch64-linux-gnu-objdump", "-d", "--no-show-raw-insn", "trace")
    after = [int(a, 16) + 4 for a in re.findall(r"^ +(\w+):\tbl\t.*mlkem_sample_ntt", code, re.M)]
    skip = next(a for name, a in symbols.items() if "mlkem_sample_ntt" in name)
    marks = [f"on=0x{symbols['kem_on']}", f"off=0x{symbols['kem_off']}", f"skip=0x{skip}", *(f"back={a:#x}" for a in after)]
    divisions = collections.Counter()
    for body in re.findall(r"^\w+ <(blood[^>]*(?:mlkem|keccak|Keccak|ct_copy)[^>]*)>:\n((?:.+\n)+)", code, re.M): divisions[len(re.findall(r"\t[us]div\t", body[1]))] += 1
    print(f"{sum(divisions.values())} functions, {sum(k * n for k, n in divisions.items())} divisions")
    bad = 0
    for job in ("control", "keygen", "encaps", "decaps"):
        seen = collections.Counter()
        for n in range(rounds):
            p = subprocess.run(["setarch", "-R", str(qemu / "build/qemu-aarch64"), "-plugin", ",".join(["./trace.so", *marks]), "./trace", job, str(n)], cwd=ws, capture_output=True, text=True, check=True)
            seen[re.search(r"^trace (.*)$", p.stderr, re.M)[1]] += 1
        print(f"{job}: {rounds} secrets, {len(seen)} traces, instructions: {', '.join(sorted({s.split(' ')[1] for s in seen}))}")
        # The first one branches on a secret on purpose.
        bad += (len(seen) == 1) == (job == "control")
    return bad


def other(name, build):
    """What `vectors`, `openssl` and `time` do, with p2p.mlkem built for something else than this machine"""
    global TOOL
    ws = workspace(name)
    TOOL = build(ws)


def wasm(ws):
    subprocess.run(["blood", "build", "p2p.mlkemtaint", "--opt", "z", "--target", "wasm32-unknown-unknown", "--emit", "cdylib", "-o", "kem.wasm"], cwd=ws, check=True)
    return ["node", HERE / "wasm.mjs", ws / "kem.wasm"]


def arm(ws):
    subprocess.run(["blood", "build", "p2p.mlkemtool.main", "--release", "--target", "aarch64-unknown-linux-gnu", "-o", "tool"], cwd=ws, check=True)
    return ["qemu-aarch64", "-L", "/usr/aarch64-linux-gnu", ws / "tool"]


match sys.argv[1:]:
    case ["wasm", *rest] if rest: other("taint", wasm); sys.argv[1:] = rest
    case ["arm", *rest] if rest: other("tool", arm); sys.argv[1:] = rest

match sys.argv[1:]:
    case ["build"]: build()
    case ["vectors", folder]: sys.exit(bool(vectors(folder)))
    case ["write", folder]: write(folder)
    case ["openssl", rounds]: sys.exit(bool(openssl(int(rounds))))
    case ["taint"]: taint()
    case ["time", rounds]: timing(int(rounds))
    case ["trace", qemu, rounds]: sys.exit(bool(trace(qemu, int(rounds))))
    case _: sys.exit(__doc__ + FILES)
