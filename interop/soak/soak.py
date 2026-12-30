#!/usr/bin/env python3
"""A long run of Blood nodes under a mixed load, and its recorder. Runs as root. Everything it starts runs as `peer`
in the network namespace `soak` (see network.sh), which has no way out.

  soak.py run DIR BIN SECONDS     starts everything, records every minute, sums up every hour and at the end
      [RESTART]                   after so many seconds node b is stopped and started again, with the state it kept
  soak.py sum DIR                 sums up what has been recorded so far

DIR/record.jsonl has a line per minute, DIR/NAME.log what each program says, DIR/events.log starts, ends and crashes,
DIR/summary.txt the result. What crashes is not started again. On purpose, only node b is, and a peer of go, rust or js once it has
PEER_LIMIT kB of memory, so that a small machine lasts for the whole run. PEERS names the folder with the go, rust and js peers.
"""
import json, os, random, re, resource, shutil, signal, subprocess, sys, threading, time

PEERS = os.environ.get('PEERS', os.path.join(os.path.dirname(os.path.abspath(__file__)), '../peers'))
NODES = ['a', 'b', 'c']
WAYS = {'tcp': '/tcp/4000/p2p/', 'ws': '/ws/p2p/', 'quic': '/quic-v1/p2p/', 'webtransport': '/webtransport/', 'webrtc': '/webrtc-direct/'}
# What the crowds do. Those with pubsub stay out of the DHT, or they would all know each other: then every newcomer passes
# recent messages on to the next, and a message outlives the two minutes for which the nodes remember it.
ACTS = {'tcp': 'gossip,push,reserve', 'ws': 'kad,push', 'quic': 'gossip,push', 'webtransport': 'kad', 'webrtc': 'gossip'}
HOUR = 3600
# The peers of the others write down every message.
LOG_LIMIT = 8_000_000
# Our nodes write a line of 2 KB each minute.
NODE_LOG_LIMIT = 200_000_000
PEER_LIMIT = int(os.environ.get('PEER_LIMIT', 2_000_000))


def as_peer(args):
    """Each of these replaces itself with the next, so the process keeps its number."""
    return ['ip', 'netns', 'exec', 'soak', 'setpriv', '--reuid=peer', '--regid=peer', '--clear-groups', 'env', '-i',
            'PATH=/opt/node/bin:/usr/bin:/bin', 'LD_LIBRARY_PATH=/usr/local/lib', 'HOME=/tmp', *args]


def keep(pipe, path, left):
    """Writes down what a program says, up to a limit, and goes on reading so that it never waits."""
    with open(path, 'ab', buffering=0) as f:
        while data := pipe.read1(65536):
            f.write(data[:left])
            left -= len(data[:left])


