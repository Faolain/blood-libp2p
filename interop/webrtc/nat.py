"""nat.py [turn] [PAIR...]: calls between two machines behind a masquerading router each. Runs as root in the VM.

    rtcnat-a -- rtcnat-ra --+-- rtcnat-net (relay, STUN) --+-- rtcnat-rb -- rtcnat-b

All are network namespaces without a way out, made here and removed at the end. The addresses in the middle
are public ones, so Blood runs with its usual dial policy: no private addresses.

With `turn` first, coturn runs in the middle, and the calls go through two strict routers. Its log says
whether everything it lent was given back, and the traffic of the middle whether it was used."""
import os, re, subprocess, sys, time
import calls
OURS = 'rtcnat-'
MIDDLE = '11.0.0.1'; HOME = {'a': '10.71.1.2', 'b': '10.71.2.2'}; STUN = MIDDLE + ':3478'
calls.env['HOME'] = '/home/peer'

def sh(line, check=True): return subprocess.run(line, shell=True, check=check, capture_output=True, text=True)
def inside(ns): return ['ip', 'netns', 'exec', OURS + ns, 'setpriv', '--reuid=peer', '--regid=peer', '--init-groups', '--']

def build(strict, delay='10ms'):
    net = OURS + 'net'
    for n in ('net', 'ra', 'rb', 'a', 'b'): sh(f'ip netns add {OURS}{n} && ip -n {OURS}{n} link set lo up')
    sh(f'ip -n {net} link add br0 type bridge && ip -n {net} addr add 11.0.0.1/24 dev br0 && ip -n {net} link set br0 up')
    # Packets for elsewhere vanish, as on the internet. Without a route coturn 4.6.1 gets an error for a peer's private
    # address, which Chrome asks for, and ends the whole session.
    sh(f'ip -n {net} link add out type dummy && ip -n {net} link set out up && ip -n {net} route add default dev out')
    for i, x in enumerate('ab', 1):
        r, h = OURS + 'r' + x, OURS + x
        sh(f'ip -n {r} link add wan type veth peer name to-{x} netns {net} && ip -n {r} link add lan type veth peer name eth0 netns {h}')
        sh(f'ip -n {net} link set to-{x} master br0 up && ip -n {r} addr add 11.0.0.{i + 1}/24 dev wan && ip -n {r} link set wan up')
        sh(f'ip -n {r} addr add 10.71.{i}.1/24 dev lan && ip -n {r} link set lan up && ip -n {h} addr add 10.71.{i}.2/24 dev eth0 && ip -n {h} link set eth0 up && ip -n {h} route add default via 10.71.{i}.1')
        sh(f'ip netns exec {r} sysctl -qw net.ipv4.ip_forward=1')
        # Like a router at home: nothing gets in that wasn't asked for, and it doesn't say so. A strict one
        # takes a new port for every destination.
        for rule in (f'-t nat -A POSTROUTING -o wan -j MASQUERADE{" --random" if strict else ""}', '-A INPUT -i wan -j DROP', '-A FORWARD -i wan -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT', '-A FORWARD -i wan -j DROP'):
            sh(f'ip netns exec {r} iptables {rule}')
        if delay: sh(f'tc -n {r} qdisc add dev wan root netem delay {delay}', check=False)

def remove():
    for n in ('net', 'ra', 'rb', 'a', 'b'): sh(f'ip netns del {OURS}{n}', check=False)

ACCOUNT = 'ann:secret'
def arrived():
    """What the machine in the middle has got for itself. Between the routers it only switches."""
    return int(sh(f'ip netns exec {OURS}net cat /sys/class/net/br0/statistics/rx_bytes').stdout)

