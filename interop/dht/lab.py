"""A closed network of DHT servers in network namespaces, and nodes under test beside it.

One go process holds most servers (`kadlab farm`), and some are Blood processes. Their tables are filled by hand, as
they would be after a long time. Each node under test has a namespace of its own behind a link with a round trip
between 10 and 350 ms that depends on the peer. Nothing has a route to the outside.

Needs root for namespaces, tc and nft; the programs run as the user `peer`. See experiments.py for its use.
"""
import atexit, glob, hashlib, json, os, queue, random, re, subprocess, threading, time

BIN = os.environ.get("LAB_BIN", "/srv/interop/dht/bin")
WORK = os.environ.get("LAB_WORK", "/tmp/dh-work")
# Round trips in ms, one for each sixteenth of the peers
TRIPS = [10, 18, 25, 30, 40, 55, 70, 85, 95, 110, 130, 150, 180, 220, 280, 350]
SORT = "map { " + ", ".join(f"0.0.0.{i} : 1:{i + 1:x}" for i in range(16)) + " }"


def root(command, text=None, check=True):
    return subprocess.run(["sudo", "bash", "-c", command], input=text, text=True, check=check, capture_output=True).stdout


def inside(space, args):
    return ["sudo", "ip", "netns", "exec", space, "sudo", "-u", "peer", "env", "-i", "HOME=/home/peer", "PATH=/usr/bin:/bin", *args]


def address(i):
    """Every node is alone in its /16, so no limit on address ranges matters. The last byte picks the round trip."""
    spread = hashlib.sha256(b"trip%d" % i).digest()
    return f"{20 + i // 200}.{i % 200 + 1}.{spread[0] % 250}.{spread[1] % 240 + 1}"


class Program:
    """A process that prints JSON lines."""

    def __init__(self, args, space, name):
        self.log = open(f"{WORK}/{name}.err", "w")
        self.p = subprocess.Popen(inside(space, args), stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=self.log, text=True)
        self.lines = queue.Queue()
        self.name = name
        threading.Thread(target=self.read, daemon=True).start()
        atexit.register(self.stop)

    def read(self):
        for l in self.p.stdout:
            self.lines.put(json.loads(l))
        self.lines.put(None)

    def next(self, wait):
        a = self.lines.get(timeout=wait)
        if a is None:
            raise RuntimeError(f"{self.name} ended: " + open(self.log.name).read()[-2000:])
        return a

    def pid(self):
        """The program itself, below sudo, ip and env"""
        at = self.p.pid
        while True:
            below = open(f"/proc/{at}/task/{at}/children").read().split()
            if not below:
                return at
            at = int(below[0])

    def stop(self):
        if self.p.poll() is None:
            subprocess.run(["sudo", "kill", "-9", str(self.pid())], check=False)
        self.p.wait()


