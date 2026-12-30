"""trials.py BROWSER...: every task in each browser against a listening Blood peer."""
import json, os, re, subprocess, sys
H = os.path.dirname(os.path.abspath(__file__)); R = os.path.dirname(os.path.dirname(H))
env = dict(os.environ, PATH='/opt/node/bin:' + os.environ['PATH'], PLAYWRIGHT_BROWSERS_PATH=R + '/browsers')
# Firefox dials no loopback address, so it gets the machine's own.
OWN = subprocess.run("ip -4 route get 1.1.1.1 | grep -o 'src [0-9.]*' | cut -d' ' -f2", shell=True, capture_output=True, text=True).stdout.strip()
def listener(secs, ip='127.0.0.1'):
    p = subprocess.Popen([R + '/bin/peer', '--mode', 'listen', '--seed', '11' * 32, '--timeout', str(secs), '--listen', f'/ip4/{ip}/udp/0/webrtc-direct'], stdout=subprocess.PIPE, text=True)
    return p, json.loads(p.stdout.readline())['addr']
if __name__ == '__main__':
    good = total = 0
    for b in sys.argv[1:]:
        for mode, versions in (('plain', '012'), ('nomangle', '02')) if b in ('chromium', 'chrome') else (('plain', '012'),):
            for v in versions:
                for task in (['ping', '5'], ['echo', '5', '100000'], ['slow-echo', '1', '100000'], ['echo', '2', '2000000']):
                    p, addr = listener(100, OWN if b == 'firefox' else '127.0.0.1')
                    d = subprocess.run(['node', H + '/drive.js', b, mode, addr] + task + ['0'] * (3 - len(task)) + ['0', v], capture_output=True, text=True, env=env)
                    p.terminate(); said = p.stdout.read()
                    total += 1; good += d.returncode == 0
                    print('ok  ' if d.returncode == 0 else 'FAIL', d.stdout.strip() or d.stderr[-600:], '| DTLS ' + ', '.join(re.findall('"dtls":"(.*?)"', said)), '' if d.returncode == 0 else '|| listener: ' + said[-500:], flush=True)
    print(good, 'of', total)
