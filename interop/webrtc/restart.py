"""restart.py [CASE,... | all] [PAIR...]: ICE restarts of a call that carries data both ways, with the signaling carried by this
script. A PAIR is CALLER:CALLED of blood, chrome, chromium and firefox. Runs as root in the VM, in the namespaces of nat.py,
named `ir-*` or as OURS says, so that several can run at once. EACH=a, b or both says who asks for the restart.

    healthy     nothing is wrong
    moved       the caller's machine gets another address
    forgot      the caller's router starts anew, with another address outside and none of its mappings
    turn        the TURN server that the call goes over is killed, and a second one is there
    noticed     like `forgot`, but nobody restarts before its own side has noticed, which counts as interruption
    glare       like `forgot`, and both ask at once
    unanswered  nothing is wrong, and the signaling leads nowhere. Another restart later works.
    late        nothing is wrong, and all that was sent with the old passwords comes again after it, also from elsewhere
    alone       no NAT; the caller's machine moves, and nobody restarts (only with blood as the caller).
                Firefox doesn't follow, so there blood restarts once it has noticed"""
import json, os, queue, re, subprocess, sys, threading, time
import calls, nat
from nat import sh, inside, MIDDLE, HOME, STUN, ACCOUNT
nat.OURS = os.environ.get('OURS', 'ir-')
CASES = ('healthy', 'moved', 'forgot', 'turn', 'noticed', 'glare', 'unanswered', 'late', 'alone')
PAIRS = ('blood:blood', 'blood:chrome', 'chrome:blood', 'blood:firefox', 'firefox:blood')
RATE, SECS, LAG = 500_000, int(os.environ.get('SECS', '20')), 0.03
SEEDS = {'a': '22', 'b': '11'}  # b has the greater peer ID
streams = 0

class Side:
    def __init__(self, x, who, flat, turn):
        self.x, self.who, self.said, self.deaf, self.other = x, who, [], False, None
        self.offered = None
        self.stream = 0  # the signaling stream that it is on
        self.news = threading.Condition()
        stun = '' if flat else STUN
        if who == 'blood':
            cmd = [os.environ.get('PEER', calls.R + '/bin/peer'), '--transport', 'bare', '--seed', SEEDS[x] * 32, '--listen', HOME[x], '--timeout', '200', '--bytes', str(RATE * SECS), '--rate', str(RATE), '--private', '1' if flat else '0', *(['--stun', stun] if stun else []), *(['--turn', turn] if turn else [])]
        else: cmd = ['env', 'GREATER=' + '01'[x == 'b'], *calls.servers(stun, turn), 'node', calls.H + '/browser/bare.js', who, str(RATE * SECS), str(RATE)]
        self.p = subprocess.Popen([*inside(x), *cmd], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, env=calls.env)
        self.lane = queue.Queue(); self.on_quiet = None
        self.reader = threading.Thread(target=self.listen, daemon=True); self.reader.start()
        threading.Thread(target=self.carry, daemon=True).start()
    def listen(self):
        for line in self.p.stdout:
            if not line.startswith('{'): continue
            e = json.loads(line); e['t'] = time.time()
            if e['event'] == 'signal':
                if not self.deaf: self.other.lane.put((e['t'] + LAG, 'signal ' + e['hex'], self.stream))
                continue
            if e['event'] == 'taken': self.stream = self.offered
            with self.news: self.said.append(e); self.news.notify_all()
            if e['event'] == 'quiet' and self.on_quiet: self.on_quiet(self)
            # Its program resets the stream.
            gone = self.stream if e['event'] == 'restart-failed' else self.offered if e['event'] == 'refused' and e['what'] == 'take' else None
            if gone is not None and not self.deaf: self.other.lane.put((e['t'] + LAG, 'end', gone))
        with self.news: self.said.append({'event': 'gone', 't': time.time()}); self.news.notify_all()
    def carry(self):
        while True:
            at, line, stream = self.lane.get(); time.sleep(max(0, at - time.time()))
            if line == 'take':
                self.offered = stream; since = time.time(); self.tell(line); self.wait(['taken', 'refused'], 3, since)
            elif stream == self.stream: self.tell(line)
    def tell(self, line):
        try: self.p.stdin.write(line + '\n'); self.p.stdin.flush()
        except (BrokenPipeError, ValueError): pass
    def wait(self, what, secs, since=0):
        end = time.time() + secs
        with self.news:
            while True:
                for e in self.said:
                    if e['event'] in what and e['t'] >= since: return e
                if time.time() >= end or self.said and self.said[-1]['event'] == 'gone': return None
                self.news.wait(max(0, min(1, end - time.time())))
    def ask(self):
        """Opens the signaling stream of a restart. The other side hears of it with the first message."""
        global streams
        streams += 1; self.stream = streams
        self.tell('restart'); self.other.lane.put((time.time() + LAG / 2, 'take', streams))
    def end(self):
        self.tell('quit')
        try: self.p.wait(15)
        except subprocess.TimeoutExpired: self.p.kill()
        self.reader.join(5); self.err = self.p.stderr.read() if self.p.poll() is not None else ''
        return next((e for e in self.said if e['event'] == 'report'), {})