class Lab:
    def __init__(self, go, blood=0, blood_bin="kadlab-a0", seed=1):
        os.makedirs(WORK, exist_ok=True)
        os.chmod(WORK, 0o777)
        self.total, self.subjects, self.seed, self.dead = go + blood, 0, seed, set()
        dice = random.Random(seed)
        self.blood = set(dice.sample(range(self.total), blood))
        root("""for n in $(ip netns list | awk '{print $1}' | grep '^dh'); do ip netns del $n; done
            ip netns add dhfarm
            ip netns exec dhfarm bash -c 'ip link set lo up; sysctl -qw net.ipv4.ip_forward=0 net.ipv4.conf.all.rp_filter=0 net.ipv4.conf.default.rp_filter=0
            for a in 20 21 22 23 24 25 26 27 28 29 30 31 32 33 34 35; do ip route add local $a.0.0.0/8 dev lo; done
            nft -f -'""", """table inet lab {
                set dead { type ipv4_addr; }
                chain in { type filter hook input priority 0; ip daddr @dead drop; }
                chain out { type filter hook output priority 0; ip saddr @dead drop; }
                chain sort { type filter hook postrouting priority 0; oifname "dhv*" meta priority set ip saddr & 0.0.0.15 SORT
                }
            }""".replace("SORT", SORT))
        with open(f"{WORK}/nodes", "w") as f:
            for i in range(self.total):
                f.write(f"{i} {address(i)} {'blood' if i in self.blood else 'go'}\n")
        self.farm = Program([f"{BIN}/kadlab-go", "farm", f"{WORK}/nodes"], "dhfarm", "farm")
        self.ids = {int(k): bytes.fromhex(v) for k, v in self.farm.next(600)["ids"].items()}
        json.dump({k: v.hex() for k, v in self.ids.items()}, open(f"{WORK}/ids", "w"))
        self.number = {v: k for k, v in self.ids.items()}
        self.place = {i: int.from_bytes(hashlib.sha256(p).digest()) for i, p in self.ids.items()}
        self.tables(seed)
        self.others = {}
        seeds = self.seeds("farmseeds", [i for i in range(self.total) if i not in self.blood][:20])
        open(f"{WORK}/nojobs", "w").close()
        for i in self.blood:
            self.others[i] = Program([f"{BIN}/{blood_bin}", str(i), address(i), "server", seeds, f"{WORK}/nojobs"], "dhfarm", f"other{i}")
        for p in self.others.values():
            p.next(300)

    def ask(self, line, wait=600):
        self.farm.p.stdin.write(line + "\n")
        self.farm.p.stdin.flush()
        return self.farm.next(wait)

    def seeds(self, name, some):
        path = f"{WORK}/{name}"
        with open(path, "w") as f:
            for i in some:
                f.write(f"/ip4/{address(i)}/udp/4001/quic-v1/p2p/{base58(self.ids[i])}\n")
        return path

    def tables(self, seed, kept=0, gone=()):
        self.ask(f"tables {seed} {kept} " + " ".join(map(str, gone)))

    def mute(self, some=()):
        self.ask("mute " + " ".join(map(str, some)))

    def kill(self, some):
        """These vanish without a word. Whatever they send is lost as well."""
        some = set(some)
        for verb, change in (("delete", self.dead - some), ("add", some - self.dead)):
            if change:
                root("ip netns exec dhfarm nft -f -", "\n".join(f"{verb} element inet lab dead {{ {address(i)} }}" for i in change))
        self.dead = some

    def nearest(self, key, n=20, without=()):
        """The truth: the live servers nearest to a key"""
        at = int.from_bytes(hashlib.sha256(key).digest())
        some = [i for i in self.place if i not in self.dead and i not in without]
        return sorted(some, key=lambda i: self.place[i] ^ at)[:n]


def base58(raw):
    n, text = int.from_bytes(raw), ""
    while n:
        n, r = divmod(n, 58)
        text = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"[r] + text
    return "1" * (len(raw) - len(raw.lstrip(b"\0"))) + text


