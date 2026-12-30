#!/usr/bin/env python3
"""split.py JOB STACK CPUS SERVER...: CPU time of one server by layer. JOB is upload:10 and the like; SERVER as in load.py.
Env: SECS seconds of load, HZ, DWARF=1 for call chains by dwarf, TOP=n prints the heaviest symbols."""
import sys, os, time, subprocess, collections, re, json, tempfile
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
os.environ.setdefault("PEERS", "/srv/interop/ws/interop/peers")
import load as L
SECS = float(os.environ.get("SECS", 6)); HZ = os.environ.get("HZ", "997")

LAST = []

def job_is(j, st, n):
    global job, stack, ncpu, bench, dialers
    job, stack, ncpu = j, st, n
    bench, dialers = job.split(":")[:2]; dialers = int(dialers)

EV = ["recvmsg", "recvmmsg", "recvfrom", "sendmsg", "sendmmsg", "sendto", "read", "write", "writev", "readv", "epoll_wait", "epoll_pwait", "epoll_ctl", "futex", "setsockopt", "madvise", "munmap", "mmap", "brk"]

def run(server, scale, prof, begun=None):
    t, sec = stack.split("/")
    base = dict(transport=t, security=sec, timeout=90)
    mine = f"0-{ncpu-1}"; theirs = f"{ncpu}-7" if ncpu < 8 else "0-7"
    l = L.Peer(L.command(server), mine, mode="listen", do="perf", seed="01"*32, **base)
    ds = []
    try:
        up = l.wait("listening", 10)
        # Counters have to be there before the first byte: with many dialers the first are long at work when the last begin.
        if begun: begun(l.proc.pid)
        ds = [L.Peer(L.command(os.environ.get("LOADER", "rust")), theirs, mode="dial", do="perf", seed="%064x" % (i+1000), peer=up["addr"], bench=bench, streams=1, bytes=int(scale/dialers), **base) for i in range(dialers)]
        while not any("perf-start" in d.at or "end" in d.at for d in ds): time.sleep(.002)
        a = L.sample([l], ds, {})
        if prof:
            while not all("perf-start" in d.at or "end" in d.at for d in ds): time.sleep(.002)
        LAST[:] = [l.proc.pid]
        if prof:
            time.sleep(.4)
            c0 = L.cpu(l.proc.pid); t0 = time.monotonic()
            cg = ["--call-graph", "dwarf,8192"] if os.environ.get("DWARF") else ["-g"]
            st = subprocess.Popen(["sudo", "perf", "stat", "-x,", "-o", "/tmp/split.stat", "-e", ",".join("syscalls:sys_enter_"+e for e in EV) + ",context-switches", "-p", str(l.proc.pid), "--", "sleep", "1"], stderr=subprocess.DEVNULL)
            st.wait()
            subprocess.run(["sudo", "perf", "record", "-q", "-F", HZ, *cg, "-p", str(l.proc.pid), "-o", "/tmp/split.data", "--", "sleep", os.environ.get("REC", "2.5")], stderr=subprocess.DEVNULL, stdout=subprocess.DEVNULL)
        while not all("perf" in d.at or "end" in d.at for d in ds): time.sleep(.01)
        b = L.sample([l], ds, {})
        done = [d.got["perf"] for d in ds if "perf" in d.got]
        wall = b[2]-a[2]
        return sum(p["bytes"] for p in done)/wall, (b[0]-a[0])/wall, wall, len(done), (b[3]-a[3])/wall
    finally:
        for p in ds+[l]: p.stop()

def own_ngtcp2():
    """The names in the static ngtcp2 of pkg/quic/ngtcp2/build, which are in the program itself."""
    out = subprocess.run(["nm", "--defined-only", "/usr/local/lib/p2p-ngtcp2/libngtcp2.a"], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True).stdout
    return {l.split()[-1] for l in out.splitlines() if len(l.split()) == 3}

NG = own_ngtcp2()
LIBC = re.compile(r"libc[.-]|libc\.so|ld-linux")
def layer(frames, kind):
    # frames: leaf first, (symbol, dso)
    s0, d0 = frames[0]
    if d0.startswith("[") and "vdso" not in d0 or d0.endswith(".ko"):
        names = {f for f, _ in frames}
        any_ = lambda *k: any(x in n for n in names for x in k)
        if any_("sys_recv", "recvmsg", "recvmmsg"): return "kernel recv"
        if any_("sys_send", "sendmsg", "sendmmsg", "sendto"): return "kernel send"
        if any_("epoll"): return "kernel epoll"
        if any_("page_fault", "madvise", "mmap", "munmap", "brk"): return "kernel memory"
        if any_("futex"): return "kernel futex"
        return "kernel other"
    for s, d in frames:
        if LIBC.search(d): continue
        return named(s, d, kind)
    return "libc unknown"
