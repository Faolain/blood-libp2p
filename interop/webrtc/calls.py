"""calls.py [PAIR...]: calls over a relay (`/webrtc`), as DIALER:LISTENER of blood, js, chromium, firefox and
webkit, or `peerd`, our whole node, which has only ping. ROUNDS=N repeats each trial. Everything talks to the machine's own address, as browsers give no candidates on loopback."""
import json, os, re, subprocess, sys, time
H = os.path.dirname(os.path.abspath(__file__)); R = os.path.dirname(H)
BROWSERS = ('chromium', 'chrome', 'firefox', 'webkit')
TASKS = (['ping', '5'], ['echo', '5', '100000'], ['slow-echo', '1', '100000'], ['echo', '2', '2000000'])
PAIRS = ['blood:blood', 'blood:js', 'js:blood'] + [p for b in ('chromium', 'firefox', 'webkit') for p in (f'blood:{b}', f'{b}:blood')]
ROUNDS = int(os.environ.get('ROUNDS', '1'))
def tasks(pair): return (TASKS[:1] if 'peerd' in pair else TASKS) * ROUNDS
env = dict(os.environ, PATH='/opt/node/bin:' + os.environ['PATH'], PLAYWRIGHT_BROWSERS_PATH=R + '/browsers')

TLS_CA = ''  # who vouches for the TURN server, for `peerd`

def own():
    return subprocess.run("ip -4 route get 1.1.1.1 | grep -o 'src [0-9.]*' | cut -d' ' -f2", shell=True, capture_output=True, text=True).stdout.strip()

def start(cmd, prefix=()):
    """Runs a peer until it says where it listens."""
    p = subprocess.Popen([*prefix, *cmd], stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, env=env)
    for line in p.stdout:
        if line.startswith('{') and json.loads(line)['event'] == 'listening': return p, json.loads(line)['addr']
        if '"error"' in line: raise RuntimeError(line)
    raise RuntimeError('no address: ' + p.stderr.read()[-600:])

def relay(ip, ws, secs=120, prefix=()):
    return start([R + '/bin/relay', '--mode', 'listen', '--do', 'relay', '--timeout', str(secs), '--seed', 'aa' * 32, '--listen', f'/ip4/{ip}/tcp/0' + ('/ws' if ws else '')], prefix)

def servers(stun, turn): return [*(['STUN=' + stun] if stun else []), *(['TURN=' + turn] if turn else [])]

def peer(who, ip, more, prefix=(), stun='', near=True, turn=''):
    """The command line of a peer, without what only browsers' own driver knows."""
    base = [R + '/bin/peer', '--listen', f'/ip4/{ip}/udp/0'] if who == 'blood' else [R + '/bin/relay'] if who == 'peerd' else ['node', H + '/js/peer.js']
    if TLS_CA and who == 'peerd': base += ['--tls-ca', TLS_CA]
    return [*prefix, *base, '--transport', 'webrtc', '--private', '1' if near else '0', *(['--stun', stun] if stun else []), *(['--turn', turn] if turn else []), *more]

def listen(who, ip, at, prefix=(), stun='', near=True, secs=100, turn='', task='ping'):
    if who in BROWSERS: return start(['node', H + '/browser/drive.js', who, 'plain', at, 'wait', str(secs)], [*prefix, 'env', *servers(stun, turn)])
    return start(peer(who, ip, ['--mode', 'listen', '--seed', '11' * 32, '--timeout', str(secs), '--relay', at, *(['--do', task] if who == 'peerd' else [])], prefix, stun, near, turn))

def dial(who, ip, to, task, prefix=(), stun='', near=True, secs=60, turn=''):
    if who in BROWSERS: cmd = [*prefix, 'env', *servers(stun, turn), 'node', H + '/browser/drive.js', who, 'plain', to, *task]
    else: cmd = peer(who, ip, ['--mode', 'dial', '--seed', '22' * 32, '--timeout', str(secs), '--peer', to, '--do', task[0], '--count', task[1]] + (['--bytes', task[2]] if len(task) > 2 else []), prefix, stun, near, turn)
    return subprocess.run(cmd, capture_output=True, text=True, env=env)

def stop(p):
    p.terminate()
    try: return p.communicate(timeout=15)[0]
    except subprocess.TimeoutExpired:
        p.kill(); return p.communicate()[0]

if __name__ == '__main__':
    ip, good, total = own(), 0, 0
    for pair in sys.argv[1:] or PAIRS:
        a, b = pair.split(':')
        for task in tasks(pair):
            r = l = None; total += 1; t = time.time(); out = heard = ''
            try:
                r, at = relay(ip, a in BROWSERS or b in BROWSERS)
                l, to = listen(b, ip, at)
                d = dial(a, ip, to, task); ok = d.returncode == 0; out = d.stdout[-700:] + d.stderr[-500:]; heard = d.stdout
            except RuntimeError as e: ok, out = False, str(e)
            said = stop(l) if l else ''
            if r: stop(r)
            good += ok
            print('ok  ' if ok else 'FAIL', pair, *task, f'{time.time() - t:.1f}s', '| DTLS ' + ', '.join(sorted(set(re.findall('"dtls":"(.*?)"', heard + said)))), '' if ok else out + '|| listener: ' + said[-600:], flush=True)
    print(good, 'of', total); sys.exit(good != total)
