"""Asks the public DHT the same questions through Blood and through go at the same time, and compares.

    pubdht.py run BLOOD GO KEYS OUT [WIDTH]    KEYS has lines `KIND KEY WANT`; OUT gets one JSON line for each
    pubdht.py show OUT...                      counts only

BLOOD is a build of pkg/pubdht, GO of peers/go/cmd/pubdht. Both are clients and write nothing to others.
WIDTH questions are under way at once (3). OUT names strangers' peers, so it stays where it was made.
"""
import atexit, collections, json, os, queue, statistics, subprocess, sys, tempfile, threading, time


class Side:
    def __init__(self, name, program, seeds, folder):
        self.name, self.answers, self.jobs = name, queue.Queue(), open(f"{folder}/{name}.jobs", "w")
        self.process = subprocess.Popen([program, seeds, self.jobs.name], stdout=subprocess.PIPE, text=True)
        threading.Thread(target=self.read, daemon=True).start()

    def read(self):
        for line in self.process.stdout:
            self.answers.put(json.loads(line))
        self.answers.put(None)

    def next(self, wait):
        a = self.answers.get(timeout=wait)
        if a is None:
            sys.exit(f"{self.name} ended early")
        return a

    def say(self, line):
        self.jobs.write(line + "\n")
        self.jobs.flush()


def run(blood, go, keys, out, width=3):
    folder = tempfile.mkdtemp(prefix="pubdht")
    seeds = f"{folder}/seeds"
    with open(seeds, "w") as f:
        subprocess.run([go, "bootstrap"], stdout=f, check=True)
    sides = [Side("blood", blood, seeds, folder), Side("go", go, seeds, folder)]
    for s in sides:
        atexit.register(s.process.kill)
    for s in sides:
        print(s.name, "ready with", s.next(180)["peers"], "peers", file=sys.stderr)
    jobs = [l.split() for l in open(keys) if l.strip()]
    got, asked, done = {}, 0, 0
    with open(out, "w") as f:
        while done < len(jobs):
            while asked < len(jobs) and asked - done < int(width):
                kind, key, want = jobs[asked]
                got[asked] = {"kind": kind, "key": key, "want": int(want), "at": int(time.time())}
                for s in sides:
                    s.say(f"{asked} {kind} {key} {want}")
                asked += 1
            for s in sides:
                try:
                    a = s.next(0.05)
                except queue.Empty:
                    continue
                one = got[a.pop("number")]
                one[s.name] = {k: v for k, v in a.items() if k not in ("event", "kind")}
                if len([x for x in sides if x.name in one]) == 2:
                    f.write(json.dumps(one) + "\n")
                    f.flush()
                    done += 1
    for s in sides:
        s.say("end")
    print("go was kept from writing", sides[1].next(70).get("refused"), "times", file=sys.stderr)
    for s in sides:
        s.process.wait(20)


def show(paths):
    rows = [json.loads(l) for p in paths for l in open(p)]
    for kind in ("get", "find", "peer"):
        some = [r for r in rows if r["kind"] == kind]
        if not some:
            continue
        both = [r for r in some if r["blood"]["found"] and r["go"]["found"]]
        only = {s: len([r for r in some if r[s]["found"]]) - len(both) for s in ("blood", "go")}
        print(f"{kind}: {len(some)} questions, {len(set(r['key'] for r in some))} keys: both {len(both)}, "
              f"only blood {only['blood']}, only go {only['go']}, neither {len(some) - len(both) - sum(only.values())}")
        if kind == "get":
            c = collections.Counter("same record" if r["blood"]["value"] == r["go"]["value"] else
                                    "same sequence" if r["blood"]["sequence"] == r["go"]["sequence"] else
                                    "blood newer" if r["blood"]["sequence"] > r["go"]["sequence"] else "go newer" for r in both)
            print("  ", dict(c))
        if kind == "find":
            of = lambda s: sum(len(set(r[s]["providers"])) for r in both)
            shared = sum(len(set(r["blood"]["providers"]) & set(r["go"]["providers"])) for r in both)
            print(f"   providers: blood {of('blood')}, go {of('go')}, shared {shared}; with addresses: "
                  f"blood {sum(r['blood']['with_addrs'] for r in both)}, go {sum(r['go']['with_addrs'] for r in both)}")
        for name, part in (("both found", both), ("neither", [r for r in some if not r["blood"]["found"] and not r["go"]["found"]])):
            for field in ("first_ms", "ms"):
                for s in ("blood", "go"):
                    t = sorted(r[s][field] for r in part if field in r[s])
                    if t:
                        print(f"   {name}, {field} {s}: median {statistics.median(t):.0f}, p90 {t[len(t) * 9 // 10]}, max {t[-1]}")


if __name__ == "__main__":
    if sys.argv[1:2] == ["run"] and len(sys.argv) in (6, 7):
        run(*sys.argv[2:])
    elif sys.argv[1:2] == ["show"]:
        show(sys.argv[2:])
    else:
        sys.exit(__doc__)
