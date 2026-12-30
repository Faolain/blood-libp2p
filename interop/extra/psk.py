import subprocess,json,os
R=os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))),'peers'); env=dict(os.environ,NODE_ENV='production',BLOOD_PEER=os.environ['BLOOD_PEER'])
A,B='11'*32,'22'*32
def go(l,d,kl,kd,tr):
    def start(i,seed,*x): return subprocess.Popen(['sh',f'{R}/{i}/peer.sh','--do','ping','--transport',tr,'--security','noise','--seed',seed*32,'--timeout','8',*x],stdout=subprocess.PIPE,stderr=subprocess.PIPE,text=True,env=env)
    L=start(l,'01','--mode','listen',*(['--psk',kl] if kl else [])); a=None
    for line in L.stdout:
        e=json.loads(line)
        if e['event']=='listening': a=e['addr']; break
        if e['event']=='error': break
    if not a: L.kill(); return 'listener: '+line[:200]
    D=start(d,'02','--mode','dial','--peer',a,*(['--psk',kd] if kd else [])); out,_=D.communicate(); L.terminate(); L.communicate()
    last=json.loads(out.splitlines()[-1]) if out.strip() else {'event':'nothing'}
    return 'ok' if last['event']=='done' else 'refused: '+last.get('stage','')+' '+last.get('message','')[:90]
for tr in ('tcp','ws'):
  for l,d in [(x,'blood') for x in ('go','rust','js','blood')]+[('blood',x) for x in ('go','rust','js')]:
    r=[go(l,d,A,A,tr),go(l,d,A,B,tr),go(l,d,A,None,tr)]
    good=r[0]=='ok' and r[1]!='ok' and r[2]!='ok'
    print('PASS' if good else 'LOOK',tr,d,'->',l,'' if good else r,flush=True)
