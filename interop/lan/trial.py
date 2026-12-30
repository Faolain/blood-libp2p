#!/usr/bin/env python3
"""Two DHTs in one node, tried in network namespaces: a house with private addresses behind a router that translates them, and servers on
an internet of public-looking addresses, each kind in go, js and Blood. Nothing has a route to the outside.

    sudo python3 trial.py [PREFIX [houses|restart]]      with the last word, only that part

Needs root for the namespaces; the programs run as the user `peer`. BIN has `lanlab-go`, `lanlab-blood` and `node`, JS is the folder of
lanlab.js. With the prefix `ipfs` the protocols are those of the public network, and go takes no records of our own.

    house   192.168.7.0/24    g1 j1 b1: private only    g2 j2 b2: with a public address of their own as well
    second house 192.168.8.0/24    b3
    internet    45.X.0.10    go js bl: servers of the wide DHT
"""
import atexit, ipaddress, json, os, queue, signal, subprocess, sys, threading, time

BIN = os.environ.get("BIN", "/srv/interop/lan/bin")
JS = os.environ.get("JS", "/srv/interop/ws/interop/peers/js")
NODE = os.environ.get("NODE", f"{BIN}/node")
WORK = os.environ.get("WORK", "/tmp/lan-work")
PREFIX = sys.argv[1] if len(sys.argv) > 1 else "lab"
HOUSE = {"g1": (11, None), "j1": (12, None), "b1": (13, None), "g2": (21, "45.21.0.2"), "j2": (22, "45.22.0.2"), "b2": (23, "45.23.0.2")}
OPEN = {"go": "45.1.0.10", "js": "45.2.0.10", "bl": "45.3.0.10"}
results = []


def sh(text):
    subprocess.run(["bash", "-ec", text], check=True)


def build():
    sh("for n in $(ip netns list | awk '{print $1}' | grep '^lan-'); do ip netns del $n; done")
    sh("""ip netns add lan-router; ip -n lan-router link set lo up; ip -n lan-router addr add 45.100.0.1/32 dev lo; ip -n lan-router addr add 45.101.0.1/32 dev lo
        ip netns exec lan-router sysctl -qw net.ipv4.ip_forward=1
        for h in 7 8; do ip -n lan-router link add house$h type bridge; ip -n lan-router addr add 192.168.$h.1/24 dev house$h; ip -n lan-router link set house$h up; done
        ip netns exec lan-router nft -f - <<'X'
table ip nat {
    chain after { type nat hook postrouting priority 100
        ip saddr 192.168.7.0/24 ip daddr != 192.168.7.0/24 snat to 45.100.0.1
        ip saddr 192.168.8.0/24 ip daddr != 192.168.8.0/24 snat to 45.101.0.1
    }
}
table ip gate {
    chain through { type filter hook forward priority 0
        ct state established,related accept
        ip saddr 192.168.0.0/16 ip daddr 192.168.0.0/16 drop
        iifname "net*" ip daddr 192.168.0.0/16 drop
    }
}
X""")
    for name, (last, public) in list(HOUSE.items()) + [("b3", (13, None))]:
        house = 8 if name == "b3" else 7
        sh(f"""ip netns add lan-{name}; ip -n lan-{name} link set lo up
            ip -n lan-router link add v{name} type veth peer name v0 netns lan-{name}
            ip -n lan-router link set v{name} master house{house} up
            ip -n lan-{name} addr add 192.168.{house}.{last}/24 dev v0; ip -n lan-{name} link set v0 up
            ip -n lan-{name} route add default via 192.168.{house}.1""")
        if public:
            sh(f"ip -n lan-{name} addr add {public}/32 dev v0; ip -n lan-{name} route replace default via 192.168.{house}.1 src {public}; ip -n lan-router route add {public}/32 dev house7")
    for i, (name, ip) in enumerate(OPEN.items()):
        gate = ip.rsplit(".", 1)[0] + ".1"
        sh(f"""ip netns add lan-{name}; ip -n lan-{name} link set lo up
            ip -n lan-router link add net{i} type veth peer name v0 netns lan-{name}
            ip -n lan-router addr add {gate}/24 dev net{i}; ip -n lan-router link set net{i} up
            ip -n lan-{name} addr add {ip}/24 dev v0; ip -n lan-{name} link set v0 up; ip -n lan-{name} route add default via {gate}""")


