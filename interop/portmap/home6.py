"""home6.py [CASE[:WAY]...]: the same home as in home.py, now with IPv6 as well. Its router lets nothing in from outside but answers,
and opens its firewall on request, over PCP (`pcp`) or UPnP (`upnp`). Runs as root in the VM.

No address is changed on the way, so what is tried is whether the firewall opens for the node's own address and port. What is
really open is read from the router's firewall."""
import ipaddress, os, re, signal, subprocess, sys, threading, time
import home as h
from home import P, at, sh, count, dial, told, me

NET = '2a0a:7::'; OWN = NET + '5'; OUT = '2a0a:1::9'
ALL = '/ip6/::/tcp/4001,/ip6/::/udp/4001/quic-v1,/ip6/::/udp/4001/quic-v1/webtransport,/ip6/::/udp/4001/webrtc-direct'
# Neighbours have to be found on both sides, and no address of ours is hidden.
h.RULES = h.RULES.replace('policy accept; ct state', 'policy accept; meta l4proto ipv6-icmp accept; ct state').replace('oifname "wan" masquerade', 'meta nfproto ipv4 oifname "wan" masquerade')
MORE = 'ipv6_disable=no'

def rules(way):
    """miniupnpd does PCP over IPv6 even if its settings turn that off, so for UPnP alone the firewall has to keep it out."""
    h.rules('all')
    if way in ('upnp', 'igd1'): at('r', 'nft insert rule inet filter input iifname lan meta nfproto ipv6 udp dport 5351 drop')

def build(way):
    h.build('all'); rules(way)
    for ns, dev in (('net', 'br0'), ('r', 'lan'), ('r', 'wan'), ('out', 'eth0'), *((n, 'eth0') for n in 'abx')):
        at(ns, f'sysctl -qw net.ipv6.conf.{dev}.accept_dad=0 net.ipv6.conf.{dev}.accept_ra=0')
    at('r', 'sysctl -qw net.ipv6.conf.all.forwarding=1')
    for ns, dev, addr in (('r', 'wan', '2a0a:1::2'), ('r', 'lan', NET + '1'), ('out', 'eth0', OUT), ('a', 'eth0', OWN), ('b', 'eth0', NET + '6'), ('x', 'eth0', NET + '66')):
        sh(f'ip -n {P}{ns} addr add {addr}/64 dev {dev} nodad')
    sh(f'ip -n {P}r addr add fe80::1/64 dev lan nodad; ip -n {P}out route add {NET}/64 via 2a0a:1::2')
    for ns in 'abx': sh(f'ip -n {P}{ns} route add default via fe80::1 dev eth0')
    # Link-local addresses that are still being checked can't be used.
    time.sleep(2.2)

def router(way): return h.Router({'pcp': 'pmp', 'upnp': 'igd2'}.get(way, way), MORE)

def opened():
    """The holes: protocol, address and port. nft shows miniupnpd's rules as places in the packet."""
    out = []
    for line in at('r', 'nft -n list chain inet filter miniupnpd', False).stdout.splitlines():
        m = re.search(r'th dport (\d+) @nh,192,128 0x([0-9a-f]{1,32}) @nh,48,8 0x(6|11) accept', line)
        if m: out.append(f'{"tcp" if m[3] == "6" else "udp"} [{ipaddress.IPv6Address(int(m[2], 16))}]:{m[1]}')
        elif 'accept' in line and '@nh,128,32' not in line: out.append('unknown: ' + line.strip())
    return sorted(out)

def gone(node, own=OWN):
    """Ends the node, and tells after how long its holes were closed, or None. miniupnpd closes none over PCP that it has renewed, so
    that takes the ten seconds of a last short lease."""
    node.end(); t = time.time()
    while time.time() < t + 20:
        if not [x for x in opened() if own in x]: return round(time.time() - t, 1)
        time.sleep(0.1)

def blood(ns, portmap='3600', listen=ALL, **more): return h.blood(ns, portmap, listen, **more)
def up(node, secs=30, after=0, own=OWN): return [node.wait(rf'"mapped".*"{p}".*\[{own}\]', secs, after) for p in ('tcp', 'udp')]
def places(node, own=OWN): return [a for a in told(node) if f'/ip6/{own}/' in a]
def both(own=OWN): return [f'tcp [{own}]:4001', f'udp [{own}]:4001']
NOWHERE = ['/ip4/1.1.1.1/tcp/1']