def move(ip, flat):
    a = nat.OURS + 'a'; HOME['a'] = ip
    sh(f'ip -n {a} addr flush dev eth0 && ip -n {a} addr add {ip}/{16 if flat else 24} dev eth0' + ('' if flat else f' && ip -n {a} route add default via 10.71.1.1'))

def renew_router():
    """Another address outside, and nothing known of what was: Linux forgets what it has masqueraded there."""
    r = nat.OURS + 'ra'
    sh(f'ip -n {r} link set wan down && ip -n {r} addr flush dev wan && ip -n {r} addr add 11.0.0.12/24 dev wan && ip -n {r} link set wan up')

def bytes_to(port):
    """What clients have sent to the TURN server at this port"""
    return int(re.search(rf'^\s*\d+\s+(\d+).* udp dpt:{port}', sh(f'ip netns exec {nat.OURS}net iptables -nvxL INPUT').stdout, re.M).group(1))

def flat():
    """Both at one switch, without routers."""
    o = nat.OURS
    for n in ('net', 'a', 'b'): sh(f'ip netns add {o}{n} && ip -n {o}{n} link set lo up')
    sh(f'ip -n {o}net link add br0 type bridge && ip -n {o}net link set br0 up')
    for x in 'ab': sh(f'ip -n {o}{x} link add eth0 type veth peer name to-{x} netns {o}net && ip -n {o}net link set to-{x} master br0 up && ip -n {o}{x} link set eth0 up && ip -n {o}{x} addr add {HOME[x]}/16 dev eth0 && ip -n {o}{x} route add default dev eth0')  # Firefox names no address without one

# What stands between the two sees everything, and can say it again.
TAPE = r'''
import json, socket, struct, sys, time
s = socket.socket(socket.AF_PACKET, socket.SOCK_RAW, socket.htons(3)); s.bind((sys.argv[1], 0)); s.settimeout(0.2)
kept, asked, answered, mode = [], set(), 0, 'keep'
import threading
def orders():
    global mode
    for line in sys.stdin: mode = line.strip()
threading.Thread(target=orders, daemon=True).start()
def look(p):
    if len(p) < 62 or p[12:14] != b'\x08\0' or p[23] != 17: return None
    d = p[42:]
    return d if d[0] < 2 and d[4:8] == b'\x21\x12\xa4\x42' else None
def away(p):
    """The same from a port that nobody has used"""
    q = bytearray(p); q[34:36] = struct.pack('>H', 7777); q[40:42] = b'\0\0'; return bytes(q)
while mode != 'stop':
    try: p = s.recv(4096)
    except socket.timeout: p = b''
    if p and mode == 'keep' and look(p): kept.append(p)
    if mode == 'play':
        mode = 'count'; asked = {look(p)[8:20] for p in kept if look(p)[:2] == b'\0\1'}
        for p in kept:
            for q in (p, away(p)): s.send(q)
            time.sleep(0.002)
    elif p and mode == 'count' and look(p) and look(p)[:2] == b'\1\1' and look(p)[8:20] in asked and p not in kept: answered += 1
print(json.dumps({'kept': len(kept), 'checks': len(asked), 'answered': answered}))
'''

