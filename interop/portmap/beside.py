"""beside.py [WAY...]: go, rust, js and Blood in the same house, one after another. Runs as root in the VM, like home.py.
The peers of the others are in PM_HOME (go/pmgo, rust/target/release/portmap-rust, js/peer.mjs)."""
import os, re, sys, time
import home
from home import H, P, WAN, Node, Router, blood, build, dial, opened, rules, sh, user
LISTEN = '/ip4/0.0.0.0/tcp/4001,/ip4/0.0.0.0/udp/4001/quic-v1'
def start(who):
    if who == 'blood': return blood('a', '3600', LISTEN)
    if who == 'go': return Node('a', [H + '/go/pmgo', LISTEN])
    if who == 'rust': return Node('a', [H + '/rust/target/release/portmap-rust', LISTEN])
    return Node('a', ['node', H + '/js/peer.mjs', LISTEN.split(',')[0]])  # js has no QUIC here
def peer(node): return re.search(r'12D3KooW\w+', node.text())[0]
def ours(): return [x for x in opened() if '>192.168.7.5:' in x]
def until(want, secs):
    t = time.time()
    while time.time() < t + secs:
        if want(): return f'{time.time() - t:.1f} s'
        time.sleep(0.1)
    return 'never'
def gets_in(node):
    tcp = [x for x in ours() if x.startswith('tcp')]
    return bool(tcp) and dial('go', f'/ip4/{WAN}/tcp/{tcp[0].split(" ")[1].split(">")[0]}/p2p/{peer(node)}')

def life(who, way):
    want = 1 if who == 'js' else 2
    build(way); r = Router(way); node = start(who); out = []
    try:
        out.append('mapped after ' + until(lambda: len(ours()) >= want, 40))
        out.append('told after ' + until(lambda: WAN in node.text(), 15)); out.append('a dial from outside ' + ('works' if gets_in(node) else 'fails'))
        took = node.end(); out.append(f'ended after {took:.1f} s, left open: {ours() or "nothing"}')
        if ours(): out.append('and closed after ' + until(lambda: not ours(), 80))
    except Exception as e: out.append(repr(e))
    finally: node.p.kill(); r.end()
    return out
def again(who, way):
    want = 1 if who == 'js' else 2
    build(way); r = Router(way); node = start(who); out = []
    try:
        until(lambda: len(ours()) >= want, 40); time.sleep(15)  # so that the router's epoch can tell one start from the other
        r.end(); rules(way); r = Router(way); out.append('mapped again after a restart: ' + until(lambda: len(ours()) >= want, 150))
        sh(f'ip -n {P}r addr flush dev wan && ip -n {P}r addr add 11.0.0.3/24 dev wan && ip -n {P}r route replace default via 11.0.0.1')
        out.append('another address outside, told: ' + until(lambda: '11.0.0.3' in node.text(), 150))
    finally: node.p.kill(); r.end()
    return out
def moment(who, way, wait):
    """A restart and a new address outside, `wait` seconds after the ports were mapped: what it takes depends on when the peer asks next."""
    build(way); r = Router(way); node = start(who)
    try:
        until(lambda: len(ours()) >= 2, 40); time.sleep(wait)
        r.end(); rules(way); r = Router(way); back = until(lambda: len(ours()) >= 2, 60); time.sleep(wait)
        sh(f'ip -n {P}r addr flush dev wan && ip -n {P}r addr add 11.0.0.3/24 dev wan && ip -n {P}r route replace default via 11.0.0.1')
        return [f'after {wait} s: back {back}; new address told {until(lambda: "11.0.0.3" in node.text(), 60)}']
    finally: node.p.kill(); r.end()
def taken(who, way):
    build(way); r = Router(way); other = blood('b', '3600', LISTEN, 'b'); other.wait('"mapped".*"udp"'); node = start(who)
    try: until(lambda: ours(), 40); time.sleep(1); return [f'port 4001 is taken: got {ours() or "nothing"}', 'a dial from outside ' + ('works' if gets_in(node) else 'fails')]
    finally: node.p.kill(); other.p.kill(); r.end()
def shared(who, way):
    build(way, '100.64.0.2'); r = Router(way); node = start(who); time.sleep(20)
    try: return [f'double NAT: {"tells peers of 100.64.0.2" if re.search("/100.64.0.2", node.text()) else "tells peers nothing"}, router has {ours() or "nothing"}']
    finally: node.p.kill(); r.end()
if __name__ == '__main__':
    try:
        # MOMENT=WHO:SECONDS does only that, so that many can go side by side, each with a PM_PREFIX of its own.
        if os.environ.get('MOMENT'):
            who, wait = os.environ['MOMENT'].split(':')
            for way in sys.argv[1:]: print(way, who, '|', *moment(who, way, float(wait)), flush=True)
            sys.exit()
        for way in sys.argv[1:] or ('all', 'igd2', 'igd1'):
            for who in ('blood', 'go', 'rust', 'js'):
                for what in (life, again, taken, shared): print(way, who, '|', '; '.join(what(who, way)), flush=True)
    finally: home.remove()
