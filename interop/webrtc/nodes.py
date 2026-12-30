"""nodes.py [CASE,... | all] [WAY...]: whole nodes (`peerd`, PEERD names it) keep a call while its path breaks in the middle of a
perf transfer. Both sit behind an ordinary router each, as in routers.py, which also says how WORKERS and FIRST work. WAY is how
they reach the relay: tcp or quic. ROUNDS=N repeats each trial. SHOW=1 prints what the nodes say.

    moved      the caller's machine gets another address
    callee     the machine of the one called gets another address
    forgot     the caller's router starts anew, with another address outside and none of its mappings
    turn       both routers are strict, and the TURN server that the call goes over is killed. A second one is there
    healthy    nothing happens, for comparison
    without    like `moved`, but restarts are off: the transfer must fail
    one-sided  like `moved`, but only the caller restarts: the other never said that it does, and the transfer must fail
    js         the caller restarts, js-libp2p doesn't, and nothing happens: a ping works as ever"""
import json, os, queue, re, subprocess, sys, threading, time
import calls, nat, routers
from routers import MIDDLE, SECOND, STUN, RELAY, OWN, Net, Peer, sh
CASES = ('healthy', 'moved', 'callee', 'forgot', 'turn', 'without', 'one-sided', 'js')
RATE, BYTES = 8, 12_000_000  # megabits a second, so about 13 seconds
MUST_FAIL = ('without', 'one-sided')

class Timed(Peer):
    """Remembers when each line came, and shows them shortened."""
    def __init__(self, *args): self.at = []; super().__init__(*args)
    def read(self):
        for line in self.p.stdout:
            with self.new: self.at.append(time.time()); self.lines.append(line.strip()); self.new.notify_all()
        with self.new: self.lines.append(''); self.new.notify_all()
    def told(self, since):
        for t, line in zip(self.at, self.lines):
            e = json.loads(line) if line.startswith('{') else {'event': line}
            if e['event'] != 'identify': print(f'   {t - since:8.3f}', e['event'], *(str(e[k])[-150:] for k in ('direction', 'addr', 'stage', 'message', 'peer') if k in e))
        print()

def move(net, x, n):
    ns = net.name + x
    sh(f'ip -n {ns} addr flush dev eth0 && ip -n {ns} addr add 10.71.{n}.9/24 dev eth0 && ip -n {ns} route add default via 10.71.{n}.1')

def ordinary(net, x):
    """A router that has a port for each socket, and takes another if that is in use. The one of routers.py has a single port."""
    r = f'ip netns exec {net.name}r{x} iptables -t nat'
    sh(f'{r} -F POSTROUTING && {r} -A POSTROUTING -o wan -j MASQUERADE')

def renew(net):
    """Linux forgets what it has masqueraded at an address when that goes."""
    r = net.name + 'ra'
    sh(f'ip -n {r} link set wan down && ip -n {r} addr flush dev wan && ip -n {r} addr add 11.0.0.12/24 dev wan && ip -n {r} link set wan up')