def trial(case, pair, asker):
    a, b = pair.split(':'); servers = []; sides = {}; tape = None
    HOME.update(a='10.71.1.2', b='10.71.2.2')
    nat.remove()
    try:
        turn = ''
        if case in ('alone', 'late'): flat()
        else:
            nat.build(strict=case == 'turn')
            if case == 'turn':
                servers = [nat.Coturn(), nat.Coturn(port=3479)]; servers[0].port, servers[1].port = 3478, 3479
                for s in servers: sh(f'ip netns exec {nat.OURS}net iptables -A INPUT -p udp --dport {s.port}')
                turn = f'{ACCOUNT}@{MIDDLE}:3478,{ACCOUNT}@{MIDDLE}:3479'
            else: servers = [subprocess.Popen([*inside('net'), 'python3', calls.H + '/stun.py', *STUN.split(':')])]
        if case == 'late': tape = subprocess.Popen(['ip', 'netns', 'exec', nat.OURS + 'net', 'python3', '-c', TAPE, 'to-b'], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
        sides = {x: Side(x, who, case in ('alone', 'late'), turn) for x, who in (('a', a), ('b', b))}
        for x, y in ('ab', 'ba'): sides[x].other = sides[y]
        for s in sides.values():
            if not s.wait(['ready'], 40): return False, 'not ready ' + str(s.said)
        sides['b'].tell('answer ' + SEEDS['a']); sides['a'].tell('call ' + SEEDS['b'])
        up = [s.wait(['connected'], 30) for s in sides.values()]
        if not all(up): return False, 'no call ' + str([s.said for s in sides.values()])
        time.sleep(4)
        # What comes from now on may have the new passwords.
        if tape: tape.stdin.write('hold\n'); tape.stdin.flush(); time.sleep(0.3)
        began = time.time(); ask = [sides[x] for x in ('ab' if case == 'glare' else asker)]; used = None
        if case in ('moved', 'alone'):
            move('10.71.1.9', case == 'alone')
            sides['a'].tell('here 10.71.1.9')
        if case in ('forgot', 'glare', 'noticed'): renew_router()
        if case == 'turn':
            used = max(servers, key=lambda s: bytes_to(s.port))
            used.p.kill(); used.p.wait()
        rescued = case == 'alone' and b == 'firefox'
        if case == 'noticed' or rescued:
            once = threading.Lock()
            def tell(side):
                if once.acquire(blocking=False): side.ask()
            for s in ask: s.on_quiet = tell
        elif case != 'alone':
            if case in ('moved', 'forgot', 'turn', 'glare'): time.sleep(0.3)
            if case == 'unanswered':
                for s in sides.values(): s.deaf = True
                ask[0].tell('restart'); time.sleep(5)
            else:
                for s in ask: s.ask()
        done = []
        if case not in ('alone', 'unanswered') or rescued:
            done = [s.wait(['restarted'], 45, began) for s in sides.values()]
        elif case == 'unanswered' and ask[0].who == 'blood': done = [ask[0].wait(['restart-failed'], 40, began)]
        notes = ''
        if case == 'unanswered' and ask[0].who == 'blood':
            for s in sides.values(): s.deaf = False
            again = time.time(); ask[0].ask(); done += [s.wait(['restarted'], 10, again) for s in sides.values()]
        if case == 'late':
            time.sleep(1); tape.stdin.write('play\n'); tape.stdin.flush(); time.sleep(4)
            tape.stdin.write('stop\n'); tape.stdin.flush(); notes = tape.communicate(timeout=10)[0].strip()
        whole = [s.wait(['all'], SECS + 30) for s in sides.values()]
        time.sleep(0.3)
        ends = {x: s.end() for x, s in sides.items()}
        took = [round(e['t'] - began, 2) if e else None for e in done]
        # The longest silence that each side has heard
        gaps = {x: e.get('longest_ms') for x, e in ends.items()}
        full = all(whole) and all(e.get('whole') == 'true' and e['got'] == str(RATE * SECS) for e in ends.values())
        ok = full and all(done)
        if case == 'late': r = json.loads(notes); ok = ok and r['checks'] > 0 and (r['answered'] == 0 or 'blood:blood' != pair)
        if case in ('healthy', 'late', 'unanswered'): ok = ok and max(gaps.values()) < 1000
        text = f'silence {gaps["a"]}/{gaps["b"]} ms, restarted after {took} s {notes}'
        return ok, text if ok else text + ' ' + '\n   '.join(str(s.said[-14:]) + getattr(s, 'err', '')[-300:] for s in sides.values())
    finally:
        for s in sides.values():
            if s.p.poll() is None: s.p.kill()
        if tape and tape.poll() is None: tape.kill()
        for s in servers:
            p = getattr(s, 'p', s)
            if p.poll() is None: p.kill(); p.wait()
        nat.remove()

if __name__ == '__main__':
    good = total = 0
    cases = CASES if sys.argv[1:2] in ([], ['all']) else sys.argv[1].split(',')
    for case in cases:
        for pair in sys.argv[2:] or PAIRS:
            if case == 'alone' and not pair.startswith('blood:'): continue
            for asker in {'a': 'a', 'b': 'b'}.get(os.environ.get('EACH'), 'a' if case in ('glare', 'alone') else 'ab'):
                for _ in range(calls.ROUNDS):
                    ok, text = trial(case, pair, asker); total += 1; good += ok
                    who = '' if case in ('glare', 'alone') else ', asked by the ' + ('caller' if asker == 'a' else 'called')
                    print('ok  ' if ok else 'FAIL', f'{case} {pair}{who}: {text}', flush=True)
    print(good, 'of', total); sys.exit(good != total)
