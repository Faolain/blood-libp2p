"""trials.py [TRIAL...]: Blood nodes, and those of go and js, get certificates in the lab of lab.py, and each other connects."""
import json, os, re, signal, sys, time
from concurrent.futures import ThreadPoolExecutor
import lab
from lab import D, H, RUN, WHERE, Lab, Proc, dial, label, say, served, sh, until, wss

DIALERS = ('blood', 'go', 'js', 'rust', 'chrome')

def peer_of(p): return p.events('listening')[0][1]['peer']
def requests(name): return [l for l in open(f'{RUN}/front-{name}.log').read().splitlines() if ' < ' in l]

def told(p, secs=20):
    """The latest addresses with a name, each with its peer."""
    until(lambda: any(wss(e['addrs']) for _, e in p.events('addresses')), secs); got = p.events('addresses')
    return [a if '/p2p/' in a else a + '/p2p/' + peer_of(p) for a in wss(got[-1][1]['addrs'])] if got else []

def cross(who, addrs, ip, stranger):
    """Everybody dials with name checks on: as told, in both forms, by a name that isn't in the certificate but leads there, and trusting another authority."""
    peer = addrs[0].split('/p2p/')[1]; name = f'{ip.replace(".", "-")}.{label(peer)}.{D}'; other = f'{ip.replace(".", "-")}.{label(stranger)}.{D}'
    forms = [('as told', addrs[0], 'issuer'), ('long', f'/ip4/{ip}/tcp/4002/tls/sni/{name}/ws/p2p/{peer}', 'issuer'), ('short', f'/dns4/{name}/tcp/4002/tls/ws/p2p/{peer}', 'issuer'),
             ('another name', f'/dns4/{other}/tcp/4002/tls/ws/p2p/{peer}', 'issuer'), ('another authority', f'/dns4/{name}/tcp/4002/tls/ws/p2p/{peer}', 'stranger')]
    jobs = [(d, f, a, ca) for d in DIALERS for f, a, ca in forms if not (d == 'chrome' and ca == 'stranger')]
    # From one address go takes one connection in five seconds after the first 16, and js five in a second.
    slow = {'go': 5.5, 'js': 1.5}.get(who, 0)
    def one(j):
        time.sleep(slow)
        return dial(j[0], j[2], j[3])
    with ThreadPoolExecutor(1 if slow else 6) as pool:
        for (d, f, _, _), got in zip(jobs, pool.map(one, jobs)):
            right = (got == 'ok') == f.startswith(('as', 'long', 'short')); say(f'  {"right" if right else "WRONG"}: {d} dials {who}, {f}: {got}')

def obtain():
    """Each client gets a certificate from the same servers, and everybody dials it."""
    l = Lab(); all = {who: getattr(l, who)(who, last) for who, last in (('blood', 10), ('go', 11), ('js', 12))}
    all['blood-short'] = l.blood('blood-short', 13, where=WHERE + ',short')
    for i, (who, p) in enumerate(all.items()):
        got = p.wait('certificate', 90); ip = f'11.0.0.{10 + i}'
        if not got: say(who, 'has no certificate:', p.text()[-1500:]); continue
        addrs = told(p); say(f'{who}: certificate after {got[0]} s; tells {addrs}; serves {served(ip, name=addrs and "x." + label(peer_of(p)) + "." + D)}')
        if addrs: cross(who, addrs, ip, peer_of(l.helpers[0]))

def renew():
    """Certificates of 150 seconds: each client renews, a new dial gets the new one, and an open connection goes on."""
    l = Lab(150); all = {who: getattr(l, who)(who, last, *(['50'] if who == 'js' else [])) for who, last in (('blood', 10), ('go', 11), ('js', 12))}
    held = {}; first = {}; first_told = {}
    for i, (who, p) in enumerate(all.items()):
        if not p.wait('certificate', 90): say(who, 'has no certificate:', p.text()[-1500:]); continue
        addrs = told(p); name = 'x.' + label(peer_of(p)) + '.' + D; first[who] = served(f'11.0.0.{10 + i}', name=name)
        first_told[who] = addrs[0]
        held[who] = Proc(f'held-{who}', [f'{H}/bin/autotls-go', '-listen', f'/ip4/11.0.0.{30 + i}/tcp/4001', '-ca', f'{RUN}/issuer.pem', '-peer', addrs[0], '-secs', '3600'])
        say(who, 'serves', first[who], '| held:', bool(held[who].wait('connected', 10)))
    time.sleep(330)
    for i, (who, p) in enumerate(all.items()):
        if who not in held: continue
        now = served(f'11.0.0.{10 + i}', name='x.' + label(peer_of(p)) + '.' + D)
        say(who, 'certificates', [t for t, _ in p.events('certificate')], 'renewed', [t for t, _ in p.events('certificate_renewed')], 'failed', p.events('certificate_failed'), '| serves', now, '| another one:', now != first[who],
            '| the connection of the start:', 'lost' if any(e['addr'].endswith('/wss') for _, e in held[who].events('disconnected')) else 'open', '| tells', len(told(p)), '| new dials:', {d: time.sleep(1.5) or dial(d, first_told[who]) for d in DIALERS})