class Peer:
    def __init__(self, name, *more):
        kind = {"g": "go", "j": "js", "b": "blood"}[name[0]]
        self.name, self.kind = name, kind
        role = "open" if name in OPEN or HOUSE.get(name, (0, None))[1] else "house"
        args = [name, PREFIX, role, "4001"]
        self.commands = None
        if kind == "blood":
            self.commands = open(f"{WORK}/{name}.commands", "w")
            args = [f"{BIN}/lanlab-blood", *args, self.commands.name, *more]
        elif kind == "go":
            args = [f"{BIN}/lanlab-go", *args]
        else:
            args = [NODE, f"{JS}/lanlab.js", *args]
        self.errors = open(f"{WORK}/{name}.err", "a")
        env = ["env", "-i", "HOME=/home/peer", "PATH=/usr/bin:/bin", f"DEBUG={os.environ.get('DEBUG', '')}"]  # what js says goes to WORK
        self.p = subprocess.Popen(["ip", "netns", "exec", f"lan-{name}", "setpriv", "--reuid=peer", "--regid=peer", "--clear-groups", *env, *args],
                                  stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=self.errors, text=True, cwd=WORK)
        atexit.register(self.end)
        self.lines = queue.Queue()
        threading.Thread(target=self.read, daemon=True).start()
        self.loaded = None
        while True:
            a = self.take(30)
            if a.get("event") == "loaded":
                self.loaded = a
            else:
                self.id = a["id"]
                return

    def read(self):
        for line in self.p.stdout:
            self.lines.put(json.loads(line))
        self.lines.put(None)

    def take(self, wait):
        a = self.lines.get(timeout=wait)
        if a is None:
            raise RuntimeError(f"{self.name} ended: " + open(self.errors.name).read()[-1500:])
        return a

    def ask(self, line, wait=60):
        if self.commands:
            self.commands.write(line + "\n")
            self.commands.flush()
        else:
            self.p.stdin.write(line + "\n")
            self.p.stdin.flush()
        began = time.time()
        a = self.take(wait)
        a["s"] = round(time.time() - began, 2)
        return a

    def end(self):
        # setpriv and env have become the program itself.
        self.p.kill()
        self.p.wait()


def check(what, good, detail=""):
    results.append((what, bool(good)))
    print(("ok    " if good else "FAIL  ") + what + (f"   {detail}" if detail != "" else ""), flush=True)


def private(addr):
    p = addr.split("/")
    return p[1] == "ip4" and ipaddress.ip_address(p[2]).is_private


def restart():
    """Server b2 is killed and comes back with nothing but its key and its file. The servers that it knew are still there, and nobody tells it of them."""
    build()
    state = f"{WORK}/b2-{time.time_ns()}.state"
    n = {name: Peer(name) for name in OPEN}
    n["b2"] = Peer("b2", state)
    id = n["b2"].id
    for a in OPEN:
        for b, ip in OPEN.items():
            if a != b:
                n[a].ask(f"dial /ip4/{ip}/tcp/4001/p2p/{n[b].id}")
        n["b2"].ask(f"dial /ip4/{OPEN[a]}/tcp/4001/p2p/{n[a].id}")
        n[a].ask(f"dial /ip4/45.23.0.2/tcp/4001/p2p/{id}")
    time.sleep(3)
    for p in n.values():
        p.ask("boot")
    names = {p.id: name for name, p in n.items()}
    for name, p in n.items():
        t = p.ask("tables")
        print(f"      {name}: wide {sorted(names.get(i, i) for i in t['wide'])} local {sorted(names.get(i, i) for i in t['lan'])}")
    for a in OPEN:
        got = n[a].ask(f"provide kept-{a}")
        check(f"{a} provides, and b2 is one of the four that hold it", got["ok"], got)
    n["b2"].ask("provide kept-b2")
    if PREFIX != "ipfs":
        n["go"].ask("put kept value-of-go")
    time.sleep(75)  # the table is noted a minute after the start
    before = n["b2"].ask("tables")
    print(f"      the file has {os.path.getsize(state)} bytes, the table {len(before['wide'])} peers")
    n["b2"].end()
    # Those that provided are gone but one, so that what b2 answers can only come from its file.
    n["js"].end()
    n["b2"] = Peer("b2", state)
    print(f"      b2 again: {n['b2'].loaded}")
    time.sleep(8)
    after = n["b2"].ask("tables")["wide"]
    check("b2 has go and bl back in its table, without being told of them", {n["go"].id, n["bl"].id} <= set(after), len(after))
    check("the server that is gone isn't in the table", n["js"].id not in after)
    held = n["b2"].ask("find kept-js").get("peers", {}).get(n["js"].id)
    check("b2 still knows what js provided, and its address", held, held)
    b3 = n["b3"] = Peer("b3")
    b3.ask(f"dial /ip4/45.23.0.2/tcp/4001/p2p/{id}")
    time.sleep(2)
    check("a newcomer finds b2 as a provider", id in b3.ask("find kept-b2").get("peers", {}))
    if PREFIX != "ipfs":
        n["go"].end()
        n["bl"].end()
        got = b3.ask("get kept")
        check("a newcomer gets the record of go from b2, the last server there is", got.get("value") == "value-of-go", got)
    for p in n.values():
        p.end()


