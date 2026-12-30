"""conn.py ROUNDS DIALER>LISTENER...: new WebRTC Direct connections per second, 100 one after another. Runs in the VM.
`old` and `new` are two builds of peerd; NEW names the second."""
import json,os,subprocess,sys,statistics as st,threading
T='/srv/interop/webrtc/turn/site/peers'; E=dict(os.environ,NODE_ENV='production'); W=['--transport','webrtc-direct','--security','noise']
C={'old':['/srv/interop/webrtc/redial/bin/new/relay']+W,'new':[os.environ['NEW']]+W,'go':[T+'/go/peer'],'rust':[T+'/rust/target/release/peer'],'js':['/opt/node/bin/node',T+'/js/peer.js']}
R=int(sys.argv[1]); P=[x.split('>') for x in sys.argv[2:]]; out={}
def one(d,l):
    p=subprocess.Popen(['taskset','-c','0,1,2']+C[l]+['--mode','listen','--do','perf','--seed','01'*32,'--timeout','60','--listen','/ip4/127.0.0.1/udp/0/webrtc-direct'],stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,text=True,env=E)
    try:
        for x in p.stdout:
            if '"listening"' in x and 'certhash' in x: at=json.loads(x)['addr'];break
        threading.Thread(target=lambda:[0 for _ in p.stdout],daemon=True).start()
        r=subprocess.run(['taskset','-c','3,4,5']+C[d]+['--mode','dial','--do','perf','--bench','connect','--count','100','--seed','02'*32,'--timeout','40','--peer',at],capture_output=True,text=True,env=E)
        for x in r.stdout.splitlines():
            if '"event":"perf"' in x.replace(' ',''):
                e=json.loads(x); return e['ops']/e['seconds'],e['latency_us']['median']/1000,e['latency_us']['p99']/1000,e.get('failed',0)
        return (r.stdout+r.stderr)[-200:]
    finally: p.kill(); p.wait()
print('load',os.getloadavg()[0])
for i in range(R):
    for k in range(len(P)):
        d,l=P[(k+i)%len(P)]; out.setdefault(d+'>'+l,[]).append(one(d,l))
for k,v in out.items():
    g=[x for x in v if not isinstance(x,str)]; b=[x for x in v if isinstance(x,str)]
    if g: print(f'{k:10} {st.median(x[0] for x in g):6.1f}/s ({min(x[0] for x in g):.1f} to {max(x[0] for x in g):.1f})  median {st.median(x[1] for x in g):.1f} ms  p99 {st.median(x[2] for x in g):.1f} ms  failed {sum(x[3] for x in g)}  runs {len(g)}/{len(v)}',b[:1])
    else: print(k,'none',b[:1])
