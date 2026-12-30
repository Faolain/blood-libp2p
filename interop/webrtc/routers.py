"""routers.py [ROUNDS] [FILTER...]: calls over a relay (`/webrtc`) and hole punches (DCUtR) through every pair of routers.

    rcN-a -- rcN-ra --+-- rcN-net (relay, STUN) --+-- rcN-rb -- rcN-b

`rcN-*` are network namespaces without a way out, N for each worker, made here and removed at the end. Runs as root in
the VM. The addresses in the middle are public ones, so Blood runs with its usual dial policy. Both ends are `peerd`,
PEERD names it. A FILTER is a regular expression, and only cases whose name has one of them run. WORKERS=N at a time,
whose numbers begin at FIRST=N if two runs go on at once, and LOG=FILE, which gets a line of JSON for each trial.
LOSS=N drops N percent of what each router sends.

The routers, by what they do to UDP and TCP alike (RFC 4787):

    open     one outside port for everybody, and anybody gets in there
    near     the same, but only hosts that were sent something get in
    port     the same, but only from the very port that was sent something. Most homes
    strict   another outside port for every destination, and only that one gets in

The outside port of 4001, where the peers listen, is another number, so that nobody gets through by guessing."""
import collections, itertools, json, os, queue, re, subprocess, sys, threading, time

PEERD = os.environ.get('PEERD', '/tmp/peerd')
KINDS = ('open', 'near', 'port', 'strict')
MIDDLE, SECOND, STUN = '11.0.0.1', '11.0.0.9', '11.0.0.1:3478'
RELAY = {'tcp': f'/ip4/{MIDDLE}/tcp/4001', 'ws': f'/ip4/{MIDDLE}/tcp/4002/ws', 'quic': f'/ip4/{MIDDLE}/udp/4003/quic-v1', 'webtransport': f'/ip4/{MIDDLE}/udp/4004/quic-v1/webtransport'}
OWN = {'tcp': '/ip4/0.0.0.0/tcp/4001', 'ws': '/ip4/0.0.0.0/tcp/4001/ws', 'quic': '/ip4/0.0.0.0/udp/4001/quic-v1'}
HERE = os.path.dirname(os.path.abspath(__file__))
END = 45
LOSS = os.environ.get('LOSS', '0')

def sh(line, check=True): return subprocess.run(line, shell=True, check=check, capture_output=True, text=True)

class Net:
    """Two homes and the middle for one worker."""
    def __init__(self, n): self.name = f'rc{n}-'; self.stun = None
    def inside(self, ns): return ['ip', 'netns', 'exec', self.name + ns, 'setpriv', '--reuid=peer', '--regid=peer', '--init-groups', '--']
    def build(self, kinds, loss='0'):
        # Anew for each trial, so that none profits from the ports that the one before has opened.
        self.remove(); me, net = self.name, self.name + 'net'
        for n in ('net', 'ra', 'rb', 'a', 'b'): sh(f'ip netns add {me}{n} && ip -n {me}{n} link set lo up')
        sh(f'ip -n {net} link add br0 type bridge && ip -n {net} addr add {MIDDLE}/24 dev br0 && ip -n {net} addr add {SECOND}/24 dev br0 && ip -n {net} link set br0 up')
        sh(f'ip -n {net} link add out type dummy && ip -n {net} link set out up && ip -n {net} route add default dev out')
        for i, (x, kind) in enumerate(zip('ab', kinds), 1):
            r, h, wan, host = me + 'r' + x, me + x, f'11.0.0.{i + 1}', f'10.71.{i}.2'
            sh(f'ip -n {r} link add wan type veth peer name to-{x} netns {net} && ip -n {r} link add lan type veth peer name eth0 netns {h}')
            sh(f'ip -n {net} link set to-{x} master br0 up && ip -n {r} addr add {wan}/24 dev wan && ip -n {r} link set wan up')
            sh(f'ip -n {r} addr add 10.71.{i}.1/24 dev lan && ip -n {r} link set lan up && ip -n {h} addr add {host}/24 dev eth0 && ip -n {h} link set eth0 up && ip -n {h} route add default via 10.71.{i}.1')
            sh(f'ip netns exec {r} sysctl -qw net.ipv4.ip_forward=1')
            rules = []
            if kind == 'strict': rules += ['-t nat -A POSTROUTING -o wan -j MASQUERADE --random-fully']
            else:
                rules += [f'-t nat -A POSTROUTING -o wan -p {p} --sport 4001 -j SNAT --to-source {wan}:14001' for p in ('tcp', 'udp')]
                rules += ['-t nat -A POSTROUTING -o wan -j MASQUERADE']
            if kind in ('open', 'near'):
                rules += [f'-t nat -A PREROUTING -i wan -p {p} --dport 14001 -j DNAT --to-destination {host}:4001' for p in ('tcp', 'udp')]
                rules += [f'-t nat -A PREROUTING -i wan -j DNAT --to-destination {host}']
            if kind == 'near': rules += ['-A FORWARD -i lan -m recent --name out --rdest --set', '-A FORWARD -i wan -m recent --name out --rsource --rcheck -j ACCEPT']
            if kind == 'open': rules += ['-A FORWARD -i wan -j ACCEPT']
            rules += ['-A INPUT -i wan -j DROP', '-A FORWARD -i wan -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT', '-A FORWARD -i wan -j DROP']
            for rule in rules: sh(f'ip netns exec {r} iptables {rule}')
            sh(f'tc -n {r} qdisc add dev wan root netem delay 10ms loss {loss}%')
        self.stun = subprocess.Popen([*self.inside('net'), 'python3', HERE + '/stun.py', *STUN.split(':')])
        time.sleep(0.3)
    def remove(self):
        if self.stun: self.stun.terminate(); self.stun.wait(); self.stun = None
        for n in ('net', 'ra', 'rb', 'a', 'b'): sh(f'ip netns del {self.name}{n}', check=False)