class Subject:
    """A node under test"""

    def __init__(self, lab, binary, role="client", loss=0.0, flags=(), seeds=10, number=None):
        lab.subjects += 1
        k = lab.subjects
        self.lab, self.binary, self.space, self.k = lab, binary, f"dhs{k}", k
        self.go = "go" in binary
        self.ip = f"60.{k}.0.1"
        half = "".join(f"tc class add dev $1 parent 1: classid 1:{i + 1:x} htb rate 10gbit quantum 60000\n"
                       f"tc qdisc add dev $1 parent 1:{i + 1:x} netem limit 100000 delay {t / 2}ms {t / 50}ms loss {loss}%\n" for i, t in enumerate(TRIPS))
        root(f"""set -e; ip netns add {self.space}
            ip -n dhfarm link add dhv{k} type veth peer name v0 netns {self.space}
            ip -n dhfarm addr add 60.{k}.0.254/24 dev dhv{k}; ip -n dhfarm link set dhv{k} up
            ip -n {self.space} link set lo up; ip -n {self.space} addr add {self.ip}/24 dev v0; ip -n {self.space} link set v0 up
            ip -n {self.space} route add default via 60.{k}.0.254
            cat > {WORK}/shape{k} <<'X'\ntc qdisc add dev $1 root handle 1: htb default 1\n{half}X
            ip netns exec dhfarm bash -e {WORK}/shape{k} dhv{k}; ip netns exec {self.space} bash -e {WORK}/shape{k} v0
            ip netns exec {self.space} nft -f -""", """table inet lab {
                set dialed { type ipv4_addr; flags dynamic; size 65535; }
                chain out { type filter hook output priority 0; meta l4proto udp @th,64,8 & 0xf0 == 0xc0 add @dialed { ip daddr }
                }
                chain sort { type filter hook postrouting priority 0; meta priority set ip daddr & 0.0.0.15 SORT
                }
            }""".replace("SORT", SORT))
        self.jobs = open(f"{WORK}/jobs{k}", "w")
        dice = random.Random(lab.seed * 1000 + 7)
        some = dice.sample([i for i in range(lab.total) if i not in lab.dead], seeds)
        path = lab.seeds(f"seeds{k}", some)
        name = str(number or f"subject{k}")
        if self.go:
            args = [f"{BIN}/{binary}", "node", "-number", name, "-ip", self.ip, "-seeds", path, *(["-server"] if role == "server" else []), *flags, self.jobs.name]
        else:
            args = [f"{BIN}/{binary}", name, self.ip, role, path, self.jobs.name, *flags]
        self.p = Program(args, self.space, f"subject{k}")
        self.asked, self.firsts, self.early = 0, {}, {}
        self.ready = self.p.next(400)
        self.id = self.ready["peer"]
        self.main = self.p.pid()
        self.before = ({"out": 0, "into": 0, "packets_out": 0, "packets_in": 0, "cpu": 0}, 0)
        self.birth = self.cost()

    def start(self, kind, key=b"", want="0"):
        self.asked += 1
        self.jobs.write(f"{self.asked} {kind} {key.hex() or '00'} {want}\n")
        self.jobs.flush()
        return self.asked

    def wait(self, number, limit=600):
        while number not in self.early:
            a = self.p.next(limit)
            if a.get("event") == "first":
                self.firsts[a["number"]] = float(a["ms"])
                continue
            self.early[a["number"]] = a
        a = self.early.pop(number)
        if number in self.firsts:
            a["first_ms"] = self.firsts.pop(number)
        a["ms"] = float(a.get("ms", 0))
        return a

    def do(self, kind, key=b"", want="0", rest=0.4):
        """One job, and what it cost: also what comes in the time of `rest` after its end"""
        self.cost()
        a = self.wait(self.start(kind, key, want))
        time.sleep(rest)
        a["cost"] = self.cost()
        return a

    def meters(self):
        text = root(f"cd /; ip netns exec {self.space} bash -c 'cat /sys/class/net/v0/statistics/{{tx_bytes,rx_bytes,tx_packets,rx_packets}}; nft list set inet lab dialed; nft flush set inet lab dialed'")
        n = [int(x) for x in text.split("\n")[:4]]
        cpu = 0
        for t in glob.glob(f"/proc/{self.main}/task/*/schedstat"):
            try:
                cpu += int(open(t).read().split()[0])
            except OSError:
                pass
        return dict(out=n[0], into=n[1], packets_out=n[2], packets_in=n[3], cpu=cpu / 1e6), len(re.findall(r"\d+\.\d+\.\d+\.\d+", text))

    def cost(self):
        now = self.meters()
        d = {k: now[0][k] - self.before[0][k] for k in now[0]}
        d["dials"] = now[1]
        self.before = now
        return d

    def memory(self):
        return int(re.search(r"VmRSS:\s+(\d+)", open(f"/proc/{self.main}/status").read())[1]) / 1024

    def stop(self):
        self.p.stop()
        root(f"ip netns del {self.space}", check=False)