def faults():
    """What a node says of servers that misbehave. Each has a port of its own."""
    l = Lab(); port = 4430; all = []; modes = ('502', 'garbage', 'redirect', 'endless', 'hang', 'cut')
    for party, ip, up, more in (('ca', '11.0.0.2', '11.0.0.2:14000', ['tls']), ('reg', '11.0.0.3', '11.0.0.3:8080', [])):
        for how in modes: port += 1; l.front(party, ip, up, *more, port=port, mode=how); all.append((party, how, port))
    l.front('foreign', '11.0.0.3', '11.0.0.3:8080', port=4460); all += [('reg', 'certificate of a stranger', 4460), ('reg', 'nobody there', 4461), ('ca', 'nobody there', 4462), ('ca', 'no such name', 0)]
    nodes = []
    near = l.more_helpers(10)
    for i, (party, how, port) in enumerate(all):
        ca = f'ca.{D}:{port}' if party == 'ca' else f'ca.{D}'; reg = f'registration.{D}:{port}' if party == 'reg' else f'registration.{D}'
        nodes.append(l.blood(f'fault{i}', 10 + i, peers=','.join(near[(i + j) % 10] for j in range(4)), where=f'https://{"nowhere." + D if not port else ca}/dir,https://{reg},{D}', seed=f'{100 + i:02x}' * 32))
    for (party, how, _), p in zip(all, nodes):
        got = p.wait('certificate_failed', 200)
        say(f'{party}, {how}:', f'{got[1]["why"]} after {got[0]} s, next in {got[1]["retry_s"]} s' if got else p.text()[-600:], '| still there:', p.p.poll() is None, '| memory', sh(f'grep VmHWM /proc/{p.p.pid}/status', check=False).stdout.split()[1:])

def down():
    """The servers are gone at the start and come back; then the authority is gone until the certificate has run out."""
    l = Lab(60); l.reg_front.end(); p = l.blood('late', 10, secs=900)
    say('broker down:', p.wait('certificate_failed', 60)); l.ca_front.end(); l.reg()
    say('authority down:', p.wait('certificate_failed', 200, 2)); l.ca()
    say('both back:', p.wait('certificate', 400)); ip = '11.0.0.10'; first = served(ip); l.ca_front.end()
    say('serves', first, '| tells', told(p)); say('authority down again:', p.wait('certificate_failed', 100, 3)); say(p.wait('certificate_expired', 100))
    time.sleep(1); say('serves', served(ip) or 'nothing', '| tells', wss(p.events('addresses')[-1][1]['addrs']) or 'no name', '| dials:', {d: dial(d, f'/ip4/{ip}/tcp/4002/tls/sni/x.{label(peer_of(p))}.{D}/ws/p2p/{peer_of(p)}') for d in ('blood', 'go')},
        '| plain TCP goes on:', dial('go', f'/ip4/{ip}/tcp/4001/p2p/{peer_of(p)}'))
    l.ca(); say('authority back:', p.wait('certificate', 700, 2)); say('serves', served(ip), '| tells', told(p))

def restart():
    """What was saved is used again, an authority that forgot us gives a new account, and nobody asks for a node that isn't reachable."""
    l = Lab(); p = l.blood('blood', 10); say(p.wait('certificate', 90)); first = served('11.0.0.10'); p.end(); asked = len(requests('ca')) + len(requests('reg'))
    say('file', sh(f'stat -c "%a %s" {RUN}/blood.saved').stdout.strip()); say('nothing left of the keys in the output:', 'PRIVATE' not in p.text())
    p = l.blood('blood', 10, peers=''); p.wait('listening', 10); time.sleep(1); again = served('11.0.0.10')
    say('after a restart the same certificate at once:', first == again, '| tells', wss(p.events('listening')[-1][1]['addrs'])); time.sleep(30)
    say('further requests in 30 s:', len(requests('ca')) + len(requests('reg')) - asked); p.end()
    l.pb.end(); l.pebble(); sh(f'cd {RUN} && ip netns exec {lab.NS} curl -sk https://11.0.0.2:15000/roots/0 > issuer.pem')
    raw = open(f'{RUN}/blood.saved', 'rb').read(); asked = len(requests('ca'))
    # Only the version, the authority and the account: as if there had been no certificate yet.
    at = 1
    for _ in range(3): size = raw[at]; at += 1 + size  # all three are shorter than 128 bytes
    open(f'{RUN}/blood.saved', 'wb').write(raw[:at]); p = l.blood('blood', 10)
    say('an authority that has forgotten the account:', p.wait('certificate', 90), p.events('certificate_failed')); say([r.split(' < ')[1] for r in requests('ca')[asked:]]); p.end()
    asked = len(requests('ca')) + len(requests('reg'))
    alone = [l.blood('nobody', 20, peers=''), l.blood('inside', 21, listen='/ip4/127.0.0.1/tcp/4001,/ip4/127.0.0.1/tcp/4002/tls/ws')]; time.sleep(60)
    say('requests for nodes that nobody has reached, or nobody can:', len(requests('ca')) + len(requests('reg')) - asked, '| they tell', [wss(a.events('listening')[-1][1]['addrs']) for a in alone])

TRIALS = {f.__name__: f for f in (obtain, renew, faults, down, restart)}
if __name__ == '__main__':
    signal.signal(signal.SIGTERM, lambda *_: sys.exit('stopped'))
    try:
        for t in sys.argv[1:] or TRIALS: say(f'== {t}'); TRIALS[t]()
    finally: lab.remove()