class Run:
    def __init__(self, folder, binary, seconds, restart):
        self.d, self.bin, self.seconds, self.restart_at = folder, binary, seconds, restart
        self.start = time.time()
        self.kids, self.args, self.short, self.tally = {}, {}, [], {}
        self.gone, self.ending, self.stopped = set(), False, False
        os.makedirs(folder)
        os.makedirs(f'{folder}/state')
        shutil.chown(f'{folder}/state', 'peer', 'peer')

    def event(self, text):
        with open(f'{self.d}/events.log', 'a') as f:
            f.write(f'{time.strftime("%F %T")} {time.time() - self.start:.0f} {text}\n')

    def begin(self, name, args):
        kid = subprocess.Popen(as_peer(args), stdout=subprocess.PIPE, stderr=subprocess.PIPE, stdin=subprocess.DEVNULL)
        self.kids[name], self.args[name] = kid, args
        limit = NODE_LOG_LIMIT if name in NODES else LOG_LIMIT
        for pipe, end in ((kid.stdout, 'log'), (kid.stderr, 'err')):
            threading.Thread(target=keep, args=(pipe, f'{self.d}/{name}.{end}', limit), daemon=True).start()
        self.event(f'start {name}: pid {self.kids[name].pid}: {" ".join(args)}')

    def again(self, name, why):
        """Stops it as an operator would, and starts it with the same command line."""
        kid = self.kids[name]
        self.event(f'restart {name}: {why}')
        kid.terminate()
        try: status = kid.wait(30)
        except subprocess.TimeoutExpired:
            kid.kill()
            status = f'{kid.wait()}, killed after 30 s'
        self.event(f'{name} ended with status {status}')
        self.begin(name, self.args[name])

    def tend(self):
        if self.restart_at and time.time() - self.start >= self.restart_at and 'b' not in self.gone:
            self.restart_at = 0
            self.again('b', 'planned')
        for name in ('go', 'rust', 'js'):
            if name not in self.gone and memory(self.kids[name].pid).get('Rss', 0) > PEER_LIMIT: self.again(name, 'it is over PEER_LIMIT')

    def address(self, name, want):
        path = f'{self.d}/{name}.log'
        for _ in range(150):
            text = open(path).read() if os.path.exists(path) else ''
            for x in re.findall(r'"(/ip4/[^"]*/p2p/[^"]*)"', text):
                if want in x: return x
            time.sleep(0.2)
        raise RuntimeError(f'{name} has no address with {want}')

    def node(self, name, i, more):
        self.begin(name, [self.bin, 'node', '--ip', f'45.0.0.{i}', '--port', '4000', '--seed', str(i), '--every', '60',
                          '--for', str(self.seconds + 600), *more])

    def begin_all(self):
        # Peers of the others that stay for the whole time
        for i, (impl, do) in enumerate([('go', 'kad'), ('rust', 'gossipsub'), ('js', 'kad')]):
            self.begin(impl, [f'{PEERS}/{impl}/peer.sh', '--mode', 'listen', '--do', do, '--listen', f'/ip4/10.9.0.{10 + i}/tcp/4000',
                              '--seed', f'{100 + i:064x}', '--timeout', str(self.seconds + 600)])
        others = [self.address(x, '/tcp/') for x in ('go', 'rust', 'js')]
        every = 'tcp,ws,quic,webtransport,webrtc'
        self.node('a', 1, ['--on', f'{every},gossip,score,kad,relay,autonat', '--join', ','.join(others), '--publish', '1000', '--provide', '20000'])
        a = self.address('a', WAYS['tcp'])
        self.node('b', 2, ['--on', f'{every},gossip,kad,relay,autonat,reach', '--join', ','.join([a, *others]), '--publish', '3000', '--provide', '15000',
                         '--state', f'{self.d}/state/b'])
        # c has only its transports and a place at a, so it shows what connections alone cost.
        self.node('c', 3, ['--on', every, '--relay', a, '--join', self.address('b', WAYS['quic'])])
        for w, pat in WAYS.items():
            to = [self.address(n, pat) for n in NODES]
            if w == 'tcp': to.append(f'{a}/p2p-circuit/p2p/{to[2].split("/p2p/")[1]}')
            self.begin(f'churn-{w}', [self.bin, 'churn', '--to', ','.join(to), '--rate', '500' if w.startswith('web') else '1000', '--most', '25', '--stay', '15000',
                                      '--spread', '1', '--acts', ACTS[w], '--for', str(self.seconds), '--every', '60'])
        self.targets = [(w, self.address(n, WAYS[w])) for n in NODES for w in ('tcp', 'ws', 'quic')]

    def go(self):
        self.begin_all()
        time.sleep(3)
        end = self.start + self.seconds
        next_record, next_visit, next_sum, n = time.time(), time.time() + 10, self.start + HOUR, 0
        while time.time() < end and not self.stopped:
            now = time.time()
            if now >= next_visit:
                next_visit = now + 10
                self.visit(n)
                n += 1
            if now >= next_record:
                next_record += 60
                self.record()
                self.tend()
            if now >= next_sum:
                next_sum += HOUR
                summary(self.d, False)
            self.reap()
            time.sleep(1)
        self.event('end of the load')
        self.record()
        self.ending = True
        self.halt([x for x in self.kids if x not in NODES])
        # What stays once everybody has gone
        time.sleep(180)
        self.record(rest=True)
        self.halt(NODES)
        time.sleep(10)
        for name, p in self.kids.items():
            if p.poll() is None:
                self.event(f'{name} did not stop by itself')
                p.kill()
        self.event('over')
        summary(self.d, True)

    def halt(self, names):
        for name in names:
            if self.kids[name].poll() is None: self.kids[name].terminate()

    def visit(self, n):
        """One short-lived peer of go, rust or js"""
        impl = ['go', 'rust', 'js'][n % 3]
        kind, to = self.targets[(n * 7 + n // 9) % len(self.targets)]
        do = ['ping', 'identify', 'kad-provide', 'gossipsub'][n // 3 % 4]
        if '45.0.0.3/' in to and do in ('kad-provide', 'gossipsub'): do = 'ping'
        args = [f'{PEERS}/{impl}/peer.sh', '--mode', 'dial', '--do', do, '--transport', kind, '--seed', f'{random.getrandbits(256):064x}',
                '--peer', to, '--timeout', '15', '--key', f'k{n}']
        if do == 'kad-provide': args += ['--listen', f'/ip4/10.9.1.{1 + n % 250}/' + {'tcp': 'tcp/0', 'ws': 'tcp/0/ws', 'quic': 'udp/0/quic-v1'}[kind]]
        p = subprocess.Popen(as_peer(args), stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, stdin=subprocess.DEVNULL)
        self.short.append((f'{impl} {do} {kind}', time.time(), p))

    def reap(self):
        left = []
        for key, at, p in self.short:
            if p.poll() is None:
                if time.time() - at > 40: p.kill()
                left.append((key, at, p))
                continue
            out = p.stdout.read().decode('utf8', 'replace')
            p.stdout.close()
            good, bad = self.tally.get(key, (0, 0))
            self.tally[key] = (good + (p.returncode == 0), bad + (p.returncode != 0))
            if p.returncode != 0 and bad < 20: self.event(f'visit failed: {key}: {out[-300:].strip()}')
        self.short = left
        for name, p in self.kids.items():
            if p.poll() is not None and name not in self.gone:
                self.gone.add(name)
                said = open(f'{self.d}/{name}.err', errors='replace').read()[-500:]
                self.event(f'CRASH {name}: status {p.returncode}: {said!r}')

    def record(self, rest=False):
        row = {'t': round(time.time() - self.start), 'rest': rest, 'load': os.getloadavg()[0],
               'visits': [sum(x[i] for x in self.tally.values()) for i in (0, 1)], 'procs': {}}
        for name, p in self.kids.items():
            try:
                kb = memory(p.pid)
                stat = open(f'/proc/{p.pid}/stat').read().rsplit(')', 1)[1].split()
                row['procs'][name] = {'rss': kb['Rss'], 'private': kb['Private_Clean'] + kb['Private_Dirty'], 'fds': len(os.listdir(f'/proc/{p.pid}/fd')),
                                      'cpu': (int(stat[11]) + int(stat[12])) / os.sysconf('SC_CLK_TCK')}
            except (OSError, KeyError) as e:
                row['procs'][name] = {'gone': str(e)}
        with open(f'{self.d}/record.jsonl', 'a') as f: f.write(json.dumps(row) + '\n')


def memory(pid):
    try: roll = open(f'/proc/{pid}/smaps_rollup').read()
    except OSError: return {}
    return {k: int(v) for k, v in re.findall(r'^(\w+): +(\d+) kB', roll, re.M)}


def books(d, name):
    """What a node wrote about itself, with times since the start of the run: after a restart its own begin at 0 again."""
    starts = [int(x.split()[2]) for x in open(f'{d}/events.log', errors='replace') if f' start {name}: ' in x]
    out, n, was = [], 0, -1
    for x in lines(f'{d}/{name}.log'):
        if 't' not in x: continue
        if x['t'] < was: n += 1
        was = x['t']
        out.append({**x, 't': x['t'] + (starts[n] if n else 0)})
    return out


def window(last):
    """From when on growth is judged: the later half of a long run, else the last 12 hours without the first one"""
    return max(HOUR, min(last - 12 * HOUR, last / 2))


def lines(path):
    out = []
    if not os.path.exists(path): return out
    for x in open(path, errors='replace'):
        try: out.append(json.loads(x))
        except ValueError: pass
    return out


def slope(pts):
    """Growth per hour by least squares over the means of whole hours, and twice its standard error. Neighbouring
    minutes are not independent, so they would make it look too certain."""
    hours = {}
    for t, y in pts: hours.setdefault(int(t // HOUR), []).append((t / HOUR, y))
    means = [tuple(sum(p[i] for p in h) / len(h) for i in (0, 1)) for h in hours.values() if len(h) >= 20]
    n = len(means)
    if n < 4: return None
    mx, my = sum(x for x, _ in means) / n, sum(y for _, y in means) / n
    sxx = sum((x - mx) ** 2 for x, _ in means)
    k = sum((x - mx) * (y - my) for x, y in means) / sxx
    rest = sum((y - my - k * (x - mx)) ** 2 for x, y in means)
    return k, 2 * (rest / (n - 2) / sxx) ** 0.5


def table_row(name, pts, last):
    """The values at some times, the last, the largest, and the growth since `window`"""
    at = [next((y for t, y in pts if t >= x), '-') for x in (600, HOUR, 6 * HOUR, 12 * HOUR)]
    k = slope([p for p in pts if p[0] >= window(last)])
    grows = f'{k[0]:+.4g} +- {k[1]:.2g}' if k else 'too early'
    return f'{name:26}' + ''.join(f'{x:>11}' for x in [*at, pts[-1][1], max(y for _, y in pts)]) + f'{grows:>24}'


def verdict(d, last):
    out = []
    for name in NODES:
        k = slope([(x['t'], x['heap_used'] / 1024) for x in books(d, name) if window(last) <= x['t'] <= last])
        if not k:
            out.append(f'  {name}: too little data')
            continue
        low, high = k[0] - k[1], k[0] + k[1]
        word = 'still GROWING' if low > 0 else 'falling' if high < 0 else 'level' if high < 50 else 'not certain'
        out.append(f'  {name}: heap in use changes by {k[0]:+.1f} +- {k[1]:.1f} kB an hour: {word}')
    return out


def summary(d, final):
    rows = lines(f'{d}/record.jsonl')
    if not rows: return
    load = [r for r in rows if not r['rest']]
    last = load[-1]['t']
    again = [x for x in open(f'{d}/events.log', errors='replace') if ' restart ' in x]
    crashes = [x[:600] for x in open(f'{d}/events.log', errors='replace') if ' CRASH ' in x or 'recorder failed' in x]
    ends = [x for w in WAYS for x in lines(f'{d}/churn-{w}.log')[-1:]]
    head = f'{"":26}' + ''.join(f'{x:>11}' for x in ('10 min', '1 h', '6 h', '12 h', 'last', 'largest')) + f'{"growth per hour":>24}'
    out = [f'{"FINAL" if final else "SO FAR"}: {last / HOUR:.1f} hours of load, {len(load)} records', '',
           f'From hour {window(last) / HOUR:.1f} on:', *verdict(d, last), '',
           f'crashes: {len(crashes)}', *('  ' + x.strip() for x in crashes),
           f'restarts on purpose: {len(again)}', *('  ' + x.strip() for x in again),
           f'short peers of go, rust and js: {load[-1]["visits"][0]} good, {load[-1]["visits"][1]} failed',
           f'Blood peers that came and went: {sum(x.get("made", 0) for x in ends)}, connected {sum(x.get("met", 0) for x in ends)}', '',
           'From outside, memory in kB. "+-" is twice the standard error.', head]
    for name in load[-1]['procs']:
        mine = [(r['t'], r['procs'][name]) for r in load if 'rss' in r['procs'].get(name, {})]
        if not mine: continue
        for what in ('rss', 'private', 'fds'): out.append(table_row(f'{name} {what}', [(t, x[what]) for t, x in mine], last))
        # Less than before means a new process.
        used = sum(y[1]['cpu'] - x[1]['cpu'] if y[1]['cpu'] >= x[1]['cpu'] else y[1]['cpu'] for x, y in zip(mine, mine[1:]))
        out.append(f'{name} cpu: {100 * used / max(1, mine[-1][0] - mine[0][0]):.1f} % of one')
    out += ['', "The nodes' own books. heap_used is what malloc has handed out, without fragmentation. If it grows without an end,", 'something is kept for ever.']
    for name in NODES:
        log = [x for x in books(d, name) if x['t'] <= last]
        if not log: continue
        out += ['', f'node {name:21}{head[26:]}']
        for key in log[-1]:
            pts = [(x['t'], x[key]) for x in log if key in x]
            if key != 't' and max(y for _, y in pts) > 0: out.append(table_row('  ' + key, pts, last))
    if final:
        out += ['', 'Three minutes after the load ended, with nobody there (kB):']
        out += [f'  {n}: rss {r["procs"][n].get("rss")}, private {r["procs"][n].get("private")}' for r in rows if r['rest'] for n in NODES]
    with open(f'{d}/summary.tmp', 'w') as f: f.write('\n'.join(out) + '\n')
    os.replace(f'{d}/summary.tmp', f'{d}/summary.txt')


def main():
    if sys.argv[1] == 'sum':
        summary(sys.argv[2], False)
        print(open(f'{sys.argv[2]}/summary.txt').read())
        return
    # A crowd is one process, and each of its peers needs a dozen files.
    resource.setrlimit(resource.RLIMIT_NOFILE, (65536, 65536))
    run = Run(sys.argv[2], sys.argv[3], int(sys.argv[4]), int(sys.argv[5]) if len(sys.argv) > 5 else 0)

    def stop(*_): run.stopped = True
    signal.signal(signal.SIGTERM, stop)
    try: run.go()
    except BaseException as e:
        run.event(f'the recorder failed: {type(e).__name__}: {e}')
        for p in run.kids.values(): p.kill()
        raise


if __name__ == '__main__': main()