class Peer:
    """A `peerd` whose lines are read as they come."""
    def __init__(self, prefix, *args):
        self.p = subprocess.Popen([*prefix, PEERD, *args], stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True); self.lines = []; self.new = threading.Condition()
        self.t = threading.Thread(target=self.read, daemon=True); self.t.start()
    def read(self):
        for line in self.p.stdout:
            with self.new: self.lines.append(line.strip()); self.new.notify_all()
        with self.new: self.lines.append(''); self.new.notify_all()
    def wait(self, what, secs):
        """The first line for which `what` answers something, or `None` when the program or the time is over."""
        end, at = time.time() + secs, 0
        with self.new:
            while True:
                while at < len(self.lines):
                    line = self.lines[at]; at += 1
                    if not line: return None
                    if line.startswith('{') and (got := what(json.loads(line))): return got
                if not self.new.wait(max(0, end - time.time())): return None
    def stop(self):
        self.p.terminate()
        try: self.p.wait(5)
        except subprocess.TimeoutExpired: self.p.kill(); self.p.wait()
        self.t.join(5); return self.lines

def trial(net, c):
    """One call or punch. Answers whether there was a direct connection that carried a ping, after how long, and why not."""
    net.build((c['a'], c['b']), LOSS); peers = []
    def run(ns, *args): peers.append(Peer(net.inside(ns), *args, '--timeout', str(END))); return peers[-1]
    try:
        r = run('net', '--mode', 'listen', '--do', 'relay', '--seed', 'aa' * 32, '--listen', ','.join(RELAY.values()))
        # One of them ends in the hash of a certificate.
        at = {k: r.wait(lambda e: e['event'] == 'listening' and e['addr'].startswith(v + '/') and e['addr'][len(v):].split('/')[1] in ('p2p', 'certhash') and e['addr'], 5) for k, v in RELAY.items()}
        if None in at.values(): return False, 0, 'no relay'
        near, far = at[c['ra']], at[c['rb']]
        punch = c['do'] == 'punch'; stun = ['--stun', STUN] if c['stun'] else []
        # The callee has to have a place at the relay, or nobody could call it.
        l = run('b', '--mode', 'listen', '--seed', '11' * 32, '--relay', far, *(['--do', 'dcutr'] if punch else ['--transport', 'webrtc', *stun]), *(['--listen', OWN['quic'] if not punch else OWN[c['rb']]] if c['callee'] != 'bare' else []))
        to = l.wait(lambda e: e['event'] == 'reservation' and e['addr'], 8)
        if not to: return False, 0, 'no place for the callee'
        # The callee's address at the relay, by the caller's way to it.
        to = near + '/p2p-circuit' + ('' if punch else '/webrtc') + '/p2p/' + l.wait(lambda e: e['event'] == 'listening' and e['peer'] if punch else e['event'] == 'listening' and 'webrtc' in e['addr'] and e['peer'], 5)
        more = ['--listen', OWN['quic'] if not punch else OWN[c['ra']]] if c['caller'] != 'bare' else []
        if c['caller'] == 'slot': more += ['--relay', near]
        t = time.time(); d = run('a', '--mode', 'dial', '--seed', '22' * 32, '--peer', to, *(['--do', 'dcutr'] if punch else ['--transport', 'webrtc', '--do', 'ping', *stun]), *more)
        if not d.wait(lambda e: e['event'] == 'connected' and 'p2p-circuit' in json.dumps(e), 10): return False, 0, 'no relayed connection: ' + ' '.join(d.lines[-2:])
        t = time.time(); how = d.wait(lambda e: {'done': 'ok', 'error': e.get('message') or 'error'}.get(e['event']), END)
        # A punch that has failed isn't an error to the one who dialed.
        return how == 'ok', time.time() - t, '' if how == 'ok' else how or 'no end in time'
    finally:
        said = [p.stop() for p in peers[::-1]]
        if os.environ.get('SHOW'): print(c, *('\n   '.join(x) for x in said), sep='\n   ', flush=True)

