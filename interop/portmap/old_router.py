"""old_router.py: a made-up router of the older kind, for home.py: UPnP version 1 alone, mappings without an end only, control
addresses relative to a URLBase, answers in chunks, and names in Latin-1. It opens real ports with nft in its namespace."""
import re, socket, struct, subprocess, sys, threading
OWN, PORT, WAN = '192.168.7.1', 49152, sys.argv[1]
KIND = 'urn:schemas-upnp-org:service:WANPPPConnection:1'
table = {}  # (protocol, port outside) -> (client, port, name)
DOC = f'''<?xml version="1.0" encoding="ISO-8859-1"?>\n<!-- made in a hurry -->
<root xmlns="urn:schemas-upnp-org:device-1-0"><URLBase>http://{OWN}:{PORT}/up</URLBase><device>
<deviceType>urn:schemas-upnp-org:device:InternetGatewayDevice:1</deviceType><friendlyName>Caf\xe9 &amp; Router</friendlyName><deviceList><device>
<deviceType>urn:schemas-upnp-org:device:WANDevice:1</deviceType><deviceList><device><deviceType>urn:schemas-upnp-org:device:WANConnectionDevice:1</deviceType>
<serviceList><service><serviceType>{KIND}</serviceType><serviceId>x</serviceId><controlURL>ctl/ppp</controlURL></service></serviceList>
</device></deviceList></device></deviceList></device></root>'''
def apply():
    rules = 'flush chain inet filter prerouting_miniupnpd\nflush chain inet filter miniupnpd\n'
    for (p, out), (c, i, _) in table.items():
        rules += f'add rule inet filter prerouting_miniupnpd {p.lower()} dport {out} dnat ip to {c}:{i}\nadd rule inet filter miniupnpd ip daddr {c} {p.lower()} dport {i} accept\n'
    subprocess.run(['nft', '-f', '-'], input=rules, text=True, check=True)
def act(action, body):
    def arg(name): return (re.search(f'<{name}[^>]*>([^<]*)<', body) or [0, ''])[1]
    key = (arg('NewProtocol'), arg('NewExternalPort'))
    if action == 'GetExternalIPAddress': return f'<NewExternalIPAddress>{WAN}</NewExternalIPAddress>'
    if action == 'GetSpecificPortMappingEntry':
        if key not in table: return 714
        c, i, name = table[key]
        return f'<NewInternalPort>{i}</NewInternalPort><NewInternalClient>{c}</NewInternalClient><NewEnabled>1</NewEnabled><NewPortMappingDescription>{name}</NewPortMappingDescription><NewLeaseDuration>0</NewLeaseDuration>'
    if action == 'AddPortMapping':
        if arg('NewLeaseDuration') != '0': return 725
        if key in table and table[key][0] != arg('NewInternalClient'): return 718
        table[key] = (arg('NewInternalClient'), arg('NewInternalPort'), arg('NewPortMappingDescription')); apply(); return ''
    if action == 'DeletePortMapping':
        if key not in table: return 714
        del table[key]; apply(); return ''
    return 401
def serve(c):
    c.settimeout(5); raw = b''
    try:
        while b'\r\n\r\n' not in raw: raw += c.recv(4096)
        head, body = raw.split(b'\r\n\r\n', 1); size = int((re.search(rb'(?i)content-length: *(\d+)', head) or [0, 0])[1])
        while len(body) < size: body += c.recv(4096)
        head = head.decode(); status = '200 OK'
        if head.startswith('GET'): answer = DOC
        else:
            action = re.search(r'(?i)soapaction: *"[^"#]*#(\w+)"', head)[1]; got = act(action, body.decode())
            print(action, got if isinstance(got, int) else 'ok', flush=True)
            if isinstance(got, int):
                status = '500 Internal Server Error'
                answer = f'<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body><s:Fault><detail><UPnPError xmlns="urn:schemas-upnp-org:control-1-0"><errorCode>{got}</errorCode></UPnPError></detail></s:Fault></s:Body></s:Envelope>'
            else: answer = f'<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body><u:{action}Response xmlns:u="{KIND}">{got}</u:{action}Response></s:Body></s:Envelope>'
        out = answer.encode('latin-1'); c.sendall(f'HTTP/1.1 {status}\r\nTransfer-Encoding: chunked\r\nContent-Type: text/xml\r\n\r\n'.encode())
        for i in range(0, len(out), 100): part = out[i:i + 100]; c.sendall(b'%x\r\n%s\r\n' % (len(part), part))
        c.sendall(b'0\r\n\r\n')
    except (OSError, TypeError): pass
    finally: c.close()
def web():
    s = socket.socket(); s.setsockopt(1, 2, 1); s.bind((OWN, PORT)); s.listen(50)
    while True: threading.Thread(target=serve, args=(s.accept()[0],), daemon=True).start()
threading.Thread(target=web, daemon=True).start()
u = socket.socket(2, 2); u.setsockopt(1, 2, 1); u.bind(('', 1900)); u.setsockopt(0, 35, socket.inet_aton('239.255.255.250') + socket.inet_aton(OWN))
print('ready', flush=True)
while True:
    d, a = u.recvfrom(2000)
    if b'InternetGatewayDevice:1' in d or b'ssdp:all' in d or b'rootdevice' in d: u.sendto(f'HTTP/1.1 200 OK\r\nCACHE-CONTROL: max-age=1800\r\nEXT:\r\nST: urn:schemas-upnp-org:device:InternetGatewayDevice:1\r\nUSN: uuid:1::urn:schemas-upnp-org:device:InternetGatewayDevice:1\r\nLocation:http://{OWN}:{PORT}/gate.xml\r\n\r\n'.encode(), a)