def trial(net, case, way):
    """Whether it went as it should, and a line about it."""
    kind = 'strict' if case == 'turn' else 'port'
    net.build((kind, kind)); peers, servers, t = [], [], time.time()
    if kind == 'port': ordinary(net, 'a'); ordinary(net, 'b')
    for x in 'ab': sh(f'tc -n {net.name}r{x} qdisc change dev wan root netem delay 10ms rate {RATE}mbit limit 200')
    def run(ns, *args): peers.append(Timed(net.inside(ns), *args, '--timeout', '100')); return peers[-1]
    try:
        turn = []
        if case == 'turn':
            for port in (3479, 3480):
                sh(f'ip netns exec {net.name}net iptables -A INPUT -p udp --dport {port}')
                cmd = f'{os.environ.get("TURNSERVER", "turnserver")} -n -L {MIDDLE} -p {port} --no-tls --no-tcp --no-cli --lt-cred-mech -r example.org --log-file stdout --simple-log --pidfile /tmp/{net.name}{port}.pid -u {nat.ACCOUNT}'
                servers.append(subprocess.Popen([*net.inside('net'), *cmd.split()], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL))
            time.sleep(2); turn = ['--turn', ','.join(f'{nat.ACCOUNT}@{MIDDLE}:{p}' for p in (3479, 3480))]
        r = run('net', '--mode', 'listen', '--do', 'relay', '--seed', 'aa' * 32, '--listen', RELAY[way])
        at = r.wait(lambda e: e['event'] == 'listening' and e['addr'], 5)
        if not at: return False, 'no relay'
        restarts = lambda on: ['--webrtc-restart', '1'] if on else []
        if case == 'js':
            p, to = calls.listen('js', '10.71.2.2', at, net.inside('b'), STUN, near=False)
            servers.append(p)
        else:
            l = run('b', '--mode', 'listen', '--seed', '11' * 32, '--relay', at, '--transport', 'webrtc', '--do', 'perf', '--bench', 'upload', '--stun', STUN, *turn, '--listen', OWN['quic'], *restarts(case not in MUST_FAIL))
            if not l.wait(lambda e: e['event'] == 'reservation', 8): return False, 'no place for the callee'
            to = l.wait(lambda e: e['event'] == 'listening' and 'webrtc' in e['addr'] and e['addr'], 5)
        what = ['--do', 'ping', '--count', '8'] if case == 'js' else ['--do', 'perf', '--bench', 'upload', '--bytes', str(BYTES)]
        d = run('a', '--mode', 'dial', '--seed', '22' * 32, '--peer', to, '--transport', 'webrtc', '--stun', STUN, *turn, *what, '--listen', OWN['quic'], *restarts(case != 'without'))
        if not d.wait(lambda e: e['event'] == 'connected' and 'webrtc' in json.dumps(e), 20): return False, 'no call: ' + ' '.join(d.lines[-3:])
        # What the callee gets, looked at often, tells how long it got nothing.
        count = lambda: int(sh(f'ip netns exec {net.name}rb cat /sys/class/net/lan/statistics/tx_bytes').stdout)
        time.sleep(4); t = time.time(); quiet = longest = 0; last, since = count(), t
        if case in ('moved', 'without', 'one-sided'): move(net, 'a', 1)
        if case == 'callee': move(net, 'b', 2)
        if case == 'forgot': renew(net)
        if case == 'turn':
            sent = [int(re.search(rf'^\s*\d+\s+(\d+).* udp dpt:{p}', sh(f'ip netns exec {net.name}net iptables -nvxL INPUT').stdout, re.M).group(1)) for p in (3479, 3480)]
            s = servers[sent.index(max(sent))]; s.kill(); s.wait()
        over = lambda: next((json.loads(x) for x in d.lines if x.startswith('{') and json.loads(x)['event'] in ('done', 'error')), None)
        while not over() and time.time() < t + 80 and d.p.poll() is None:
            time.sleep(0.02); now = count()
            # Checks alone are small.
            if now - last > 20_000: longest = max(longest, time.time() - since); last, since = now, time.time()
        end = over(); ok = bool(end) and end['event'] == 'done'
        again = sum('"call_restarted"' in x for p in (d, *([] if case == 'js' else [l])) for x in p.lines); others = sum('"connected"' in x and 'webrtc' in x for x in d.lines)
        good = ok != (case in MUST_FAIL) and (again > 0) == (case in ('moved', 'callee', 'forgot', 'turn')) and others == 1
        return good, f'{"done" if ok else "ended: " + str(end and end.get("message"))} after {time.time() - t:.1f}s, silence {longest * 1000:.0f} ms, {again} restarted'
    finally:
        for s in servers:
            if s.poll() is None: s.kill(); s.wait()
        for p in peers[::-1]: p.stop()
        if os.environ.get('SHOW'): print(case, way); [p.told(t) for p in peers]

if __name__ == '__main__':
    cases = CASES if sys.argv[1:2] in ([], ['all']) else sys.argv[1].split(',')
    todo = queue.Queue(); lock = threading.Lock(); score = []
    for _ in range(calls.ROUNDS):
        for case in cases:
            for way in sys.argv[2:] or ('tcp', 'quic'):
                if case != 'js' or way == 'tcp': todo.put((case, way))  # js has no QUIC here
    first = int(os.environ.get('FIRST', '40')); nets = [Net(first + i) for i in range(int(os.environ.get('WORKERS', '3')))]
    def work(net):
        while True:
            try: case, way = todo.get_nowait()
            except queue.Empty: return
            try: ok, text = trial(net, case, way)
            except Exception as e: ok, text = False, 'the trial broke: ' + repr(e)
            with lock: score.append(ok); print('ok  ' if ok else 'FAIL', case, 'relay over ' + way + ':', text, flush=True)
    try:
        ts = [threading.Thread(target=work, args=(n,)) for n in nets]
        for t in ts: t.start()
        for t in ts: t.join()
        print(sum(score), 'of', len(score)); sys.exit(not all(score))
    finally:
        for n in nets: n.remove()
