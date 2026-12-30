"""own.py PEERD BUNDLE [IP]: the trials in a browser that a person opens, such as Safari on a Mac.

Starts a listening Blood peer for each trial, serves the page on loopback only, and ends once the page has
reported every trial. Open the address that it prints. IP is what the peer listens on, by default 127.0.0.1.
KIND=direct (the default) dials WebRTC Direct. KIND=calls makes calls over a relay in both directions, and needs
the machine's own address as IP, as browsers give no candidates on loopback. ROUNDS=N repeats each call."""
import http.server, json, os, subprocess, sys, threading
PEERD, BUNDLE = sys.argv[1:3]; IP = sys.argv[3] if len(sys.argv) > 3 else '127.0.0.1'
CALLS = os.environ.get('KIND') == 'calls'
TRIALS = [dict(way=w, version=0, task=t, count=c, bytes=b, every=0) for w in ('out', 'in') for t, c, b in (('ping', 5, 0), ('echo', 5, 100000), ('echo', 2, 2000000)) for _ in range(int(os.environ.get('ROUNDS', '1')))] if CALLS else [dict(version=v, task=t, count=c, bytes=b, every=0) for v in (0, 1, 2) for t, c, b in (('ping', 5, 0), ('echo', 5, 100000), ('echo', 2, 2000000))]
PAGE = b'''<!doctype html><meta charset=utf-8><title>Blood WebRTC trials</title><h1>Blood WebRTC trials</h1><pre id=o></pre>
<script type=module>
import '/bundle.js'
const o = document.getElementById('o'), say = x => { o.textContent += x + '\\n' }
const post = (p, x) => fetch(p, { method: 'POST', body: JSON.stringify(x) }).then(r => r.json())
const about = { agent: navigator.userAgent, webtransport: typeof WebTransport }
say(JSON.stringify(about)); await post('/about', about)
for (let i = 0; ; i++) {
  const t = await post('/next', { i })
  if (t.end) { say(t.end); break }
  const called = async () => {
    try { return await post('/dial', { i, addr: await window.wait({ relay: t.peer }) }) } finally { await window.node?.stop() }
  }
  const r = await Promise.race([(t.way === 'in' ? called() : window.run(t)).catch(e => ({ ok: false, error: e.message })), new Promise(f => setTimeout(() => f({ ok: false, error: 'no result in 40 s' }), 40000))])
  say(JSON.stringify({ way: t.way, version: t.version, task: t.task, ...r })); await post('/result', { i, ...r })
}
</script>'''
running = []; results = {}; done = threading.Event()
def stop():
    for p in running: p.terminate()
    for p in running: p.wait()
    running.clear()
def start(*args):
    """Runs a peer and answers with its address."""
    p = subprocess.Popen([PEERD, '--security', 'noise', '--mode', 'listen', '--timeout', '100', *args], stdout=subprocess.PIPE, text=True)
    running.append(p)
    for line in p.stdout:
        e = json.loads(line)
        if e.get('event') == 'listening':
            threading.Thread(target=lambda: [0 for _ in p.stdout], daemon=True).start()
            return e['addr']
    raise RuntimeError('the peer did not start')
def ready(t):
    """Starts what trial `t` needs and answers with the address for the page."""
    stop()
    if not CALLS: return start('--transport', 'webrtc-direct', '--do', 'echo', '--seed', '11' * 32, '--listen', f'/ip4/{IP}/udp/0/webrtc-direct')
    at = start('--do', 'relay', '--seed', 'aa' * 32, '--listen', f'/ip4/{IP}/tcp/0/ws')
    if t['way'] == 'in': return at
    return start('--transport', 'webrtc', '--private', '1', '--do', t['task'], '--seed', '11' * 32, '--relay', at)
def dial(t, to):
    d = subprocess.run([PEERD, '--security', 'noise', '--transport', 'webrtc', '--private', '1', '--mode', 'dial', '--timeout', '30', '--seed', '22' * 32, '--peer', to, '--do', t['task'], '--count', str(t['count']), '--bytes', str(t['bytes'])], capture_output=True, text=True)
    return {'ok': d.returncode == 0, **({} if d.returncode == 0 else {'error': (d.stdout + d.stderr)[-500:]})}
class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *_): pass
    def give(self, kind, body):
        self.send_response(200); self.send_header('content-type', kind); self.send_header('content-length', str(len(body))); self.end_headers(); self.wfile.write(body)
    def do_GET(self):
        if self.path == '/': self.give('text/html', PAGE)
        elif self.path == '/bundle.js': self.give('text/javascript', open(BUNDLE, 'rb').read())
        else: self.send_error(404)
    def do_POST(self):
        got = json.loads(self.rfile.read(int(self.headers['content-length']))); out = {}
        if self.path == '/about': print(json.dumps(got), flush=True)
        elif self.path == '/next':
            i = got['i']
            if i < len(TRIALS): out = dict(TRIALS[i], peer=ready(TRIALS[i]))
            else: out = {'end': f'{sum(r["ok"] for r in results.values())} of {len(TRIALS)}'}
        elif self.path == '/dial': out = dial(TRIALS[got['i']], got['addr'])
        elif self.path == '/result':
            i = got.pop('i'); results[i] = got
            print('ok  ' if got['ok'] else 'FAIL', json.dumps({**TRIALS[i], **got}), flush=True)
        self.give('application/json', json.dumps(out).encode())
        if 'end' in out: print(out['end'], flush=True); done.set()
s = http.server.ThreadingHTTPServer(('127.0.0.1', int(os.environ.get('PORT', '0'))), H)
threading.Thread(target=s.serve_forever, daemon=True).start()
print(f'open http://127.0.0.1:{s.server_port}/', flush=True)
finished = done.wait(float(os.environ.get('WAIT', '240')))
stop()
sys.exit(0 if finished and all(r['ok'] for r in results.values()) else 1)