class Coturn:
    """A TURN server for as long as a trial lasts. coturn 4.19.2 doesn't know `--no-dtls` and ends, as DTLS is off there unless asked for;
    4.6.1 starts none without a certificate."""
    def __init__(self, ways='--no-tls --no-tcp', port=3478):
        cmd = f'{os.environ.get("TURNSERVER", "turnserver")} -n -L 11.0.0.1 -p {port} {ways} --no-cli --lt-cred-mech -r example.org --log-file stdout --simple-log --pidfile /tmp/{OURS}turn{port}.pid -v -u {ACCOUNT}'
        self.before = arrived()
        self.p = subprocess.Popen([*inside('net'), *cmd.split()], stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
        for _ in range(50):  # 4.19.2 can take more than a second
            time.sleep(0.2)
            if f':{port}' in sh(f'ip netns exec {OURS}net ss -lnutH').stdout: break
        time.sleep(0.3)
    def end(self):
        """Bytes that came to the middle, addresses lent, those not given back, and the routers of those who did."""
        came = arrived() - self.before; time.sleep(0.3); self.log = calls.stop(self.p)
        def sessions(what): return {x for line in self.log.splitlines() if what in line for x in re.findall(r'session (\d+)', line)}
        lent, back = sessions('new, realm'), sessions('delete: realm')
        return came, len(lent), len(lent - back), set(re.findall(r'closed \(.*? remote ([\d.]+):', self.log))

def trial(pair, task, stun=STUN, secs=60, turn=''):
    a, b = pair.split(':'); r = l = None
    try:
        r, at = calls.relay(MIDDLE, a in calls.BROWSERS or b in calls.BROWSERS, prefix=inside('net'))
        l, to = calls.listen(b, HOME['b'], at, inside('b'), stun, near=False, turn=turn)
        d = calls.dial(a, HOME['a'], to, task, inside('a'), stun, near=False, secs=secs, turn=turn); ok, out = d.returncode == 0, d.stdout[-900:] + d.stderr[-400:]
    except RuntimeError as e: ok, out = False, str(e)
    if turn: time.sleep(1.5)  # for the listener to hear of the end and give back what it borrowed
    said = calls.stop(l) if l else ''
    if r: calls.stop(r)
    return ok, out, said

def with_turn(pairs, count):
    """Calls through two strict routers go over the server, and through two ordinary ones
    they don't."""
    for strict in (True, False):
        remove()
        try:
            build(strict)
            for pair in pairs:
                for task in calls.tasks(pair) if strict else calls.tasks(pair)[-1:]:
                    server = Coturn(); t = time.time()
                    try: ok, out, said = trial(pair, task, turn=ACCOUNT + '@' + STUN)
                    finally: sent, lent, kept, gave = server.end()
                    size = int(task[1]) * int(task[2]) if len(task) > 2 else 0
                    right = sent > 2 * size if strict else sent < 200_000
                    # Browsers and js in Node give nothing back when their process ends. We do.
                    fair = all(who not in ('blood', 'peerd') or router in gave for who, router in zip(pair.split(':'), ('11.0.0.2', '11.0.0.3')))
                    count(f'turn, {"strict" if strict else "ordinary"} {pair} {" ".join(task)} {time.time() - t:.1f}s, {sent} bytes by the middle, {lent} lent, {kept} kept', ok and right and fair, out + '|| listener: ' + said[-700:] + '|| coturn: ' + server.log[-1500:])
        finally: remove()

if __name__ == '__main__':
    good = total = 0
    def count(name, ok, detail=''):
        global good, total
        total += 1; good += ok; print('ok  ' if ok else 'FAIL', name, '' if ok else detail, flush=True)
    if sys.argv[1:2] == ['turn']:
        with_turn(sys.argv[2:] or calls.PAIRS, count); print(good, 'of', total); sys.exit(good != total)
    for strict in (False, True):
        remove(); server = None
        try:
            build(strict)
            server = subprocess.Popen([*inside('net'), 'python3', calls.H + '/stun.py', *STUN.split(':')])
            time.sleep(0.5)
            if not strict:
                way = sh('ip netns exec rtcnat-a ping -c1 -W1 11.0.0.1', check=False).returncode == 0
                shut = sh('ip netns exec rtcnat-a ping -c1 -W1 10.71.2.2', check=False).returncode != 0
                count('the middle can be reached, the other home cannot', way and shut)
                for pair in sys.argv[1:] or [p for p in calls.PAIRS]:
                    for task in calls.tasks(pair):
                        t = time.time(); ok, out, said = trial(pair, task)
                        count(f'{pair} {" ".join(task)} {time.time() - t:.1f}s', ok, out + '|| listener: ' + said[-700:])
                ok, out, said = trial('blood:blood', calls.TASKS[0], stun='')
                count('without STUN there is no way, and the call ends', not ok and 'Timeout' in out, out)
            else:
                ok, out, said = trial('blood:blood', calls.TASKS[0])
                count('nor through two strict routers', not ok and 'Timeout' in out, out)
        finally:
            if server: server.terminate(); server.wait()
            remove()
    print(good, 'of', total); sys.exit(good != total)
