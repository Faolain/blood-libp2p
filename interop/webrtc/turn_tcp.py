"""turn_tcp.py [calls|certs|kill|speed]: calls over coturn on TCP and TLS, where the routers of nat.py let no UDP
through. Runs as root in the VM, with `peerd` as our node. The namespaces are named `tt-*`. TURNSERVER names another
coturn than the one of the system: over TLS we need one that speaks TLS 1.3, which 4.6.1 of Ubuntu 24.04 doesn't."""
import json, os, re, signal, subprocess, sys, tempfile, threading, time
import calls, nat
from nat import sh, inside, MIDDLE, HOME, ACCOUNT
nat.OURS = 'tt-'
NAME = 'turn.example'
WAYS = {'udp': f'{ACCOUNT}@{MIDDLE}:3478', 'tcp': f'{ACCOUNT}@{MIDDLE}:3478/tcp', 'tls': f'{ACCOUNT}@{MIDDLE}:5349/tls/{NAME}'}
PORTS = {'udp': ('udp', 3478), 'tcp': ('tcp', 3478), 'tls': ('tcp', 5349)}
PAIRS = ['peerd:peerd', 'peerd:chrome', 'chrome:peerd', 'peerd:firefox', 'firefox:peerd']
BROWSER_TASKS = (['ping', '5'], ['echo', '5', '100000'], ['echo', '2', '2000000'])

class Pki:
    """An authority of our own, with a profile for the browsers that trusts it."""
    def __init__(self, at):
        self.at = at; self.home = at + '/home'; sh(f'mkdir -p {self.home}/.pki/nssdb {at}/firefox && chmod 755 {at}')
        self.ca('ca'); self.ca('stranger')
        self.leaf('good', 'ca', f'DNS:{NAME}'); self.leaf('other', 'ca', 'DNS:other.example'); self.leaf('ip', 'ca', f'IP:{MIDDLE}')
        self.leaf('old', 'ca', f'DNS:{NAME}', '20200101000000Z', '20210101000000Z'); self.leaf('foreign', 'stranger', f'DNS:{NAME}')
        for db in (self.home + '/.pki/nssdb', at + '/firefox'):
            sh(f'certutil -d sql:{db} -N --empty-password && certutil -d sql:{db} -A -t C,, -n tt -i {at}/ca.pem')
        sh(f'chown -R peer:peer {at}')
    def ca(self, who):
        sh(f'cd {self.at} && openssl ecparam -name prime256v1 -genkey -noout -out {who}.key && openssl req -x509 -new -key {who}.key -subj "/CN=Test {who}" -days 30 -out {who}.pem')
    def leaf(self, who, by, names, since='', until=''):
        with open(f'{self.at}/{who}.cnf', 'w') as f:
            f.write(f'[ca]\ndefault_ca=d\n[d]\ndatabase={self.at}/{who}.db\nnew_certs_dir={self.at}\nrand_serial=yes\ndefault_md=sha256\npolicy=p\nx509_extensions=e\ndefault_days=20\n[p]\ncommonName=supplied\n[e]\nsubjectAltName={names}\nextendedKeyUsage=serverAuth\n')
        dates = f'-startdate {since} -enddate {until}' if since else ''
        sh(f'cd {self.at} && : > {who}.db && openssl ecparam -name prime256v1 -genkey -noout -out {who}.key && openssl req -new -key {who}.key -subj /CN={who} -out {who}.csr && openssl ca -batch -config {who}.cnf -cert {by}.pem -keyfile {by}.key -in {who}.csr -out {who}.pem -notext {dates}')

def build(udp, strict=True, delay='10ms'):
    nat.remove(); nat.build(strict, delay)
    for x in 'ab':
        os.makedirs(f'/etc/netns/tt-{x}', exist_ok=True)
        with open(f'/etc/netns/tt-{x}/hosts', 'w') as f: f.write(f'127.0.0.1 localhost\n{MIDDLE} {NAME}\n')
        if not udp: sh(f'ip netns exec tt-r{x} iptables -I FORWARD -p udp -j DROP')
    for proto, port in PORTS.values(): sh(f'ip netns exec tt-net iptables -A INPUT -p {proto} --dport {port}')

