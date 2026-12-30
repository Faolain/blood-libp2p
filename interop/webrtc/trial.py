"""trial.py [-v] [-6] LISTENER DIALER [ARGS...]: one listener, one dialer, and what each said.
trial.py all go,js,rust: every task against Blood, both ways, with both versions where there are two."""
import json, os, signal, subprocess, sys, time, threading
H = os.path.dirname(os.path.abspath(__file__)); R = os.path.dirname(H)
CMD = {'blood': [R + '/bin/peer'], 'go': [H + '/go/peer'], 'rust': [H + '/rust/target/release/peer'],
       'js': ['/opt/node/bin/node', H + '/js/peer.js']}
def trial(listener, dialer, extra, ip='/ip4/127.0.0.1', secs=30, verbose=False):
    env = dict(os.environ)
    l = subprocess.Popen(CMD[listener] + ['--mode', 'listen', '--seed', '11' * 32, '--timeout', str(secs + 10), '--listen', ip + '/udp/0/webrtc-direct'],
                         stdout=subprocess.PIPE, stderr=open(R + '/listener.err', 'w'), text=True, env=env)
    lines = []; found = threading.Event(); addr = []
    def pump():
        for x in l.stdout:
            lines.append(x.strip())
            try: e = json.loads(x)
            except ValueError: continue
            if e.get('event') == 'listening' and 'certhash' in e['addr']: addr.append(e['addr']); found.set()
    threading.Thread(target=pump, daemon=True).start()
    if not found.wait(15): l.kill(); return False, 'no listener: ' + ' '.join(lines) + open(R + '/listener.err').read()[-300:]
    t = time.time()
    try:
        d = subprocess.run(CMD[dialer] + ['--mode', 'dial', '--seed', '22' * 32, '--timeout', str(secs), '--peer', addr[0]] + extra,
                           stdout=subprocess.PIPE, stderr=open(R + '/dialer.err', 'w'), text=True, timeout=secs + 15, env=env)
        rc, out = d.returncode, d.stdout
    except subprocess.TimeoutExpired as e: rc, out = 124, (e.stdout or b'').decode() if isinstance(e.stdout, bytes) else (e.stdout or '')
    took = time.time() - t
    time.sleep(0.5); l.send_signal(signal.SIGTERM); 
    try: l.wait(5)
    except subprocess.TimeoutExpired: l.kill()
    ev = [json.loads(x) for x in out.splitlines() if x.startswith('{')]
    good = rc == 0 and any(e['event'] == 'done' for e in ev)
    n = sum(e['event'] in ('ping', 'echo') for e in ev)
    note = '' if good else ' | '.join(x[:260] for x in out.splitlines()[-3:]) + ' || listener: ' + ' | '.join(x[:260] for x in lines[1:][-3:])
    if verbose: note = out + '\n--listener\n' + '\n'.join(lines)
    return good, f'{n} rounds {took:.2f}s {note}'
if __name__ == '__main__':
    a = sys.argv[1:]; v = a[0] == '-v'; a = a[1:] if v else a
    ip = '/ip4/127.0.0.1'
    if a[0] == '-6': ip = '/ip6/::1'; a = a[1:]
    if a[0] != 'all':
        # Pauses make it longer.
        pause = int(a[a.index('--every') + 1]) // 1000 if '--every' in a else 0
        ok, note = trial(a[0], a[1], a[2:], ip=ip, secs=30 + 5 * pause, verbose=v)
        print(ok, note); sys.exit(not ok)
    good = total = 0
    for other in a[1].split(','):
        for l, d in ((other, 'blood'), ('blood', other)):
            for ver in (['1', '2'] if not (d == 'rust') else ['1']):
                for do in (['ping', '--count', '5'], ['echo', '--count', '5'], ['slow-echo', '--count', '1'], ['echo', '--count', '2', '--bytes', '2000000']):
                    ex = ['--do'] + do + ([] if d == 'rust' else ['--version', ver])
                    ok, note = trial(l, d, ex)
                    good += ok; total += 1
                    print('ok  ' if ok else 'FAIL', f'{d:5} -> {l:5} v{ver}', ' '.join(do), '|', note, flush=True)
    print(good, 'of', total)
