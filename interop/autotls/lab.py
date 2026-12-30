"""A broker and an authority of our own, for trials.py. Runs as root in the VM.

Everything is in one network namespace that has only a loopback device, so nothing can get to the real broker or a real
authority, whatever a program tries. The addresses are public ones, since the broker's clients ask for nothing with others.

    11.0.0.2  Pebble behind front.py, as ca.DOMAIN         11.0.0.4  p2p-forge's DNS
    11.0.0.3  p2p-forge's API behind front.py, as registration.DOMAIN   11.0.0.10-  the nodes

AT_HOME is where the programs are. AT_LAB names the namespace, so that several labs can run side by side."""
import json, os, re, shutil, signal, subprocess, sys, threading, time

H = os.environ.get('AT_HOME', '/srv/interop/autotls'); HERE = os.path.dirname(os.path.abspath(__file__))
NS = os.environ.get('AT_LAB', 'at-lab'); D = 'autotls.test'; RUN = f'{H}/run-{NS}'
NEAR = os.environ.get('NEAR', HERE + '/../peers')
WHERE = f'https://ca.{D}/dir,https://registration.{D},{D}'
ALL = []

def sh(line, check=True): return subprocess.run(line, shell=True, check=check, capture_output=True, text=True)
def inside(env=''): return ['ip', 'netns', 'exec', NS, 'setpriv', '--reuid=peer', '--regid=peer', '--init-groups', '--', 'env', '-i', f'HOME={RUN}/home', 'PATH=/opt/node/bin:/usr/local/go/bin:/usr/bin:/bin', *env.split()]

class Proc:
    """A program in the namespace, and the lines that it prints."""
    def __init__(self, name, args, env='', cwd=None):
        self.name = name; self.lines = []; self.log = open(f'{RUN}/{name}.log', 'a'); self.begun = time.time()
        self.p = subprocess.Popen(inside(env) + args, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, errors='replace', cwd=cwd or RUN)
        ALL.append(self); threading.Thread(target=self.read, daemon=True).start()
    def read(self):
        for line in self.p.stdout: self.lines.append((time.time(), line.strip())); self.log.write(f'{time.time() - self.begun:8.2f} {line}'); self.log.flush()
    def events(self, name=None):
        out = []
        for t, line in list(self.lines):
            try: e = json.loads(line)
            except ValueError: continue
            if isinstance(e, dict) and (name is None or e.get('event') == name): out.append((round(t - self.begun, 1), e))
        return out
    def wait(self, name, secs, nth=1):
        """The nth such event, with its time since the start, or None."""
        end = time.time() + secs
        while time.time() < end:
            found = self.events(name)
            if len(found) >= nth: return found[nth - 1]
            if self.p.poll() is not None: time.sleep(0.2); found = self.events(name); return found[nth - 1] if len(found) >= nth else None
            time.sleep(0.05)
    def text(self): return '\n'.join(line for _, line in list(self.lines))
    def end(self, how=signal.SIGTERM):
        if self.p.poll() is None:
            # `ip netns exec` and `setpriv` become the program itself, so this is its process.
            self.p.send_signal(how)
            try: self.p.wait(5)
            except subprocess.TimeoutExpired: self.p.kill(); self.p.wait()

def until(want, secs):
    end = time.time() + secs
    while time.time() < end:
        if want(): return True
        time.sleep(0.1)
    return False

# The servers

def authority(who):
    sh(f'cd {RUN} && openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -keyout {who}.key -out {who}.pem -days 30 -subj "/CN=Lab {who}" -addext keyUsage=critical,keyCertSign')

def leaf(who, by, name):
    open(f'{RUN}/{who}.ext', 'w').write(f'subjectAltName=DNS:{name}\nextendedKeyUsage=serverAuth\nbasicConstraints=critical,CA:FALSE\n')
    sh(f'cd {RUN} && openssl req -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -keyout {who}.key -out {who}.csr -subj /CN={name} && openssl x509 -req -in {who}.csr -CA {by}.pem -CAkey {by}.key -CAcreateserial -days 10 -extfile {who}.ext -out {who}.pem')

ZONE = f'''$TTL 60
$ORIGIN {D}.
@ IN SOA ns.{D}. nobody.{D}. ( 1 86400 2400 604800 60 )
@ IN NS ns.{D}.
ns IN A 11.0.0.4
ca IN A 11.0.0.2
registration IN A 11.0.0.3
'''
CORE = f'''{D} {{
  bind 11.0.0.4
  log
  errors
  any
  ipparser {D}
  file {RUN}/zones/{D} {D}
  acme {D} {{
    registration-domain registration.{D} listen-address=11.0.0.3:8080 external-tls=true
    database-type badger {RUN}/badger
  }}
}}
'''

