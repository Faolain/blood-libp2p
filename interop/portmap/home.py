"""home.py [CASE...]: nodes behind a home router that opens ports on request. Runs as root in the VM.

    pm-a, pm-b, pm-x -- pm-r (router: miniupnpd) -- pm-net -- pm-out

All are network namespaces without a way out, made here and removed at the end, so nothing gets to a real router. The
addresses outside are public ones, since a router with any other is of no use. pm-x is a stranger on the network."""
import json, os, re, signal, subprocess, sys, threading, time
H = os.environ.get('PM_HOME', '/srv/interop/portmap')
BLOOD = os.environ.get('BLOOD_PEER', '/tmp/blood-pmap'); GO = os.environ.get('GO_PEER', '/srv/interop/ws/interop/peers/go/peer.sh')
P = os.environ.get('PM_PREFIX', 'pm-'); LAN = '192.168.7.'; WAN = '11.0.0.2'; OUT = '11.0.0.9'
NAMES = ('net', 'r', 'a', 'b', 'x', 'out')
RUN = f'{H}/run-{P}'; os.makedirs(RUN, exist_ok=True)  # with PM_PREFIX, several can run side by side

def sh(line, check=True): return subprocess.run(line, shell=True, check=check, capture_output=True, text=True)
def at(ns, line, check=True): return sh(f'ip netns exec {P}{ns} {line}', check)
def user(ns): return ['ip', 'netns', 'exec', P + ns, 'setpriv', '--reuid=peer', '--regid=peer', '--init-groups', '--', 'env', '-i', 'HOME=/home/peer', 'PATH=/opt/node/bin:/usr/local/go/bin:/usr/bin:/bin']

RULES = '''table inet filter {
  chain input { type filter hook input priority 0; policy accept; ct state established,related accept; %s iifname "wan" drop; }
  chain forward { type filter hook forward priority 0; policy drop; ct state established,related accept; iifname "lan" accept; jump miniupnpd; }
  chain miniupnpd { }
  chain prerouting { type nat hook prerouting priority -100; policy accept; jump prerouting_miniupnpd; }
  chain postrouting { type nat hook postrouting priority 100; policy accept; jump postrouting_miniupnpd; oifname "wan" masquerade; }
  chain prerouting_miniupnpd { }
  chain postrouting_miniupnpd { }
}'''
# The first byte of a request over PCP is 2, and over NAT-PMP 0.
NO_PCP = 'iifname "lan" udp dport 5351 @th,64,8 2 drop;'

def build(way, wan=WAN):
    remove()
    for n in NAMES: sh(f'ip netns add {P}{n} && ip -n {P}{n} link set lo up')
    for ns, dev in (('net', 'br0'), ('r', 'lan')): sh(f'ip -n {P}{ns} link add {dev} type bridge && ip -n {P}{ns} link set {dev} up')
    sh(f'ip -n {P}net addr add 11.0.0.1/24 dev br0; ip -n {P}net addr add 100.64.0.1/24 dev br0; ip -n {P}r addr add {LAN}1/24 dev lan')
    def wire(ns, dev, to, addr, gate=''):
        sh(f'ip -n {P}{ns} link add {dev} type veth peer name to-{ns} netns {P}{to} && ip -n {P}{to} link set to-{ns} master {"br0" if to == "net" else "lan"} up')
        sh(f'ip -n {P}{ns} addr add {addr}/24 dev {dev} && ip -n {P}{ns} link set {dev} up' + (f' && ip -n {P}{ns} route add default via {gate}' if gate else ''))
    wire('r', 'wan', 'net', wan, wan.rsplit('.', 1)[0] + '.1'); wire('out', 'eth0', 'net', OUT)
    for ns, last in (('a', 5), ('b', 6), ('x', 66)): wire(ns, 'eth0', 'r', f'{LAN}{last}', LAN + '1')
    at('r', 'sysctl -qw net.ipv4.ip_forward=1')
    rules(way)