def houses():
    build()
    n = {}
    ids, where = {}, {}

    def begin(some):
        for name in some:
            n[name] = Peer(name)
            ids[n[name].id] = name
            ip = OPEN[name] if name in OPEN else f"192.168.7.{HOUSE.get(name, (0,))[0]}"
            where[name] = f"/ip4/{ip}/tcp/4001/p2p/{n[name].id}"

    def call(some, others):
        for a in some:
            for b in others:
                if a != b:
                    n[a].ask("dial " + where[b])

    def tables(some, servers, house):
        for name in some:
            t = n[name].ask("tables")
            wide, lan = ({ids.get(i, i) for i in t[net]} for net in ("wide", "lan"))
            if n[name].kind == "blood":
                check(f"{name}: the wide table has the servers with public addresses", wide == servers - {name}, sorted(wide))
                check(f"{name}: the local table has its house", lan == (house - {name} if name in house else set()), sorted(lan))
            else:
                print(f"      {name}: wide {sorted(wide)} local {sorted(lan)}")

    # A house that has never been on the internet, and nobody in it has a public address.
    alone = ["g1", "j1", "b1"]
    begin(alone)
    call(alone, alone)
    time.sleep(3)
    for name in alone:
        n[name].ask("boot")
    tables(alone, set(), set(alone))
    for name in alone:
        for what in ("provide alone-{0}", "put alone-{0} value-{0}")[:1 if PREFIX == "ipfs" else 2]:
            a = n[name].ask(what.format(name))
            if name == "b1":
                check(f"b1 can {what.split()[0]} in a house without the internet", a["ok"])
            else:
                print(f"      {name}: {a}")  # what they do about their own wide DHT is theirs; whether it's found is below
        for f in alone:
            if f != name and "b" in (name[0], f[0]):
                addrs = n[f].ask(f"find alone-{name}").get("peers", {}).get(n[name].id)
                check(f"{f} finds it as a provider", addrs and any(map(private, addrs)), addrs)
                if PREFIX != "ipfs":
                    check(f"{f} gets its record", n[f].ask(f"get alone-{name}").get("value") == f"value-{name}")

    # Now it's connected, and others are there.
    begin([*OPEN, "g2", "j2", "b2", "b3"])
    call(HOUSE, HOUSE)
    call([*OPEN, *HOUSE, "b3"], OPEN)
    # The open ones have to see for themselves that the public addresses in the house work.
    for o in OPEN:
        for h, (_, public) in HOUSE.items():
            if public:
                n[o].ask(f"dial /ip4/{public}/tcp/4001/p2p/{n[h].id}")
    time.sleep(3)
    for p in n.values():
        p.ask("boot")
    time.sleep(2)

    tables(n, {*OPEN, "g2", "j2", "b2"}, set(HOUSE))

    finders = {"in the house": ["g1", "j1", "b1", "g2", "j2", "b2"], "outside": ["go", "js", "bl", "b3"]}
    for name in HOUSE:
        a = n[name].ask(f"provide by-{name}")
        print(f"      {name} provides: {a}")
        time.sleep(0.5)
        for place, some in finders.items():
            for f in some:
                if f == name or "b" not in (name[0], f[0]):
                    continue
                got = n[f].ask(f"find by-{name}")
                addrs = got.get("peers", {}).get(n[name].id)
                public = HOUSE[name][1]
                if place == "in the house" or public:
                    if name in ("g1", "j1") and addrs is None:
                        # go gives it only to the wide DHT once that has peers, and there nobody can use it.
                        print(f"      {f} doesn't find what {name} provides")
                        continue
                    check(f"{f} finds what {name} provides", addrs is not None, addrs)
                else:
                    # Its ID may be known there, but where it lives in its house is nobody's business.
                    said = check if f[0] == "b" else (lambda what, good, detail: print(f"      {what}: {good} {detail}"))
                    said(f"{f} gets no address of {name}, which can't be reached from there", not addrs, addrs)
                if f == "bl" and addrs:
                    check(f"{f} is told only public addresses of {name}", not any(map(private, addrs)), addrs)
                if f == "b1" and name == "b2":
                    check("b1 is told the private address too", any(map(private, addrs or [])), addrs)
    raw = n["bl"].ask("raw")["addrs"]
    check("no private address of a provider ever came to bl, not even one to leave out", not any(map(private, raw)), raw)

    for a, b in [("b1", "g1"), ("b1", "j1"), ("g1", "b1"), ("j1", "b1"), ("b1", "g2"), ("bl", "g2"), ("go", "b2"), ("b3", "b2")]:
        got = n[a].ask(f"peer {n[b].id}")
        addrs = got.get("peers", {}).get(n[b].id, [])
        check(f"{a} finds the peer {b}", got["ok"] and addrs, addrs)
    if PREFIX != "ipfs":
        for name in ("b1", "g1", "j1"):
            a = n[name].ask(f"put of-{name} value-{name}")
            print(f"      {name} puts: {a}")
            for f in ("g1", "j1", "b1", "go", "js", "bl", "b3"):
                if f != name and "b" in (name[0], f[0]):
                    got = n[f].ask(f"get of-{name}")
                    check(f"{f} gets the record of {name}", got.get("value") == f"value-{name}", got["s"])

    # The line to the internet is cut.
    sh("for i in 0 1 2; do ip -n lan-router link set net$i down; done; ip -n lan-router route del 45.21.0.2/32; ip -n lan-router route del 45.22.0.2/32; ip -n lan-router route del 45.23.0.2/32")
    for name in ("b1", "g1", "j1"):
        a = n[name].ask(f"provide cut-{name}")
        print(f"      {name} provides without the internet: {a}")
        for f in ("g1", "j1", "b1"):
            if f != name and "b" in (name[0], f[0]):
                got = n[f].ask(f"find cut-{name}")
                good = n[name].id in got.get("peers", {})
                if name == "b1":
                    check(f"{f} finds what {name} provides without the internet", good, got["s"])
                else:
                    print(f"      {f} finds it: {good} ({got['s']} s)")
    check("b1 announces the way of many keys without the internet", n["b1"].ask("bulk cut-bulk")["ok"])
    for f in ("g1", "j1", "b2"):
        got = n[f].ask("find cut-bulk")
        check(f"{f} finds that", n["b1"].id in got.get("peers", {}), got["s"])
    if PREFIX != "ipfs":
        n["b1"].ask("put cut-record value")
        for f in ("g1", "j1", "b2"):
            got = n[f].ask("get cut-record")
            check(f"{f} gets the record that b1 put without the internet", got.get("value") == "value", got["s"])

    for p in n.values():
        p.end()


if __name__ == "__main__":
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(2))  # so that its programs end with it
    os.makedirs(WORK, exist_ok=True)
    os.chmod(WORK, 0o777)
    if sys.argv[2:] != ["restart"]:
        houses()
    if sys.argv[2:] != ["houses"]:
        restart()
    bad = [w for w, good in results if not good]
    print(f"{len(results) - len(bad)} of {len(results)} as expected")
    sys.exit(1 if bad else 0)