class Lab:
    def __init__(self, life=7776000):
        remove(); shutil.rmtree(RUN, ignore_errors=True); os.makedirs(f'{RUN}/home/.pki/nssdb'); os.makedirs(f'/etc/netns/{NS}', exist_ok=True)
        open(f'/etc/netns/{NS}/resolv.conf', 'w').write('nameserver 11.0.0.4\n')
        sh(f'ip netns add {NS} && ip -n {NS} link set lo up && ip netns exec {NS} sysctl -qw net.ipv4.ip_unprivileged_port_start=0')
        for i in range(2, 60): sh(f'ip -n {NS} addr add 11.0.0.{i}/32 dev lo')
        if sh(f'ip -n {NS} route show table all | grep -v "dev lo"', check=False).stdout.strip(): raise RuntimeError('there is a way out')
        for who in ('web', 'stranger'): authority(who)
        leaf('ca', 'web', f'ca.{D}'); leaf('reg', 'web', f'registration.{D}')
        os.makedirs(f'{RUN}/zones'); open(f'{RUN}/zones/{D}', 'w').write(ZONE); open(f'{RUN}/Corefile', 'w').write(CORE)
        json.dump({'pebble': {'listenAddress': '11.0.0.2:14000', 'managementListenAddress': '11.0.0.2:15000', 'certificate': f'{RUN}/ca.pem', 'privateKey': f'{RUN}/ca.key',
            'httpPort': 80, 'tlsPort': 443, 'ocspResponderURL': '', 'externalAccountBindingRequired': False, 'retryAfter': {'authz': 1, 'order': 1}, 'keyAlgorithm': 'ecdsa',
            'profiles': {'default': {'description': 'lab', 'validityPeriod': life}}}}, open(f'{RUN}/pebble.json', 'w'))
        leaf('foreign', 'stranger', f'registration.{D}'); sh(f'openssl x509 -in {RUN}/stranger.pem -outform der -out {RUN}/stranger.der')
        sh(f'chown -R peer:peer {RUN}')
        self.forge(); self.pebble(); self.ca(); self.reg()
        sh(f'ip netns exec {NS} curl -sk https://11.0.0.2:15000/roots/0 > {RUN}/issuer.pem && openssl x509 -in {RUN}/issuer.pem -outform der -out {RUN}/issuer.der && chmod a+r {RUN}/issuer.*')
        cu = f'LD_LIBRARY_PATH= {H}/nss/usr/bin/certutil'
        sh(f'{cu} -d sql:{RUN}/home/.pki/nssdb -N --empty-password && {cu} -d sql:{RUN}/home/.pki/nssdb -A -t C,, -n lab -i {RUN}/issuer.pem && chown -R peer:peer {RUN}/home')
        # They ask for the secure address too, so they need the authority: go takes back an address that nobody can confirm.
        self.helpers = [Proc(f'helper{i}', [f'{H}/bin/peerd', '--mode', 'listen', '--do', 'autonat', '--seed', f'{i:02x}' * 32, '--listen', f'/ip4/11.0.0.{50 + i}/tcp/4001', '--tls-ca', f'{RUN}/issuer.pem', '--timeout', '3600']) for i in (1, 2)]
        self.helpers += [Proc(f'helper{i}', [f'{H}/bin/autotls-go', '-listen', f'/ip4/11.0.0.{50 + i}/tcp/4001', '-ca', f'{RUN}/issuer.pem', '-secs', '3600']) for i in (3, 4)]
        found = [h.wait('listening', 15) for h in self.helpers]
        self.peers = ','.join(f[1].get('addr') or f[1]['addrs'][0] for f in found)
    def more_helpers(self, many):
        """Addresses of further nodes to ask with AutoNAT. go's stop answering at times, and all answer only so often a minute."""
        all = [Proc(f'more{i}', [f'{H}/bin/peerd', '--mode', 'listen', '--do', 'autonat', '--seed', f'{200 + i:02x}' * 32, '--listen', f'/ip4/11.0.0.{40 + i}/tcp/4001', '--timeout', '3600']) for i in range(many)]
        return [h.wait('listening', 15)[1]['addr'] for h in all]
    def forge(self):
        self.dns = Proc('forge', [f'{H}/bin/p2p-forge', '-conf', f'{RUN}/Corefile']); time.sleep(1.5)
        if self.dns.p.poll() is not None: raise RuntimeError(self.dns.text())
    def pebble(self, env='PEBBLE_VA_NOSLEEP=1'):
        self.pb = Proc('pebble', [f'{H}/bin/pebble', '-config', f'{RUN}/pebble.json', '-dnsserver', '11.0.0.4:53'], env); time.sleep(1)
        if self.pb.p.poll() is not None: raise RuntimeError(self.pb.text())
    def front(self, name, ip, upstream, *more, port=443, mode=''):
        p = Proc(f'front-{name}{mode}', ['python3', f'{HERE}/front.py', f'{ip}:{port}', f'{RUN}/{name}.pem', f'{RUN}/{name}.key', upstream, *more], f'FRONT_ELSEWHERE=registration.{D} FRONT_MODE={mode}')
        until(lambda: 'ready' in p.text(), 10); return p
    def ca(self): self.ca_front = self.front('ca', '11.0.0.2', '11.0.0.2:14000', 'tls')
    def reg(self): self.reg_front = self.front('reg', '11.0.0.3', '11.0.0.3:8080')
    def blood(self, name, last, *more, seed=None, where=WHERE, ca='web', secs=600, listen=None, peers=None, saved=True):
        ip = f'11.0.0.{last}'
        return Proc(name, [f'{H}/bin/peerd', '--mode', 'listen', '--seed', seed or f'{last:02x}' * 32, '--listen', listen or f'/ip4/{ip}/tcp/4001,/ip4/{ip}/tcp/4002/tls/ws', '--autotls', where,
            '--tls-ca', f'{RUN}/{ca}.pem', '--peer', self.peers if peers is None else peers, '--timeout', str(secs), *(['--autotls-file', f'{RUN}/{name}.saved'] if saved else []), *more])
    def go(self, name, last, *more, secs=600):
        ip = f'11.0.0.{last}'
        return Proc(name, [f'{H}/bin/autotls-go', '-listen', f'/ip4/{ip}/tcp/4001,/ip4/{ip}/tcp/4002/tls/sni/*.{D}/ws', '-forge', WHERE, '-ca', f'{RUN}/web.pem', '-store', f'{RUN}/{name}-certs', '-peer', self.peers, '-secs', str(secs), *more], f'SSL_CERT_FILE={RUN}/web.pem')
    def js(self, name, last, *more, secs=600):
        ip = f'11.0.0.{last}'
        return Proc(name, ['node', f'{HERE}/peers/js/autotls.js', f'/ip4/{ip}/tcp/4001,/ip4/{ip}/tcp/4002/ws', WHERE, str(secs), *more], f'NODE_EXTRA_CA_CERTS={RUN}/web.pem DEBUG=libp2p:auto-tls*')