def clean():
    nat.remove()
    for x in 'ab': sh(f'rm -f /etc/netns/tt-{x}/hosts; rmdir /etc/netns/tt-{x}', check=False)

def bytes_in():
    """What came to the server each way."""
    out = sh('ip netns exec tt-net iptables -nvxL INPUT').stdout
    return {way: int(re.search(rf'^\s*\d+\s+(\d+).* {proto} dpt:{port}', out, re.M).group(1)) for way, (proto, port) in PORTS.items()}

def coturn(pki, cert='good'): return nat.Coturn(f'--tls-listening-port 5349 --cert {pki.at}/{cert}.pem --pkey {pki.at}/{cert}.key')

class Trial:
    """A relay, a listener and what the server gets, for one or more dials."""
    def __init__(self, pair, turn, pki, cert='good', task='ping'):
        self.a, self.b = pair.split(':'); self.turn = turn; self.l = self.r = None
        self.server = coturn(pki, cert); self.before = bytes_in()
        try:
            self.r, at = calls.relay(MIDDLE, 'peerd:peerd' != pair, prefix=inside('net'), secs=200)
            self.l, self.to = calls.listen(self.b, HOME['b'], at, inside('b'), near=False, turn=turn, task=task, secs=190)
        except RuntimeError: self.end(); raise
    def dial(self, task, secs=40):
        d = calls.dial(self.a, HOME['a'], self.to, task, inside('a'), near=False, secs=secs, turn=self.turn)
        return d.returncode == 0, d.stdout + d.stderr[-400:]
    def end(self):
        time.sleep(1.5)  # for the listener to hear of the end and give back what it borrowed
        self.used = {w: n - self.before[w] for w, n in bytes_in().items()}
        self.said = calls.stop(self.l) if self.l else ''
        if self.r: calls.stop(self.r)
        _, self.lent, self.kept, self.gave = self.server.end()

good = total = 0
def count(name, ok, detail=''):
    global good, total
    total += 1; good += bool(ok); print('ok  ' if ok else 'FAIL', name, '' if ok else detail, flush=True)

def once(pair, task, turn, pki, cert='good', secs=40):
    try: t = Trial(pair, turn, pki, cert, task[0])
    except RuntimeError as e: return False, str(e), None
    try: ok, out = t.dial(task, secs)
    finally: t.end()
    return ok, out + '|| listener: ' + t.said[-600:] + '|| coturn: ' + t.server.log[-1500:], t

def every(pairs, ways, name, check, pki):
    for pair in pairs:
        for task in BROWSER_TASKS:
            start = time.time(); ok, out, t = once(pair, task, ','.join(WAYS[w] for w in ways), pki)
            ours = [r for who, r in zip(pair.split(':'), ('11.0.0.2', '11.0.0.3')) if who == 'peerd']
            fair = t is not None and (not t.lent or all(r in t.gave for r in ours))
            sent = int(task[1]) * int(task[2]) if len(task) > 2 else 0
            count(f'{name}, {pair} {" ".join(task)}, {time.time() - start:.1f}s, came {t and t.used}, {t and t.lent} lent, {t and t.kept} kept', ok and fair and check(t.used, sent, pair), out)

def run_calls(pki, pairs):
    build(udp=False)
    shut = sh(f"ip netns exec tt-a python3 -c \"import socket; s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM); s.sendto(b'x' * 20, ('{MIDDLE}', 3478))\" && sleep 0.2")
    count('no UDP gets out', bytes_in()['udp'] == 0)
    every(pairs, ['tcp'], 'UDP blocked, TCP', lambda used, sent, _: used['tcp'] > 2 * sent and used['tls'] == 0, pki)
    every(pairs, ['tls'], 'UDP blocked, TLS', lambda used, sent, _: used['tls'] > 2 * sent and used['tcp'] == 0, pki)
    every(pairs, ['udp', 'tcp', 'tls'], 'UDP blocked, all three', lambda used, sent, _: used['tcp'] + used['tls'] > 2 * sent and used['udp'] == 0, pki)
    build(udp=True)
    # A browser asks every server at once, but what counts goes over UDP. We open no stream. One of the two sends to the
    # address of the other without the server's help.
    only = lambda used, sent, pair: used['udp'] > sent and used['tcp'] + used['tls'] < (1 if pair == 'peerd:peerd' else 30_000)
    every(pairs, ['udp', 'tcp', 'tls'], 'UDP free, strict routers', only, pki)
    build(udp=True, strict=False)
    every(['peerd:peerd'], ['udp', 'tcp', 'tls'], 'UDP free, ordinary routers', lambda used, sent, _: used['tcp'] + used['tls'] == 0 and used['udp'] < 10_000, pki)