def case_reach(way):
    """From outside over everything a node listens for, before, with and after the hole."""
    r = router(way); node = blood('a', ''); node.wait('"listening".*/webrtc-direct')
    try:
        ways = places(node); count(f'{way}: the node tells four ways in anyway', len(ways) == 4, told(node))
        for a in ways: count(f'{way}: before, nobody gets in by {a.split("/p2p/")[0][:60]}', not dial('blood', a, secs=4))
        node.end(); node = blood('a'); got = up(node)
        count(f'{way}: both ports are open after {got[0] and got[0][0]:.2f} s and {got[1] and got[1][0]:.2f} s', all(got), node.text() + r.said()); time.sleep(0.2)
        count(f'{way}: the firewall says so: {opened()}', opened() == both(), at('r', 'nft -n list chain inet filter miniupnpd').stdout)
        count(f'{way}: each way in is told once', len(places(node)) == 4 and len(set(told(node))) == len(told(node)), told(node))
        ways = places(node)
        for a in ways:
            for who in ('blood', 'go') if 'web' not in a else ('blood',): count(f'{way}: {who} gets in by {a.split("/p2p/")[0][:60]}', dial(who, a), node.text())
        count(f'{way}: another port of the same machine stays shut', not dial('blood', f'/ip6/{OWN}/tcp/4999/p2p/{me(node)}', secs=4))
        t = node.end(); count(f'{way}: closed again {t:.2f} s after the signal', not opened() and node.p.returncode == 0, opened())
        node = blood('a', ''); node.wait('"listening"')
        for a in places(node): count(f'{way}: afterwards nobody gets in by {a.split("/p2p/")[0][:60]}', not dial('blood', a, secs=4))
    finally: node.p.kill(); r.end()

def case_both(way):
    """IPv4 and IPv6 at once, each by itself."""
    r = h.Router('all', MORE); node = blood('a', listen=f'{h.ALL},{ALL}')
    try:
        got = up(node); four = node.wait(f'"mapped".*{h.WAN}'); time.sleep(0.5)
        count(f'both: two ports over each {opened()} {h.opened()}', all(got) and four and opened() == both() and len(h.opened()) == 2, node.text())
        for a in h.outside(node)[:2] + places(node)[:2]: count(f'both: go gets in by {a.split("/p2p/")[0]}', dial('go', a), node.text())
        t = node.end(); count(f'both: all closed after {t:.2f} s', not opened() and not h.opened(), opened() + h.opened())
    finally: node.p.kill(); r.end()

def case_autonat(way):
    """The address counts as public only once somebody outside has got through."""
    r = router(way); server = blood('out', '', f'/ip6/{OUT}/tcp/4100', seed='c', do='autonat')
    try:
        server.wait('"listening"'); there = next(a for a in told(server) if OUT in a)
        for portmap in ('3600', ''):
            cmd = [h.BLOOD, '--mode', 'dial', '--do', 'autonat', '--listen', '/ip6/::/tcp/4001', '--peer', there, '--timeout', '25', *(['--portmap', portmap] if portmap else [])]
            d = subprocess.run([*h.user('a'), *cmd], capture_output=True, text=True)
            yes = f'"addr":"/ip6/{OWN}/tcp/4001","reachable":true' in d.stdout
            count(f'{way}: AutoNAT {"finds the address reachable through the hole" if portmap else "finds nothing reachable without one"}', yes == bool(portmap), d.stdout[-1500:])
    finally: server.end(); r.end()

def case_renew(way):
    """A lease of ten seconds, for a minute."""
    r = router(way); node = blood('a', '10')
    try:
        up(node); low = 9; end = time.time() + 60
        while time.time() < end: low = min(low, len(opened())); time.sleep(0.5)
        count(f'{way}: a lease of 10 s holds for 60 s', low == 2 and '"unmapped"' not in node.text(), f'{low} ' + node.text())
        count(f'{way}: and leads in', dial('go', (places(node) or NOWHERE)[0]))
        os.kill(node.p.pid, signal.SIGKILL); node.p.wait(); had = len(opened()); time.sleep(16); left = opened()
        count(f'{way}: a node that is killed leaves its holes for no longer than that', had == 2 and not left, (had, left))
    finally: node.p.kill(); r.end()

def case_again(way):
    """A node that was killed and comes back has its old holes again."""
    r = router(way); node = blood('a')
    try:
        up(node); os.kill(node.p.pid, signal.SIGKILL); node.p.wait(); before = opened()
        node = blood('a'); got = up(node); time.sleep(0.2)
        count(f'{way}: after a crash the node takes up its old holes {opened()}', all(got) and before == opened() == both(), (before, opened()))
        after = gone(node); count(f'{way}: and can close them: {after} s after its end', after is not None and not opened(), opened())
    finally: node.p.kill(); r.end()