def cases():
    """Calls with every caller, with and without STUN, over relays of three transports, and punches over the same."""
    for a, b in itertools.product(KINDS, KINDS):
        for r in ('tcp', 'ws', 'quic'):
            for caller, stun in itertools.product(('bare', 'listens', 'slot'), (False, True)): yield dict(do='call', a=a, b=b, ra=r, rb=r, caller=caller, callee='listens', stun=stun)
            yield dict(do='punch', a=a, b=b, ra=r, rb=r, caller='listens', callee='listens', stun=False)
        # The callee listens nowhere, or only one of them comes to the relay over QUIC.
        yield dict(do='call', a=a, b=b, ra='webtransport', rb='webtransport', caller='bare', callee='listens', stun=False)
        for ra, rb, callee in (('quic', 'quic', 'bare'), ('quic', 'tcp', 'listens'), ('tcp', 'quic', 'listens')): yield dict(do='call', a=a, b=b, ra=ra, rb=rb, caller='listens', callee=callee, stun=False)

def name(c): return f"{c['do']} {c['a']}-{c['b']} {c['ra'] if c['ra'] == c['rb'] else c['ra'] + '/' + c['rb']} caller-{c['caller']} callee-{c['callee']}{' stun' if c['stun'] else ''}"

def probe(net):
    """What the routers really do, seen from a port of ours behind them and two hosts outside."""
    def ends(where, code): return subprocess.run([*net.inside(where), 'python3', '-c', code], capture_output=True, text=True).stdout.strip()
    good = True
    for kind in KINDS:
        net.build((kind, 'open'))
        server = subprocess.Popen([*net.inside('net'), 'python3', '-c', f'''
import socket
def at(ip, port):
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM); s.bind((ip, port)); s.settimeout(3); return s
one, two = at("{MIDDLE}", 9001), at("{SECOND}", 9001)
_, a = one.recvfrom(99); at("{SECOND}", 9002).sendto(b"stranger", a); at("{MIDDLE}", 9002).sendto(b"other port", a)
_, b = two.recvfrom(99); print(a[1], a == b, flush=True)
'''], stdout=subprocess.PIPE, text=True)
        time.sleep(0.5)
        got = ends('a', f'''
import socket, time
s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM); s.bind(("0.0.0.0", 4001)); s.settimeout(0.7); got = []
s.sendto(b"x", ("{MIDDLE}", 9001))
try:
    while True: got.append(s.recv(99).decode())
except TimeoutError: pass
s.sendto(b"x", ("{SECOND}", 9001)); print(",".join(sorted(got)))''')
        port, same = server.communicate(timeout=9)[0].split()
        want = {'open': ('14001', 'True', 'other port,stranger'), 'near': ('14001', 'True', 'other port'), 'port': ('14001', 'True', ''), 'strict': (port, 'False', '')}[kind]
        ok = (port, same, got) == want and (kind != 'strict' or port not in ('4001', '14001')); good &= ok
        print('ok  ' if ok else 'FAIL', f'router {kind}: port {port}, the same for all {same}, lets in [{got}]', flush=True)
    return good

if __name__ == '__main__':
    rounds = int(sys.argv[1]) if len(sys.argv) > 1 else 1; wanted = [re.compile(x) for x in sys.argv[2:]]
    first = int(os.environ.get('FIRST', '0')); nets = [Net(first + i) for i in range(int(os.environ.get('WORKERS', '6')))]
    try:
        if not probe(nets[0]): sys.exit('the routers are not what they should be')
        all_cases = [c for c in cases() if not wanted or any(x.search(name(c)) for x in wanted)]
        todo = queue.Queue(); lock = threading.Lock(); score = collections.defaultdict(list)
        log = open(os.environ['LOG'], 'a') if 'LOG' in os.environ else None
        for i in range(rounds):
            for c in all_cases: todo.put((i, c))
        def work(net):
            while True:
                try: i, c = todo.get_nowait()
                except queue.Empty: return
                try: ok, secs, why = trial(net, c)
                except Exception as e: ok, secs, why = False, 0, 'the trial broke: ' + repr(e)
                with lock:
                    score[name(c)].append((ok, secs, why))
                    if log: log.write(json.dumps(dict(c, round=i, ok=ok, secs=round(secs, 2), why=why[-600:])) + '\n'); log.flush()
        ts = [threading.Thread(target=work, args=(n,)) for n in nets]
        for t in ts: t.start()
        for t in ts: t.join()
        for c in all_cases:
            s = score[name(c)]; good = [x[1] for x in s if x[0]]; bad = [x for x in s if not x[0]]
            print(f"{len(good)}/{len(s)} {name(c)}{f' {sorted(good)[len(good) // 2]:.2f}s' if good else ''}{' | ' + bad[0][2][-160:] + f' ({bad[0][1]:.0f}s)' if bad else ''}", flush=True)
    finally:
        for n in nets: n.remove()