def dial(who, addr, ca='issuer'):
    """How `who` gets on with an address when it trusts only `ca`. All of them check the name."""
    if who == 'blood': args, env = [f'{H}/bin/peerd', '--mode', 'dial', '--do', 'ping', '--count', '1', '--transport', 'wss', '--peer', addr, '--tls-ca', f'{RUN}/{ca}.pem', '--seed', 'ee' * 32, '--timeout', '12'], ''
    elif who == 'go': args, env = [f'{NEAR}/go/bin/near', '-dial', addr, '-ca', f'{RUN}/{ca}.pem'], ''
    elif who == 'js': args, env = ['node', f'{NEAR}/js/near.js', '-dial', addr], f'NODE_EXTRA_CA_CERTS={RUN}/{ca}.pem'
    elif who == 'rust':
        args, env = [f'{NEAR}/rust/target/release/near', '-dial', addr, '-ca', f'{RUN}/{ca}.der'], ''
    else: args, env = ['node', f'{HERE}/peers/js/drive.js', addr], ''
    r = subprocess.run(inside(env) + args, capture_output=True, text=True, timeout=60, cwd=RUN)
    for line in reversed(r.stdout.splitlines()):
        if '"ping"' in line: return 'ok'
        if '"error"' in line: e = json.loads(line); return 'no: ' + re.sub(r'k[0-9a-z]{50,}', 'ID', ' '.join(str(e[k]) for k in ('message', 'error', 'console') if k in e)).replace('\n', ' ')[:300]
    return 'no: ' + (r.stdout + r.stderr)[-260:]

def label(peer):
    """A peer ID in base 36, as it is in names."""
    n = 0; out = ''
    for c in peer: n = n * 58 + '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'.index(c)
    n = int.from_bytes(b'\x01\x72' + n.to_bytes(38, 'big'), 'big')
    while n: n, r = divmod(n, 36); out = '0123456789abcdefghijklmnopqrstuvwxyz'[r] + out
    return 'k' + out

def wss(addrs): return [a for a in addrs if D in a]
def served(ip, port=4002, name=None):
    """The serial number and the end of the certificate that a listener shows, or nothing."""
    r = sh(f'echo | ip netns exec {NS} timeout 5 openssl s_client -connect {ip}:{port} {"-servername " + name if name else ""} 2>/dev/null | openssl x509 -noout -serial -enddate', check=False).stdout
    return ' '.join(r.split())
def remove():
    for p in ALL: p.end()
    ALL.clear(); sh(f'ip netns del {NS}', check=False); sh(f'rm -f /etc/netns/{NS}/resolv.conf; rmdir /etc/netns/{NS}', check=False)
def say(*a): print(*a, flush=True)