def case_two(way):
    """Two nodes with the same port, which is no clash here. The end of one leaves the other's holes, also after the router started anew
    and gave the numbers out in another order."""
    r = router(way); one = blood('a', '3600/5'); up(one); two = blood('b', '3600/5', seed='b')
    try:
        up(two, own=NET + '6'); time.sleep(0.3)
        count(f'{way}: two nodes, four holes', opened() == sorted(both() + both(NET + '6')), opened())
        r.end(); rules(way); r = router(way); end = time.time() + 60
        while len(opened()) < 4 and time.time() < end: time.sleep(0.2)
        after = gone(one); count(f'{way}: the end of one, after {after} s, leaves the other its holes', opened() == both(NET + '6'), opened())
        count(f'{way}: and it is still reached', dial('go', (places(two, NET + '6') or NOWHERE)[0]), two.text())
        gone(two, NET + '6'); count(f'{way}: nothing is left', not opened(), opened())
    finally: one.p.kill(); two.p.kill(); r.end()

def case_restart(way):
    """The router starts anew and has forgotten everything, once at once and once after half a minute."""
    r = router(way); node = blood('a', '3600/5')
    try:
        up(node)
        for away in (0, 30):
            r.end(); rules(way); time.sleep(away); gone = not opened(); r = router(way); t = time.time()
            while len(opened()) < 2 and time.time() < t + 90: time.sleep(0.1)
            count(f'{way}: a router that was away for {away} s has the holes again after {time.time() - t:.1f} s', gone and opened() == both(), node.text())
            count(f'{way}: and they lead in', dial('go', (places(node) or NOWHERE)[0]), node.text())
    finally: node.p.kill(); r.end()

def case_moved(way):
    """The provider gives the home other addresses."""
    r = router(way); node = blood('a', '30/5'); new = '2a0a:8::5'
    try:
        up(node); n = len(node.lines); t = time.time()
        sh(f'ip -n {P}r addr add 2a0a:8::1/64 dev lan nodad; ip -n {P}out route add 2a0a:8::/64 via 2a0a:1::2; ip -n {P}a addr add {new}/64 dev eth0 nodad; ip -n {P}a addr change {OWN}/64 dev eth0 preferred_lft 0')
        got = up(node, 40, n, new); time.sleep(0.3)
        count(f'{way}: holes for the new address after {time.time() - t:.1f} s', all(got) and set(both(new)) <= set(opened()) and node.wait(r'"unmapped"', 1, n), node.text())
        count(f'{way}: and they lead in', dial('go', (places(node, new) or NOWHERE)[0]), node.text())
        time.sleep(35); count(f'{way}: those for the old one have run out', opened() == both(new), opened())
        after = gone(node, new); count(f'{way}: nothing is left {after} s after the end', after is not None and not opened(), opened())
    finally: node.p.kill(); r.end()

ADVERT = r'''
import socket, struct, sys
s = socket.socket(10, 3, 58); s.setsockopt(41, 18, 255); s.setsockopt(41, 17, socket.if_nametoindex('lan')); s.bind(('fe80::1', 0, 0, socket.if_nametoindex('lan')))
prefix = struct.pack('!BBBBIII16s', 3, 4, 64, 0xc0, 86400, 14400, 0, socket.inet_pton(10, '2a0a:7::'))
s.sendto(struct.pack('!BBHBBHII', 134, 0, 0, 64, 0, 1800, 0, 0) + prefix, ('ff02::1', 0, 0, socket.if_nametoindex('lan')))
'''
def case_temporary(way):
    """A machine with addresses that change every day for its own calls (RFC 8981). The hole is for the one that it keeps."""
    sh(f'ip -n {P}a -6 addr flush dev eth0 scope global; ip -n {P}a -6 route flush default', False); at('a', 'sysctl -qw net.ipv6.conf.eth0.use_tempaddr=2 net.ipv6.conf.eth0.accept_ra=2')
    subprocess.run(['ip', 'netns', 'exec', P + 'r', 'python3', '-c', ADVERT], check=True); time.sleep(2)
    found = [re.search(r'inet6 ([0-9a-f:]+)/', x)[1] + (' temporary' if 'temporary' in x else '') for x in at('a', 'ip -o -6 addr show dev eth0 scope global').stdout.splitlines()]
    temporary = [x.split()[0] for x in found if ' ' in x]; keeps = next((x for x in found if ' ' not in x), 'none')
    uses = re.search(r'src ([0-9a-f:]+)', at('a', f'ip -6 route get {OUT}').stdout)[1]
    r = router(way); node = blood('a')
    try:
        got = up(node, own=keeps); time.sleep(0.3)
        count(f'{way}: calls go out from {uses}, which is temporary; the holes are for {keeps}', uses in temporary and all(got) and opened() == both(keeps), f'{found} {opened()} {node.text()} {r.said()}')
        count(f'{way}: and they lead in', dial('go', (places(node, keeps) or NOWHERE)[0]), node.text())
        node.end(); count(f'{way}: closed again', not opened(), opened())
    finally: node.p.kill(); r.end()

