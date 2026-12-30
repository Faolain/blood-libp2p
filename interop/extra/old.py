"""Old and rare parts against go, rust and js:  old.py keys FILE | old.py perf MUXERS | old.py apart
keys: a host key of each kind (FILE has lines "NAME private HEX") on one side, over every secure channel.
perf: transfers over the muxers named. apart: who must not get a connection with plaintext or mplex. Set BLOOD_PEER."""
import subprocess, json, os, sys, pathlib
R = pathlib.Path(__file__).resolve().parent.parent / 'peers'
ENV = dict(os.environ, NODE_ENV='production')
def start(impl, *x):
    return subprocess.Popen(['sh', f'{R}/{impl}/peer.sh', *map(str, x)], stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, env=ENV)
def pair(listener, dialer, both, lopts=(), dopts=(), do='ping', limit=20):
    """The dialer's events, and the listener's first one."""
    L = start(listener, '--mode', 'listen', '--do', do, '--seed', '01' * 32, '--timeout', limit + 5, *both, *lopts)
    first = json.loads(L.stdout.readline() or '{"event":"nothing"}')
    if first['event'] != 'listening': L.kill(); L.communicate(); return [first], first
    D = start(dialer, '--mode', 'dial', '--do', do, '--seed', '02' * 32, '--timeout', limit, '--peer', first['addr'], *both, *dopts)
    out, _ = D.communicate(); L.terminate(); L.communicate()
    return [json.loads(x) for x in out.splitlines()] or [{'event': 'nothing'}], first
def last(ev): return ev[-1]['event'] == 'done' and 'ok' or f"{ev[-1].get('stage', ev[-1]['event'])}: {ev[-1].get('message', '')[:140]}"
def used(ev): return next(((e.get('security'), e.get('muxer')) for e in ev if e['event'] == 'connected'), None)
OTHERS = ('go', 'rust', 'js')
def say(good, *x): print('PASS' if good else 'LOOK', *x, flush=True)
def keys(path):
    for name, _, key in [l.split() for l in open(path) if len(l.split()) == 3 and l.split()[1] == 'private']:
        for tr, sec in (('tcp', 'noise'), ('tcp', 'tls'), ('quic', 'tls')):
            both = ('--transport', tr, '--security', sec)
            for o in (*OTHERS, 'blood'):
                for what, args in ((f'blood has it, {o} dials', ('blood', o, both, ('--identity', key))), (f'blood has it and dials {o}', (o, 'blood', both, (), ('--identity', key))),
                                   (f'{o} has it, blood dials', (o, 'blood', both, ('--identity', key)))):
                    ev, first = pair(*args); say(last(ev) == 'ok', name, tr, sec, what, last(ev))
def perf(mux):
    for o in (*OTHERS, 'blood'):
        for l, d in ((o, 'blood'), ('blood', o)) if o != 'blood' else (('blood', 'blood'),):
            for bench, size, streams in (('upload', 50_000_000, 1), ('download', 50_000_000, 1), ('upload', 4_000_000, 4), ('download', 4_000_000, 4)):
                ev, _ = pair(l, d, ('--transport', 'tcp', '--muxer', mux), (), ('--bench', bench, '--bytes', size, '--streams', streams), 'perf', 60)
                p = next((e for e in ev if e['event'] == 'perf'), {})
                say(last(ev) == 'ok', f'{d} -> {l} {bench} {size}x{streams}', last(ev), used(ev), {k: v for k, v in p.items() if k != 'event'})
def apart():
    P, N, M, Y = ('--security', 'plaintext'), ('--security', 'noise'), ('--muxer', 'mplex'), ('--muxer', 'yamux')
    for o in OTHERS:
        for l, d in ((o, 'blood'), ('blood', o)):
            for lo, do in ((P, N), (N, P), (M, Y), (Y, M)):
                ev, _ = pair(l, d, (), lo, do, limit=8); say(ev[-1]['event'] == 'error' and not used(ev), f'{d} {do[1]} -> {l} {lo[1]}', last(ev))
            for lo, do in ((('--muxer', 'mplex,yamux'), ('--muxer', 'yamux,mplex')), (('--muxer', 'yamux,mplex'), ('--muxer', 'mplex,yamux'))):
                ev, _ = pair(l, d, (), lo, do, limit=8); say(last(ev) == 'ok', f'{d} {do[1]} -> {l} {lo[1]}', last(ev), used(ev))
{'keys': keys, 'perf': perf, 'apart': apart}[sys.argv[1]](*sys.argv[2:])