def crypto(s):
    if re.search(r"(?i)chacha20_ctr32$|hp_mask", s): return "crypto hp?"
    return "crypto"
def named(s, d, kind):
    if "libcrypto" in d or "libssl" in d: return "openssl"
    if "libngtcp2" in d: return "ngtcp2"
    if kind == "blood":
        if s.startswith(("bq_", "p2p_quic_")): return "shim"
        return "ngtcp2" if s in NG else "blood"
    if kind == "rust":
        l = s.lower()
        if re.search(r"aws_lc|chacha|poly1305|gcm|aes_|aesni|sha256|x25519|evp_|ring::", l): return "crypto"
        if "quinn_proto" in l: return "quinn-proto"
        if "quinn_udp" in l: return "quinn-udp"
        if "quinn" in l: return "quinn"
        if "libp2p" in l or "peer::" in l: return "libp2p+app"
        if "tokio" in l: return "tokio"
        if "malloc" in l or "alloc" in l: return "alloc"
        return "rust other"
    if kind == "go":
        l = s
        if re.search(r"crypto|chacha|poly1305|gcm|aes", l): return "crypto"
        if "quic-go" in l: return "quic-go"
        if l.startswith("runtime.") or l.startswith("runtime"): return "go runtime"
        if "syscall" in l or l.startswith("internal/poll") or l.startswith("net."): return "go net"
        return "go libp2p+app"
    return "other"

def main(servers):
    for server in servers:
        kind = "rust" if server == "rust" else "go" if server == "go" else "blood"
        r = run(server, 1.5e9, False)
        r = run(server, r[0]*SECS, True)
        rate, busy, wall, ok, steal = r
        ns = busy/rate*1e9
        main_tid = str(LAST[0])
        text = subprocess.run(["sudo", "perf", "script", "-i", "/tmp/split.data", "-F", "comm,tid,ip,sym,dso", "--no-inline"], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, errors="replace").stdout
        lay = collections.Counter(); sym = collections.Counter(); inc = collections.Counter(); total = 0
        threads = collections.defaultdict(collections.Counter)
        for block in text.split("\n\n"):
            fr = []
            who = re.match(r"\s*(.*?)\s+(\d+)", block)
            for line in block.split("\n")[1:]:
                m = re.match(r"\s*[0-9a-f]+ (.*) \(([^()]*(?:\(deleted\))?)\)$", line)
                if m: fr.append((re.sub(r"\+0x[0-9a-f]+$", "", m[1]), m[2]))
            if not fr: continue
            if os.environ.get("MAIN") and who[2] != main_tid: continue
            total += 1
            k = layer(fr, kind); lay[k] += 1; sym[(k, fr[0][0][:90])] += 1
            for n in {f[0] for f in fr}: inc[n[:110]] += 1
            threads[who[2] if who else "?"][k] += 1
        cnt = {}
        for line in open("/tmp/split.stat"):
            f = line.split(",")
            if len(f) > 2 and f[0].isdigit(): cnt[f[2].replace("syscalls:sys_enter_", "")] = int(f[0])
        pkt = 1424.0
        print(f"\n### {server.split('=')[0]} {job} {stack} {ncpu} CPU: {rate/1e6:.0f} MB/s, {busy:.2f} CPUs busy, {ns:.3f} ns/B, {ns*pkt:.0f} ns/packet, steal {steal:.2f}, ok {ok}/{dialers}, samples {total}")
        print("   ", ", ".join(f"{k} {v/total*100:.1f}% {v/total*ns*pkt:.0f}ns" for k, v in lay.most_common()))
        print("    syscalls per MB:", ", ".join(f"{k} {v/(rate/1e6):.2f}" for k, v in sorted(cnt.items(), key=lambda x: -x[1]) if v))
        for (k, s), v in sym.most_common(int(os.environ.get("TOP", 0))): print(f"      {v/total*100:5.1f}% {v/total*ns*pkt:5.0f}ns  {k:<14} {s}")
        if os.environ.get("BYTID"):
            for tid, c in sorted(threads.items(), key=lambda x: -sum(x[1].values())):
                n = sum(c.values())
                print(f"    thread {tid}: {n/int(HZ)/float(os.environ.get('REC', 2.5)):.2f} CPUs,", ", ".join(f"{k} {v/total*ns*pkt:.0f}ns" for k, v in c.most_common(9)))
        if os.environ.get("INC"):
            print("    inclusive:")
            for s, v in inc.most_common(int(os.environ["INC"])): print(f"      {v/total*100:5.1f}% {v/total*ns*pkt:5.0f}ns {s}")
        sys.stdout.flush()

if __name__ == "__main__":
    job_is(sys.argv[1], sys.argv[2], int(sys.argv[3]))
    main(sys.argv[4:])
