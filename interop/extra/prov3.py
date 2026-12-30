import subprocess,json,os,collections,re
R=os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))),'peers'); env=dict(os.environ,NODE_ENV='production',BLOOD_PEER=os.environ['BLOOD_PEER'])
def start(i,seed,*x,err=subprocess.DEVNULL,**e): return subprocess.Popen(['sh',f'{R}/{i}/peer.sh','--transport','quic','--security','noise','--seed',seed*32,'--timeout','12',*x],stdout=subprocess.PIPE,stderr=err,text=True,env=env|e)
shown=collections.Counter()
for d in ('blood',):
  for n in range(40):
    f=open('/tmp/jsdbg.txt','w+'); L=start('js','01','--mode','listen','--do','kad',err=f,DEBUG='libp2p*,libp2p*:trace'); 
    for line in L.stdout:
        e=json.loads(line)
        if e['event']=='listening': addr=e['addr']; break
    k=f'/interop/q{d}{n}'
    o1,_=start(d,'02','--mode','dial','--do','kad-provide','--key',k,'--peer',addr).communicate()
    o,_=start('blood','03','--mode','dial','--do','kad-find','--key',k,'--peer',addr).communicate()
    L.terminate(); L.communicate(); f.seek(0); t=re.sub(r'\x1b\[[0-9;]*m','',f.read())
    r=(d,('provide failed' if '"done"' not in o1 else 'ok' if '"done"' in o else 'lost'),'stored' if 'asked us' in t else 'never handled')
    shown[r]+=1
    if shown[r]==1 and (r[1]!='ok' or d=='blood'):
        ls=t.splitlines(); ids=[m.group(1) for x in ls if (m:=re.search(r'stream:(\d+:\d+:inbound).*read "/interop/kad',x))]
        print('=====',r,ids[:2],[l[:200] for l in o1.splitlines()[-2:]]); conn=ids[0].split(':')[0] if ids else '?'
        out=[x[11:260] for x in ls if len(ids)>1 and (ids[1] in x or 'connection:'+conn in x) and not re.search('append|send queue|drain|pausing|multistream',x)]
        print('\n'.join(out[-25:] if r[1]!='ok' else out[-25:]))
for k,v in shown.items(): print(k,v)
