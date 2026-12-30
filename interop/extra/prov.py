import subprocess,json,os,collections
from concurrent.futures import ThreadPoolExecutor
R=os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))),'peers'); env=dict(os.environ,NODE_ENV='production',BLOOD_PEER=os.environ['BLOOD_PEER'])
def start(i,seed,*x): return subprocess.Popen(['sh',f'{R}/{i}/peer.sh','--transport',T,'--security','noise','--seed',seed*32,'--timeout','12',*x],stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,text=True,env=env)
def one(a):
    l,d,g,n=a; L=start(l,'01','--mode','listen','--do','kad'); addr=None
    for line in L.stdout:
        e=json.loads(line)
        if e['event']=='listening': addr=e['addr']; break
    k=f'/interop/p{l}{d}{g}{n}'
    o1,_=start(d,'02','--mode','dial','--do','kad-provide','--key',k,'--peer',addr).communicate()
    o2,_=start(g,'03','--mode','dial','--do','kad-find','--key',k,'--peer',addr).communicate()
    L.terminate(); L.communicate()
    if '"done"' not in o1: return (l,d,g,'provide failed')
    return (l,d,g,'ok' if '"done"' in o2 else 'lost')
for T in ('quic','tcp'):
    jobs=[('js',d,'blood',n) for d in ('blood','go','rust') for n in range(25)]+[(l,'blood','blood',n) for l in ('go','rust','blood') for n in range(25)]
    with ThreadPoolExecutor(3) as ex: c=collections.Counter(ex.map(one,jobs))
    for k,v in sorted(c.items()): print(T,'listener %s, provider %s, finder %s: %s'%k,v,flush=True)