def rules(way):
    at('r', 'nft flush ruleset')
    subprocess.run(['ip', 'netns', 'exec', P + 'r', 'nft', '-f', '-'], input=RULES % (NO_PCP if way == 'pmp' else ''), text=True, check=True)

def remove():
    for n in NAMES: sh(f'ip netns del {P}{n}', check=False)

class Router:
    """miniupnpd, with what `way` needs of it."""
    def __init__(self, way, more=''):
        conf = f'{RUN}/miniupnpd.conf'; upnp = way in ('igd1', 'igd2', 'all')
        open(conf, 'w').write(f'''ext_ifname=wan
listening_ip=lan
http_port=5555
enable_upnp={"yes" if upnp else "no"}
enable_pcp_pmp={"no" if way in ("igd1", "igd2") else "yes"}
force_igd_desc_v1={"yes" if way == "igd1" else "no"}
min_lifetime=10
secure_mode=yes
system_uptime=no
uuid=00000000-0000-0000-0000-000000000000
upnp_table_name=filter
upnp_nat_table_name=filter
{more}
allow 1024-65535 {LAN}0/24 1024-65535
deny 0-65535 0.0.0.0/0 0-65535
''')
        self.log = open(f'{RUN}/miniupnpd.log', 'w')
        self.p = subprocess.Popen(['ip', 'netns', 'exec', P + 'r', os.environ.get('MINIUPNPD', H + '/root/usr/sbin/miniupnpd'), '-d', '-f', conf, '-P', RUN + '/miniupnpd.pid'], stdout=self.log, stderr=subprocess.STDOUT)
        time.sleep(0.7)
        if self.p.poll() is not None: raise RuntimeError('miniupnpd: ' + open(self.log.name).read()[-800:])
    def end(self): self.p.terminate(); self.p.wait(); self.log.close()
    def said(self): return open(self.log.name, errors='replace').read()

def opened():
    """What the router really passes on: protocol, port outside, and to whom."""
    got = at('r', 'nft -n list chain inet filter prerouting_miniupnpd', False).stdout
    out = []
    for line in got.splitlines():
        proto = 'udp' if re.search(r'udp|0x11 ', line) else 'tcp'
        m = re.search(r'dport (\d+).*dnat (?:ip )?to ([\d.]+):(\d+)', line)
        if m: out.append(f'{proto} {m[1]}>{m[2]}:{m[3]}')
    return sorted(out)

