"""front.py IP:PORT CERT KEY UPSTREAM_IP:PORT [tls]: ends TLS before the broker, as in front of the real one, or before the CA.

FRONT_MODE, or else what the file `CERT.mode` says, decides about each new connection, so that trials can have it misbehave: `ok` or nothing passes everything on, `502`,
`garbage`, `redirect` (to HOST in FRONT_ELSEWHERE), `endless` and `hang` answer that way, and `cut` hangs up in the middle of the real answer."""
import os, select, socket, ssl, sys, threading, time

at, cert, key, upstream = sys.argv[1:5]
HTTP = ssl.create_default_context(ssl.Purpose.CLIENT_AUTH); HTTP.load_cert_chain(cert, key)
LOOSE = ssl.create_default_context(); LOOSE.check_hostname = False; LOOSE.verify_mode = ssl.CERT_NONE

def place(text): ip, port = text.rsplit(':', 1); return ip, int(port)

def mode():
    if os.environ.get('FRONT_MODE'): return os.environ['FRONT_MODE']
    try: return open(cert + '.mode').read().strip() or 'ok'
    except FileNotFoundError: return 'ok'

def misbehave(c, how):
    print('<', c.recv(65536).split(b'\r\n')[0].decode(errors='replace'), flush=True)
    if how == '502': c.sendall(b'HTTP/1.1 502 Bad Gateway\r\nContent-Length: 3\r\nConnection: close\r\n\r\nno\n')
    elif how == 'garbage': c.sendall(os.urandom(5000))
    elif how == 'redirect': c.sendall(f'HTTP/1.1 302 Found\r\nLocation: https://{os.environ["FRONT_ELSEWHERE"]}/\r\nContent-Length: 0\r\nConnection: close\r\n\r\n'.encode())
    elif how == 'hang': time.sleep(300)
    elif how == 'endless':
        c.sendall(b'HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n{"a":"')
        while True: c.sendall(b'a' * 65536)

def ready(s): return isinstance(s, ssl.SSLSocket) and s.pending() > 0

def join(c, u, limit=None):
    """Copies both ways until one side ends, from one thread, since Python's TLS sockets aren't made for two."""
    heard = set()
    while limit is None or limit > 0:
        now = [s for s in (c, u) if ready(s)] or select.select([c, u], [], [], 300)[0]
        if not now: return
        for s in now:
            try: d = s.recv(65536 if s is c or limit is None else limit)
            except ssl.SSLWantReadError: continue
            if not d: return
            if s not in heard: print('<' if s is c else '>', d.split(b'\r\n')[0].decode(errors='replace'), flush=True); heard.add(s)
            (u if s is c else c).sendall(d)
            if s is u and limit is not None: limit -= len(d)

def serve(raw):
    ends = [raw]
    try:
        raw.settimeout(300); c = HTTP.wrap_socket(raw, server_side=True); ends.append(c); how = mode()
        if how not in ('ok', 'cut'): return misbehave(c, how)
        u = socket.create_connection(place(upstream), 10)
        if sys.argv[5:] == ['tls']: u = LOOSE.wrap_socket(u, server_hostname='upstream')
        ends.append(u)
        join(c, u, 40 if how == 'cut' else None)
    except OSError as e: print('failed:', repr(e), flush=True)
    finally:
        for s in ends: s.close()

l = socket.socket(); l.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1); l.bind(place(at)); l.listen(64)
print('ready', flush=True)
while True: threading.Thread(target=serve, args=(l.accept()[0],), daemon=True).start()
