import subprocess,json,os,collections
from concurrent.futures import ThreadPoolExecutor
R=os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))),'peers'); env=dict(os.environ,NODE_ENV='production')
def start(i,seed,*x): return subprocess.Popen(['sh',f'{R}/{i}/peer.sh','--transport','quic','--security','noise','--seed',seed*32,'--timeout','12',*x],stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,text=True,env=env)
def one(a):
    g,n=a; L=start('js','01','--mode','listen','--do','kad'); addr=None
    for line in L.stdout:
        e=json.loads(line)
        if e['event']=='listening': addr=e['addr']; break
    k=f'/interop/q{g}{n}'
    o1,_=start('rust','02','--mode','dial','--do','kad-provide','--key',k,'--peer',addr).communicate()
    res=[]
    for f,s in ((g,'03'),('go','04')):   # the finder, then go asks the same listener
        o,_=start(f,s,'--mode','dial','--do','kad-find','--key',k,'--peer',addr).communicate()
        res.append('ok' if '"done"' in o else 'lost')
    L.terminate(); L.communicate()
    return (g,'provide failed' if '"done"' not in o1 else res[0],'then go '+res[1])
with ThreadPoolExecutor(6) as ex: c=collections.Counter(ex.map(one,[(g,n) for n in range(75) for g in ('blood','go','js','rust')]))
for k,v in sorted(c.items()): print(v,*k)