def case_private(way):
    """With addresses of the home network alone (fd00::/8), nobody is asked for anything."""
    sh(f'ip -n {P}a addr del {OWN}/64 dev eth0; ip -n {P}a addr add fd07::5/64 dev eth0 nodad; ip -n {P}r addr add fd07::1/64 dev lan nodad')
    at('r', 'nft insert rule inet filter input iifname lan meta nfproto ipv6 udp dport { 1900, 5351 } counter')
    r = router(way); node = blood('a')
    try:
        time.sleep(15); n = int(re.search(r'counter packets (\d+)', at('r', 'nft list chain inet filter input').stdout)[1])
        count(f'{way}: {n} questions for a private address, and no hole', n == 0 and not opened() and '"mapped"' not in node.text() and node.wait('"listening"', 1), f'{opened()} {node.text()}')
    finally: node.end(); r.end()

def case_none(way):
    """A router without either: UPnP of version 1, which has no such service, and one that says nothing."""
    r = h.Router('igd1', MORE); node = blood('a')
    try:
        got = node.wait('no_port_mapping.*ip6', 30); count(f'none: version 1 of UPnP is given up after {got and got[0]:.1f} s: {got and got[1][:80]}', got and not opened(), node.text())
    finally: node.end(); r.end()
    at('r', 'nft insert rule inet filter input iifname lan meta l4proto udp counter drop'); node = blood('a')
    got = node.wait('no_port_mapping.*ip6', 30); time.sleep(60); n = int(re.search(r'counter packets (\d+)', at('r', 'nft list chain inet filter input').stdout)[1])
    count(f'none: silence is given up after {got and got[0]:.1f} s; {n} packets in a minute', got and n < 60, node.text())
    t = node.end(); count(f'none: ends within {t:.2f} s', t < 1.5)

STRANGER = r'''
import socket, struct, threading
own, link = '2a0a:7::66', socket.if_nametoindex('eth0')
def web(port):
    s = socket.socket(10); s.setsockopt(1, 2, 1); s.bind(('::', port)); s.listen(50)
    while True: c, a = s.accept(); print('CONNECTED', port, a, flush=True); c.close()
threading.Thread(target=web, args=(5555,), daemon=True).start()
u = socket.socket(10, 2); u.setsockopt(1, 2, 1); u.bind(('::', 1900)); u.setsockopt(41, 20, socket.inet_pton(10, 'ff02::c') + struct.pack('I', link))
print('ready', flush=True)
while True:
    d, a = u.recvfrom(2000)
    if b'M-SEARCH' not in d: continue
    print('SEARCHED', a, flush=True)
    for to in (f'http://[{own}]:5555/x', 'http://[::1]:7777/x', 'http://[2a0a:1::9]:7777/x', 'http://192.168.7.66:5555/x'):
        u.sendto(f'HTTP/1.1 200 OK\r\nST: urn:schemas-upnp-org:device:InternetGatewayDevice:2\r\nUSN: x\r\nLOCATION: {to}\r\n\r\n'.encode(), a)
    u.sendto(bytes([2, 128, 0, 0]) + bytes(20), a)
'''
def case_stranger(way):
    """Somebody on the network answers first, and wants to lead the node elsewhere."""
    x = subprocess.Popen(['ip', 'netns', 'exec', P + 'x', 'python3', '-c', STRANGER], stdout=subprocess.PIPE, text=True); x.stdout.readline(); lines = []
    threading.Thread(target=lambda: [lines.append(z) for z in x.stdout], daemon=True).start()
    at('a', 'nft add table inet t'); at('a', "nft 'add chain inet t o { type filter hook output priority 0; }'"); at('a', "nft 'add rule inet t o tcp flags syn / syn,ack ip6 daddr != fe80::1 counter'")
    for real in (False, True):
        r = router('upnp') if real else None; node = blood('a')
        try:
            got = up(node)[1] if real else node.wait('no_port_mapping.*ip6', 30); time.sleep(1)
            n = int(re.search(r'counter packets (\d+)', at('a', 'nft list table inet t').stdout)[1])
            count(f'stranger: {"and the router" if real else "nobody else"} answers: {n} connections to others, {got and got[1][:60]}', got and n == 0 and any('SEARCHED' in z for z in lines) and not any('CONNECTED' in z for z in lines), node.text() + str(lines))
        finally:
            node.end()
            if r: r.end()
    x.terminate(); x.wait()

CASES = {k[5:]: v for k, v in list(globals().items()) if k.startswith('case_')}
WAYS = {'none': ('igd1',), 'stranger': ('upnp',), 'both': ('all',)}
if __name__ == '__main__':
    try:
        for name in sys.argv[1:] or list(CASES):
            name, _, only = name.partition(':')
            for way in [only] if only else WAYS.get(name, ('pcp', 'upnp')):
                build(way)
                try: CASES[name](way)
                except Exception as e: count(f'{name} {way}', False, repr(e))
    finally: h.remove()
    print(h.good, 'of', h.total); sys.exit(h.good != h.total)
