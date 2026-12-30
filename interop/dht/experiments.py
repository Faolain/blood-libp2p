"""Trials of the DHT in the network of lab.py, for go and Blood alike. Keeps one JSON line per question.

    experiments.py OUT EXPERIMENT [OPTION=VALUE...]
    experiments.py show OUT...

Options: sides=LABEL:BINARY[:FLAG,FLAG]/... go=1950 blood=50 seed=1 n=20 and those of the experiment.
"""
import collections, signal, statistics, sys
from lab import *

DEFAULT_SIDES = "blood:kadlab-a0/go:kadlab-go"


def content(name):
    return b"\x12\x20" + hashlib.sha256(name.encode()).digest()


def sides_of(text):
    for one in text.split("/"):
        label, binary, *flags = one.split(":")
        yield label, binary, flags[0].split(",") if flags else []


class Trial:
    def __init__(self, out, options):
        self.o = {"sides": DEFAULT_SIDES, "go": 1950, "blood": 50, "seed": 1, "n": 20, "loss": 0.0, "role": "client", **options}
        for k in self.o:
            if isinstance(self.o[k], str) and re.fullmatch(r"-?\d+", self.o[k]):
                self.o[k] = int(self.o[k])
        self.out = open(out, "a")
        self.sides = list(sides_of(self.o["sides"]))
        self.lab = None

    def up(self):
        self.lab = Lab(self.o["go"], self.o["blood"], seed=self.o["seed"], blood_bin=self.o.get("others", "kadlab-a0"))

    def subject(self, side, **more):
        label, binary, flags = side
        s = Subject(self.lab, binary, role=more.pop("role", self.o["role"]), loss=float(self.o["loss"]), flags=flags, **more)
        s.label = label
        self.note("start", s, ms=s.ready.get("ms", 0), table=s.ready.get("peers"), cost=s.birth)
        return s

    def note(self, what, s, **more):
        r = {"what": what, "side": s.label, "seed": self.o["seed"], **more}
        self.out.write(json.dumps(r) + "\n")
        self.out.flush()

    def alternate(self, i):
        """The sides in turn: whoever goes first in one round goes last in the next"""
        k = i % len(self.sides)
        return self.sides[k:] + self.sides[:k]

    def numbers(self, a):
        return [self.lab.number.get(bytes.fromhex(x)) for x in a["peers"]]

    def closest(self, s, what, key, bad=(), **more):
        """One lookup, judged by the live peers that do answer, without `bad`"""
        a = s.do("closest", key)
        got = self.numbers(a)
        truth = self.lab.nearest(key, without=set(bad))
        missed = {i: [TRIPS[int(address(i).split(".")[3]) % 16], truth.index(i)] for i in truth if i not in got}
        if self.o.get("counts") and not s.go:
            more["counts"] = s.do("counts", rest=0)["counts"]
        self.note(what, s, ms=a["ms"], right=len(set(got) & set(truth)), got=len(got), missed=missed, dead=len([g for g in got if g in self.lab.dead or g in bad]), cost=a["cost"], **more)

    # The experiments

    def lookups(self):
        """Cost, time and result of lookups with everybody there"""
        self.up()
        subjects = {side[0]: self.subject(side) for side in self.sides}
        for i in range(self.o["n"]):
            for side in self.alternate(i):
                self.closest(subjects[side[0]], "closest", content(f"{self.o['seed']} lookup {i}"), i=i)
        for s in subjects.values():
            table = self.numbers(s.do("table", b"\0"))
            # How many of the 20 nearest to itself the node knows
            near = len(set(table) & set(self.lab.nearest(bytes.fromhex(s.id))))
            self.note("end", s, conns=s.do("conns")["count"], mb=s.memory(), table=len(table), near=near)

    def long(self):
        """Many lookups, several at a time, by a node with a limit on its connections"""
        self.up()
        subjects = {side[0]: self.subject(side) for side in self.sides}
        at_once, block = int(self.o.get("at_once", 5)), int(self.o.get("block", 25))
        for i in range(self.o["n"]):
            for side in self.alternate(i):
                s = subjects[side[0]]
                s.cost()
                began, right = time.time(), []
                for k in range(0, block, at_once):
                    keys = [content(f"{self.o['seed']} long {i} {k} {j}") for j in range(at_once)]
                    jobs = [s.start("closest", key) for key in keys]
                    right += [len(set(self.numbers(s.wait(j))) & set(self.lab.nearest(key))) for j, key in zip(jobs, keys)]
                took = (time.time() - began) * 1000
                self.note("long", s, step=i, ms=took * at_once / block, right=statistics.mean(right), least=min(right), cost=s.cost(), conns=s.do("conns")["count"])

    def publish(self):
        """Putting and announcing: time, cost, who has it, and whether others find it, now and after some have gone"""
        self.up()
        subjects = {side[0]: self.subject(side) for side in self.sides}
        done = []
        # With `dead` a part vanishes before the writing begins, and nothing is read.
        dead = int(self.o.get("dead", 0))
        self.lab.kill(random.Random(self.o["seed"]).sample(range(self.lab.total), self.lab.total * dead // 100))
        for i in range(self.o["n"]):
            for turn, side in enumerate(self.alternate(i)):
                s = subjects[side[0]]
                key, value = b"/v/%d-%d" % (self.o["seed"], i), b"%d:%s" % (turn + 1, s.label.encode())
                near = self.lab.nearest(key)
                a = s.do("put", key, value.hex(), rest=1)
                has = self.lab.ask(f"value {key.hex()} " + " ".join(map(str, near)))["has"]
                self.note("put", s, ms=a["ms"], ok=a["ok"], holders=sum(v == value.hex() for v in has.values()), cost=a["cost"], i=i)
                key = content(f"{self.o['seed']} provided {i}")
                near = self.lab.nearest(key)
                a = s.do("provide", key, rest=1)
                has = self.lab.ask(f"providers {key.hex()} " + " ".join(map(str, near)))["has"]
                self.note("provide", s, ms=a["ms"], ok=a["ok"], holders=sum(s.id in (v or []) for v in has.values()), cost=a["cost"], i=i)
                done.append((s, key))
        if dead:
            return
        dice = random.Random(self.o["seed"])
        for gone in map(int, str(self.o.get("gone", "0,50,80")).split(",")):
            self.lab.kill([])
            readers = [self.subject(side) for side in self.sides]
            self.lab.kill(dice.sample(range(self.lab.total), self.lab.total * gone // 100))
            # Those of both sides, for the first keys
            for s, key in done[:self.o["n"] * 2 if gone == 0 else int(self.o.get("reads", 5)) * 2]:
                for r in readers:
                    a = r.do("find", key, rest=0)
                    self.note("found", s, reader=r.label, gone=gone, yes=s.id in a["peers"], ms=a["ms"], first=a.get("first_ms"))
            for r in readers:
                r.stop()

    def many(self):
        """Announcing many keys together. With `dead` a part of the network vanishes before, when the node has its table."""
        self.up()
        dead = int(self.o.get("dead", 0))
        some = random.Random(self.o["seed"]).sample(range(self.lab.total), self.lab.total * dead // 100)
        for r in range(self.o["n"]):
            for size in map(int, str(self.o.get("sizes", "1,100,1000,10000")).split(",")):
                for side in self.alternate(r):
                    self.lab.kill([])
                    s = self.subject(side)
                    self.lab.kill(some)
                    self.lab.ask("counts")
                    empty = s.memory()
                    name = f"{self.o['seed']} many {r} {size}"
                    job, top, began = s.start("announce", name.encode(), str(size)), 0, time.time()
                    while job not in s.early:
                        try:
                            a = s.p.next(.25)
                            s.early[a["number"]] = a
                        except queue.Empty:
                            pass
                        top = max(top, s.memory())
                    a = s.early[job]
                    time.sleep(1)
                    cost = s.cost()
                    # Which servers have it, for up to 500 of the keys
                    right = []
                    for i in random.Random(1).sample(range(size), min(size, 500)):
                        key = content(f"{name} {i}")
                        near = self.lab.nearest(key)
                        has = self.lab.ask(f"providers {key.hex()} " + " ".join(map(str, near)))["has"]
                        right.append(sum(s.id in (v or []) for v in has.values()))
                    counts = {} if s.go else {k: v for k, v in s.do("counts", rest=0)["counts"].items() if k.startswith("kad.announce")}
                    self.note("many", s, size=size, gone=dead, ms=float(a["ms"]), count=a["count"], right=statistics.mean(right), least=min(right), cost=cost, empty=empty, mb=top, conns=s.do("conns")["count"], stats=a.get("stats"), counts=counts)
                    s.stop()

    def burst(self):
        """Many questions at once, by a node that has just started"""
        self.up()
        for r in range(self.o["n"]):
            for size in map(int, str(self.o.get("sizes", "8,60")).split(",")):
                for kind in str(self.o.get("kinds", "closest,provide")).split(","):
                    for side in self.alternate(r):
                        s = self.subject(side)
                        keys = [content(f"{self.o['seed']} burst {r} {size} {kind} {i} {side[0]}") for i in range(size)]
                        began = time.time()
                        jobs = [s.start(kind, key) for key in keys]
                        got = [s.wait(j) for j in jobs]
                        took = (time.time() - began) * 1000
                        time.sleep(1)
                        cost, right = s.cost(), []
                        for key, a in zip(keys, got):
                            near = self.lab.nearest(key)
                            if kind == "closest":
                                right.append(len(set(self.numbers(a)) & set(near)))
                            else:
                                has = self.lab.ask(f"providers {key.hex()} " + " ".join(map(str, near)))["has"]
                                right.append(sum(s.id in (v or []) for v in has.values()))
                        self.note(f"burst {kind}", s, size=size, ms=took, right=statistics.mean(right), least=min(right), cost=cost)
                        s.stop()

    def leave(self):
        """Lookups after a part of the network has gone at once, or has turned silent"""
        self.up()
        dice = random.Random(self.o["seed"])
        for how in str(self.o.get("how", "gone,mute")).split(","):
            for part in map(int, str(self.o.get("parts", "10,30,50")).split(",")):
                # Only go's servers can be told to be silent.
                some = dice.sample([i for i in range(self.lab.total) if how == "gone" or i not in self.lab.blood], self.lab.total * part // 100)
                for side in self.alternate(part // 10):
                    self.lab.kill([])
                    self.lab.mute()
                    s = self.subject(side)
                    if how == "gone":
                        self.lab.kill(some)
                    else:
                        self.lab.mute(some)
                    begun = time.time()
                    for i in range(self.o["n"]):
                        self.closest(s, how, content(f"{self.o['seed']} {how} {part} {i}"), bad=some, part=part, i=i)
                    table = self.numbers(s.do("table", b"\0"))
                    self.note("healed", s, how=how, part=part, after=time.time() - begun, table=len(table), bad=len(set(table) & set(some)))
                    s.stop()
        self.lab.kill([])
        self.lab.mute()

    def heal(self):
        """How a table recovers when a part has gone and the node does nothing but refresh it"""
        self.up()
        dice = random.Random(self.o["seed"])
        for r in range(self.o["n"]):
            some = dice.sample(range(self.lab.total), self.lab.total * int(self.o.get("part", 30)) // 100)
            for side in self.alternate(r):
                self.lab.kill([])
                s = self.subject(side)
                self.lab.kill(some)
                for step in range(3):
                    table = self.numbers(s.do("table", b"\0"))
                    self.note("heal", s, step=step, table=len(table), bad=len(set(table) & set(some)))
                    if step < 2:
                        a = s.do("refresh", b"\0", rest=float(self.o.get("settle", 60)))
                        self.note("refresh", s, step=step, ms=a["ms"], cost=a["cost"])
                s.stop()

    def versions(self):
        """Gets with small quorums where some of the nearest have the newest record and the others an older one"""
        self.up()
        subjects = {side[0]: self.subject(side) for side in self.sides}
        dice = random.Random(self.o["seed"])
        for i in range(self.o["n"]):
            for new in map(int, str(self.o.get("new", "5,10,15,19")).split(",")):
                for quorum in map(int, str(self.o.get("quorums", "1,2,4")).split(",")):
                    # Correction mends the holders, so each question has a key of its own. The same peers hold it
                    # for all sides only by chance, and that has to even out.
                    for side in self.alternate(i):
                        key = b"/v/%d-%d-%d-%d-%s" % (self.o["seed"], i, new, quorum, side[0].encode())
                        near = self.lab.nearest(key)
                        have = set(dice.sample(near, new))
                        self.lab.ask(f"put {key.hex()} {b'2:new'.hex()} " + " ".join(map(str, have)))
                        self.lab.ask(f"put {key.hex()} {b'1:old'.hex()} " + " ".join(str(x) for x in near if x not in have))
                        a = subjects[side[0]].do("get", key, str(quorum), rest=.5)
                        self.note("get", subjects[side[0]], new=new, quorum=quorum, value=bytes.fromhex(a["value"]).decode(), ms=a["ms"], cost=a["cost"])


    def churn(self):
        """Lookups and refreshes of a node that stays, while every `every` seconds `step` percent of the others leave
        and as many come back"""
        self.up()
        dice = random.Random(self.o["seed"])
        away = int(self.o.get("away", 20))
        some = dice.sample(range(self.lab.total), self.lab.total * away // 100)
        self.lab.kill(some)
        subjects = {side[0]: self.subject(side) for side in self.sides}
        for i in range(self.o["n"]):
            n = self.lab.total * int(self.o.get("step", 4)) // 100
            back = set(dice.sample(some, n))
            some = [x for x in some if x not in back] + dice.sample([x for x in range(self.lab.total) if x not in some], n)
            self.lab.kill(some)
            for side in self.alternate(i):
                self.closest(subjects[side[0]], "churn", content(f"{self.o['seed']} churn {i}"), i=i)
            time.sleep(float(self.o.get("every", 10)))
        for s in subjects.values():
            table = self.numbers(s.do("table", b"\0"))
            self.note("churned", s, table=len(table), bad=len(set(table) & set(some)))

    def serve(self):
        """One server on one CPU, asked by many clients as fast as it answers"""
        self.up()
        for r in range(self.o["n"]):
            for side in self.alternate(r):
                s = self.subject(side, role="server")
                k, space = s.k, f"dhl{s.k}"
                root(f"""set -e; ip netns add {space}; ip -n {space} link set lo up
                    ip -n {space} link add c0 type veth peer name c1 netns {s.space}
                    ip -n {space} addr add 61.0.0.1/16 dev c0; ip -n {space} link set c0 up; ip -n {space} route add local 62.0.0.0/8 dev lo
                    ip -n {s.space} addr add 61.0.0.2/16 dev c1; ip -n {s.space} link set c1 up; ip -n {s.space} route add 62.0.0.0/8 via 61.0.0.1
                    ip -n {space} route add 60.{k}.0.0/16 via 61.0.0.2
                    taskset -a -p -c 0 {s.main} > /dev/null""")
                time.sleep(3)
                empty = s.memory()
                for kind in str(self.o.get("kinds", "find,get,providers,mix")).split(","):
                    kind, _, rest = kind.partition("+")
                    s.cost()
                    args = [f"{BIN}/kadlab-go", "load", "-kind", kind, "-name", f"load{r}", "-ips", "62.1", "-clients", str(self.o.get("clients", 50)), "-seconds", str(self.o.get("seconds", 8)),
                            *(["-" + y for y in rest.split("+")] if rest else []),
                            f"/ip4/{s.ip}/udp/4001/quic-v1/p2p/{base58(bytes.fromhex(s.id))}"]
                    p = subprocess.run(["sudo", "ip", "netns", "exec", space, "sudo", "-u", "peer", "taskset", "-c", "1-3", *args], capture_output=True, text=True)
                    if p.returncode:
                        raise RuntimeError(p.stderr[-2000:])
                    a, busy = json.loads(p.stdout.strip().split("\n")[-1]), s.memory()
                    cost = s.cost()
                    time.sleep(float(self.o.get("after", 2)))
                    counts = {} if s.go else s.do("counts", rest=0)["counts"]
                    self.note(f"serve {kind} {rest}", s, rate=a["per_second"], ms=a["p50_ms"], p99=a["p99_ms"], failed=a["failed"], us=cost["cpu"] * 1000 / max(a["answered"], 1), empty=empty, mb=busy, later=s.memory(), counts=counts)
                s.stop()
                root(f"ip netns del {space}", check=False)


def spread(all):
    all = sorted(all)
    def at(q):
        x = all[int(q * (len(all) - 1) + .5)]
        return f"{x:.0f}" if x >= 10 or x == int(x) else f"{x:.2f}"
    return f"{at(.5)} ({at(.1)}-{at(.9)})"


def show(paths):
    rows = [json.loads(l) for p in paths for l in open(p)]
    groups = collections.defaultdict(list)
    for r in rows:
        k = [r["what"]] + [f"{x}={r[x]}" for x in ("how", "part", "gone", "reader", "new", "quorum", "step", "size") if x in r]
        groups[" ".join(k), r["side"]].append(r)
    for (what, side), g in sorted(groups.items()):
        line = [f"{what:28} {side:8} n={len(g):3}"]
        for x in ("ms", "first", "table", "bad", "conns", "near", "rate", "us", "p99", "failed", "empty", "mb", "later"):
            some = [r[x] for r in g if r.get(x) is not None]
            if some:
                line.append(f"{x} {spread(some)}")
        for x in ("right", "holders", "dead"):
            if x in g[0]:
                line.append(f"{x} {statistics.mean(r[x] for r in g):.2f}" + (f", least {min(r.get('least', r[x]) for r in g):.0f}" if x != "dead" else ""))
        for x in ("ok", "yes"):
            if x in g[0]:
                line.append(f"{x} {sum(bool(r[x]) for r in g)}/{len(g)}")
        if "value" in g[0]:
            line.append(f"old {sum(r['value'] == '1:old' for r in g)} none {sum(not r['value'] for r in g)}")
        if g[0].get("cost"):
            for x, by in (("dials", 1), ("out", 1000), ("into", 1000), ("packets_out", 1), ("cpu", 1)):
                line.append(f"{x} {spread([r['cost'][x] / by for r in g])}")
        print("  ".join(line))


if __name__ == "__main__":
    if sys.argv[1] == "show":
        show(sys.argv[2:])
    else:
        # Ends the programs too
        signal.signal(signal.SIGTERM, lambda *_: sys.exit("stopped"))
        t = Trial(sys.argv[1], dict(a.split("=", 1) for a in sys.argv[3:]))
        getattr(t, sys.argv[2])()