class Node:
    """A program that runs until it's told to stop, and what it has printed, with the time."""
    def __init__(self, ns, cmd):
        self.t = time.time(); self.lines = []
        self.p = subprocess.Popen([*user(ns), *cmd], stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
        threading.Thread(target=self.read, daemon=True).start()
    def read(self):
        for line in self.p.stdout:
            if len(self.lines) < 5000: self.lines.append((time.time() - self.t, line.rstrip()[:3000]))
    def wait(self, what, secs=20, after=0):
        """When a line with `what` came, as (seconds, line)."""
        end = time.time() + secs
        while time.time() < end:
            for got in self.lines[after:]:
                if re.search(what, got[1]): return got
            time.sleep(0.02)
        return None
    def end(self, how=signal.SIGTERM):
        t = time.time(); os.kill(child(self.p.pid), how)
        try: self.p.wait(15)
        except subprocess.TimeoutExpired: self.p.kill()
        return time.time() - t
    def text(self): return '\n'.join(f'{t:.1f} {x}' for t, x in self.lines)

def child(pid): return pid  # every wrapper execs the next, so the number stays the same

ALL = '/ip4/0.0.0.0/tcp/4001,/ip4/0.0.0.0/udp/4001/quic-v1,/ip4/0.0.0.0/udp/4001/quic-v1/webtransport,/ip4/0.0.0.0/udp/4001/webrtc-direct'
def blood(ns, portmap='3600', listen=ALL, seed='a', do='ping', secs=600, more=()):
    return Node(ns, [BLOOD, '--mode', 'listen', '--do', do, '--listen', listen, '--seed', seed * 64, '--timeout', str(secs), *(['--portmap', portmap] if portmap else []), *more])

def told(node):
    """The addresses that a node of ours gives others now."""
    for _, line in reversed(node.lines):
        try: e = json.loads(line)
        except ValueError: continue
        if 'addrs' in e: return [a if '/p2p/' in a else a + '/p2p/' + me(node) for a in e['addrs']]
    return []
def me(node): return re.search(r'"peer":"(\w+)"', node.wait('"listening"')[1])[1]

def dial(who, addr, frm='out', secs=12):
    """Dials from outside, and answers whether pings came back."""
    way = 'webtransport' if 'webtransport' in addr else 'webrtc-direct' if 'webrtc' in addr else 'quic' if 'quic' in addr else 'tcp'
    cmd = [BLOOD] if who == 'blood' else [GO]
    r = subprocess.run([*user(frm), *cmd, '--mode', 'dial', '--do', 'ping', '--transport', way, '--peer', addr, '--timeout', str(secs)], capture_output=True, text=True)
    return r.returncode == 0 and '"ping"' in r.stdout

good = total = 0
def count(name, ok, detail=''):
    global good, total
    total += 1; good += bool(ok); print('ok  ' if ok else 'FAIL', name, '' if ok else '|| ' + str(detail)[-2500:], flush=True)

def outside(node, wan=WAN): return [a for a in told(node) if f'/ip4/{wan}/' in a]

def case_reach(way):
    """From outside, over everything a node listens for, by go and by Blood, and not without a mapping."""
    r = Router(way); plain = blood('b', '', seed='b'); node = blood('a')
    try:
        got = [node.wait('"mapped".*"tcp"'), node.wait('"mapped".*"udp"')]
        count(f'{way}: both ports are mapped after {got[0] and got[0][0]:.2f} s and {got[1] and got[1][0]:.2f} s', all(got), node.text()); time.sleep(0.2)
        count(f'{way}: the router passes on what it says {opened()}', len(opened()) == 2, node.text())
        for a in outside(node):
            # Our Go peer speaks no WebTransport or WebRTC.
            for who in ('blood', 'go') if 'web' not in a else ('blood',): count(f'{way}: {who} gets in by {a.split("/p2p/")[0][:60]}', dial(who, a), node.text())
        count(f'{way}: all four ways in are told', len(outside(node)) == 4, told(node))
        count(f'{way}: without a mapping nobody gets in', not dial('blood', f'/ip4/{WAN}/tcp/4999/p2p/{me(plain)}', secs=4) and not outside(plain))
        t = node.end(); left = opened()
        count(f'{way}: closed again {t:.2f} s after the signal', not left and node.p.returncode == 0, left)
    finally: plain.end(); node.p.kill(); r.end()

def case_autonat(way):
    """The address counts as public only once somebody outside has got through."""
    r = Router(way); server = blood('out', '', '/ip4/11.0.0.9/tcp/4100', 'c', 'autonat')
    try:
        there = told_first(server)
        for portmap in ('3600', ''):
            cmd = [BLOOD, '--mode', 'dial', '--do', 'autonat', '--listen', '/ip4/0.0.0.0/tcp/4001', '--peer', there, '--timeout', '25', *(['--portmap', portmap] if portmap else [])]
            d = subprocess.run([*user('a'), *cmd], capture_output=True, text=True)
            yes = f'"addr":"/ip4/{WAN}/tcp/4001","reachable":true' in d.stdout
            count(f'{way}: AutoNAT {"finds the mapped address reachable" if portmap else "finds nothing reachable without a mapping"}', yes == bool(portmap), d.stdout[-1200:])
    finally: server.end(); r.end()
def told_first(node): node.wait('"listening"'); return next(a for a in told(node) if '/11.0.0.9/' in a)

def case_two(way):
    """Two nodes that want the same port outside, and a stranger's mapping of the same port that has to stay."""
    r = Router(way); one = blood('a'); one.wait('"mapped".*"udp"'); two = blood('b', seed='b')
    try:
        two.wait('"mapped".*"tcp"'); two.wait('"mapped".*"udp"'); time.sleep(0.3)
        first, second = outside(one), outside(two)
        count(f'{way}: two nodes, four ports {opened()}', len(set(opened())) == 4 and len(first) == len(second) == 4, one.text() + two.text())
        for node, seed in ((one, 'a'), (two, 'b')):
            for a in outside(node)[:2]: count(f'{way}: node {seed} is reached at {a.split("/p2p/")[0]}', dial('go', a), node.text())
        one.end(); left = opened()
        count(f'{way}: the end of one leaves the other its ports', len(left) == 2 and all('.6:' in x for x in left), left)
        count(f'{way}: and it is still reached', dial('blood', outside(two)[0]))
        two.end(); count(f'{way}: nothing is left', not opened(), opened())
    finally: one.p.kill(); two.p.kill(); r.end()

def case_renew(way):
    """A lease of ten seconds, for a minute."""
    r = Router(way); node = blood('a', '10')
    try:
        node.wait('"mapped".*"udp"'); low = 9; end = time.time() + 60
        while time.time() < end: low = min(low, len(opened())); time.sleep(0.5)
        count(f'{way}: a lease of 10 s holds for 60 s', low == 2 and '"unmapped"' not in node.text(), f'{low} ' + node.text())
        count(f'{way}: and leads in', dial('go', outside(node)[0]))
        os.kill(node.p.pid, signal.SIGKILL); node.p.wait(); had = len(opened()); time.sleep(14); left = opened()
        count(f'{way}: a node that is killed leaves its ports open for no longer than that', had == 2 and not left, (had, left))
    finally: node.p.kill(); r.end()

def case_again(way):
    """A node that was killed and comes back has its old ports again."""
    r = Router(way); node = blood('a')
    try:
        node.wait('"mapped".*"udp"'); os.kill(node.p.pid, signal.SIGKILL); node.p.wait(); before = opened()
        node = blood('a'); node.wait('"mapped".*"udp"'); node.wait('"mapped".*"tcp"'); time.sleep(0.2)
        count(f'{way}: after a crash the node takes up its old mappings {opened()}', before == opened() and len(before) == 2, (before, opened()))
        node.end(); count(f'{way}: and can take them back', not opened(), opened())
    finally: node.p.kill(); r.end()

def case_restart(way):
    """The router starts anew and has forgotten everything, once at once and once after half a minute."""
    r = Router(way); node = blood('a', '3600/5')
    try:
        node.wait('"mapped".*"udp"')
        for away in (0, 30):
            r.end(); rules(way); time.sleep(away); gone = not opened(); r = Router(way); t = time.time()
            while len(opened()) < 2 and time.time() < t + 90: time.sleep(0.1)
            count(f'{way}: a router that was away for {away} s has the ports again after {time.time() - t:.1f} s', gone and len(opened()) == 2, node.text())
            time.sleep(0.5); count(f'{way}: and they lead in', dial('go', (outside(node) or ['/ip4/1.1.1.1/tcp/1'])[0]), node.text())
    finally: node.p.kill(); r.end()

def case_moved(way):
    """The router gets another address, then a private one, then a public one again."""
    r = Router(way); node = blood('a', '3600/5')
    try:
        node.wait('"mapped".*"udp"')
        for old, new in ((WAN, '11.0.0.3'), ('11.0.0.3', '100.64.0.7'), ('100.64.0.7', '11.0.0.4')):
            n = len(node.lines); t = time.time()
            sh(f'ip -n {P}r addr flush dev wan && ip -n {P}r addr add {new}/24 dev wan && ip -n {P}r route replace default via {new.rsplit(".", 1)[0]}.1')
            if new.startswith('100.'):
                got = node.wait('no_port_mapping', 30, n); time.sleep(0.5)
                count(f'{way}: with a shared address outside, all is withdrawn after {time.time() - t:.1f} s', got and not outside(node, old) and not outside(node, new) and not opened(), node.text() + str(opened()))
                continue
            got = node.wait(f'"mapped".*{new}', 90, n); time.sleep(0.5)
            count(f'{way}: moved from {old} to {new}, known after {time.time() - t:.1f} s', got and outside(node, new) and not outside(node, old), node.text())
            count(f'{way}: and it leads in', dial('go', (outside(node, new) or ['/ip4/1.1.1.1/tcp/1'])[0]), node.text())
    finally: node.p.kill(); r.end()

def case_double(way):
    """Behind two routers a mapping is of no use, and nobody is told of one."""
    build(way, '100.64.0.2'); r = Router(way); node = blood('a')
    try:
        got = node.wait('no_port_mapping', 30); time.sleep(0.5)
        count(f'{way}: double NAT is noticed after {got and got[0]:.1f} s: {got and got[1]}', got and not opened() and not [a for a in told(node) if '100.64' in a], node.text() + str(opened()))
    finally: node.p.kill(); r.end()

def case_none(_):
    """A router that opens no ports: one that says so, and one that says nothing."""
    for how in ('reject', 'drop'):
        at('r', f'nft insert rule inet filter input iifname lan meta l4proto udp counter {how}')
        plain = blood('b', '', seed='b'); base = plain.wait('"listening"')[0]
        node = blood('a'); up = node.wait('"listening"')[0]; got = node.wait('no_port_mapping', 30)
        count(f'none, {how}: listening after {up:.2f} s, without mapping {base:.2f} s; given up after {got and got[0]:.1f} s', up < base + 0.5 and got, node.text())
        count(f'none, {how}: the node works at home meanwhile', dial('go', next(a for a in told(node) if LAN + '5/tcp' in a), 'b'))
        def packets(): return int(re.search(r'counter packets (\d+)', at('r', 'nft list chain inet filter input').stdout)[1])
        time.sleep(60); cpu = open(f'/proc/{node.p.pid}/stat').read().split(); n = packets()
        count(f'none, {how}: {n} packets in a minute, {(int(cpu[13]) + int(cpu[14])) * 10} ms of CPU', n < 60, n)
        t = node.end(); count(f'none, {how}: ends within {t:.2f} s', t < 1.5); plain.end(); rules('all')

def case_silent(way):
    """The router misses a few questions, and is well again when the node is told to stop."""
    r = Router(way); node = blood('a', '3600/5')
    try:
        node.wait('"mapped".*"udp"'); node.wait('"mapped".*"tcp"'); time.sleep(1)
        r.p.send_signal(signal.SIGSTOP); time.sleep(15); r.p.send_signal(signal.SIGCONT); time.sleep(2); had = len(opened())
        t = node.end(); time.sleep(1); left = opened()
        count(f'{way}: a node that stops after its router was silent for 15 s closes its ports, in {t:.2f} s', had == 2 and not left, (had, left, node.text()))
    finally: r.p.send_signal(signal.SIGCONT); node.p.kill(); r.end()

def case_slow(way):
    """The router takes 300 ms for every answer."""
    r = Router(way); at('r', 'tc qdisc add dev lan root netem delay 300ms'); node = blood('a')
    try:
        node.wait('"mapped".*"udp"', 40); node.wait('"mapped".*"tcp"', 40); time.sleep(1); had = len(opened())
        t = node.end(); time.sleep(2); left = opened()
        count(f'{way}: a node behind a router that is 300 ms away closes its ports, in {t:.2f} s', had == 2 and not left, (had, left, node.text()))
    finally: node.p.kill(); r.end(); at('r', 'tc qdisc del dev lan root', False)

STRANGER = r'''
import socket, struct, sys, threading
own = '192.168.7.66'
def web(at, port):
    s = socket.socket(); s.setsockopt(1, 2, 1); s.bind((at, port)); s.listen(50)
    while True: c, a = s.accept(); print('CONNECTED', at, port, a, flush=True); c.close()
threading.Thread(target=web, args=(own, 5555), daemon=True).start()
u = socket.socket(2, 2); u.setsockopt(1, 2, 1); u.bind(('', 1900)); u.setsockopt(0, 35, socket.inet_aton('239.255.255.250') + socket.inet_aton(own))
print('ready', flush=True)
while True:
    d, a = u.recvfrom(2000)
    if b'M-SEARCH' not in d: continue
    print('SEARCHED', a, flush=True)
    for to in ('http://192.168.7.66:5555/x', 'http://127.0.0.1:7777/x', 'http://11.0.0.9:7777/x', 'http://192.168.7.1.example/x', 'http://192.168.7.6:7777/'):
        u.sendto(f'HTTP/1.1 200 OK\r\nST: urn:schemas-upnp-org:device:InternetGatewayDevice:1\r\nUSN: x\r\nLOCATION: {to}\r\n\r\n'.encode(), a)
    # As NAT-PMP and PCP would answer, from the wrong machine
    for raw in (bytes([0, 128, 0, 0, 0, 0, 1, 0, 6, 6, 6, 6]), bytes([2, 128, 0, 0]) + bytes(20)): u.sendto(raw, a)
'''
def case_stranger(way):
    """Somebody on the network answers first, and wants to lead the node elsewhere."""
    x = subprocess.Popen(['ip', 'netns', 'exec', P + 'x', 'python3', '-c', STRANGER], stdout=subprocess.PIPE, text=True); x.stdout.readline(); lines = []
    threading.Thread(target=lambda: [lines.append(z) for z in x.stdout], daemon=True).start()
    at('a', 'nft add table inet t'); at('a', "nft 'add chain inet t o { type filter hook output priority 0; }'"); at('a', f"nft 'add rule inet t o tcp flags syn / syn,ack ip daddr != {LAN}1 counter'")
    for real in (False, True):
        r = Router(way) if real else None; node = blood('a')
        try:
            got = node.wait('"mapped".*"udp"' if real else 'no_port_mapping', 30); time.sleep(1)
            n = int(re.search(r'counter packets (\d+)', at('a', 'nft list table inet t').stdout)[1])
            count(f'{way}: a stranger answers, {"and so does the router" if real else "and nobody else"}: {n} connections to others, {got and got[1][:60]}', got and n == 0 and any('SEARCHED' in z for z in lines) and not any('CONNECTED' in z for z in lines) and '6.6.6.6' not in node.text(), node.text() + str(lines))
        finally:
            node.end()
            if r: r.end()
    x.terminate(); x.wait()

def case_old(_):
    """A router that only takes mappings without an end: used only by who asks for that."""
    p = subprocess.Popen(['ip', 'netns', 'exec', P + 'r', 'python3', H + '/old_router.py', WAN], stdout=subprocess.PIPE, text=True); p.stdout.readline()
    threading.Thread(target=lambda: [None for _ in p.stdout], daemon=True).start()
    try:
        node = blood('a'); got = node.wait('no_port_mapping', 30); count(f'old: nothing is opened for good unasked: {got and got[1][-60:]}', got and 'OnlyPermanent' in got[1] and not opened(), node.text()); node.end()
        node = blood('a', '3600/5/permanent'); got = node.wait('"mapped".*"udp"', 30); time.sleep(0.3)
        count(f'old: if asked to, both ports {opened()}', got and len(opened()) == 2, node.text())
        for a in outside(node)[:2]: count(f'old: go gets in by {a.split("/p2p/")[0]}', dial('go', a), node.text())
        time.sleep(20); count('old: they stay', len(opened()) == 2 and '"unmapped"' not in node.text(), node.text())
        node.end(); count('old: and are closed at the end', not opened(), opened())
    finally: node.p.kill(); p.terminate(); p.wait()

CASES = {k[5:]: v for k, v in list(globals().items()) if k.startswith('case_')}
WAYS = {'none': ('all',), 'old': ('old',), 'stranger': ('igd1',), 'autonat': ('all', 'igd2')}
if __name__ == '__main__':
    wanted = sys.argv[1:] or list(CASES)
    try:
        for name in wanted:
            name, _, only = name.partition(':')
            for way in [only] if only else WAYS.get(name, ('all', 'pmp', 'igd2', 'igd1')):
                build(way)
                try: CASES[name](way)
                except Exception as e: count(f'{name} {way}', False, repr(e))
    finally: remove()
    print(good, 'of', total); sys.exit(good != total)