def run_certs(pki):
    build(udp=False)
    ip = f'{ACCOUNT}@{MIDDLE}:5349/tls/{MIDDLE}'
    for cert, turn, right in (('good', WAYS['tls'], True), ('ip', ip, True), ('good', ip, False), ('other', WAYS['tls'], False), ('old', WAYS['tls'], False), ('foreign', WAYS['tls'], False)):
        ok, out, t = once('peerd:peerd', ['ping', '3'], turn, pki, cert, secs=20 if right else 8)
        # Without a session the server has seen no name and no password. `lent` of the good ones shows that it works.
        count(f'certificate {cert} for {turn.split("/")[-1]}: {"a call" if ok else "none"}, {t and t.lent} lent', t and ok == right and (t.lent > 0) == right, out)

def run_kill(pki):
    build(udp=False)
    for way in ('tcp', 'tls'):
        t = Trial('peerd:peerd', WAYS[way], pki)
        try:
            got = []
            def ring(): got.append((t.dial(['ping', '100000000'], secs=60), time.time()))
            x = threading.Thread(target=ring); x.start(); time.sleep(5)
            t.server.p.kill(); died = time.time(); t.server.p.wait(); x.join()
            (ok, out), at = got[0]; last = out.strip().splitlines()[-1]
            count(f'{way}: server killed, the dialer ends after {at - died:.2f}s with {last}', out.count('"ping"') > 20 and not ok and at - died < 40, out[-900:])
            t.server = coturn(pki); again, out = t.dial(['ping', '3'])
            count(f'{way}: the same listener takes a call once the server is back', again, out[-900:])
        finally: t.end()

def run_speed(pki):
    for delay in ('', '10ms'):
        build(udp=True, delay=delay); size = 20 if delay else 50
        for way in ('udp', 'tcp', 'tls'):
            for bench in ('upload', 'download'):
                rates = []
                for _ in range(3):
                    t = Trial('peerd:peerd', WAYS[way], pki, task='perf')
                    try: d = subprocess.run(calls.peer('peerd', HOME['a'], ['--mode', 'dial', '--seed', '22' * 32, '--timeout', '100', '--peer', t.to, '--do', 'perf', '--bench', bench, '--bytes', f'{size}000000'], inside('a'), near=False, turn=WAYS[way]), capture_output=True, text=True, env=calls.env)
                    finally: t.end()
                    for line in d.stdout.splitlines():
                        e = json.loads(line)
                        if e['event'] == 'perf': rates.append(e['bytes'] / e['seconds'] / 1e6)
                    used = max(t.used, key=t.used.get)
                    if d.returncode or used != way: print(d.stdout[-500:], used)
                count(f'{bench} of {size} MB over {way}, {delay or "no"} delay: ' + ' '.join(f'{r:.1f}' for r in rates) + ' MB/s', len(rates) == 3)

if __name__ == '__main__':
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(1))
    what = sys.argv[1] if len(sys.argv) > 1 else 'calls'
    with tempfile.TemporaryDirectory(prefix='tt-pki-') as at:
        pki = Pki(at); calls.TLS_CA = at + '/ca.pem'; calls.env.update(HOME=pki.home, FIREFOX_PROFILE=at + '/firefox')
        try: {'calls': lambda: run_calls(pki, sys.argv[2:] or PAIRS), 'certs': lambda: run_certs(pki), 'kill': lambda: run_kill(pki), 'speed': lambda: run_speed(pki)}[what]()
        finally: clean()
    print(good, 'of', total); sys.exit(good != total)
