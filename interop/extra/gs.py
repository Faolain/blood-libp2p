import subprocess,json,os,time
R=os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))),'peers')
env=dict(os.environ,NODE_ENV='production',BLOOD_PEER=os.environ['BLOOD_PEER'],GOLOG_LOG_LEVEL='error,pubsub=debug,basichost=debug,net/identify=debug',GOLOG_LOG_FMT='nocolor')
ok=bad=0; shown=False
for t in range(12):
    def start(impl,seed,name,*x):
        return subprocess.Popen(['sh',f'{R}/{impl}/peer.sh','--do','perf','--transport','tcp','--security','noise','--seed',seed*32,'--timeout','6',*x],stdout=subprocess.PIPE,stderr=open(f'/tmp/gs.{name}.err','w'),text=True,env=env)
    L=start('blood','01','l','--mode','listen','--timeout','12')
    for line in L.stdout:
        e=json.loads(line)
        if e['event']=='listening': a=e['addr']; break
    D=start('go','02','d','--mode','dial','--peer',a,'--bench','gossip','--count','800','--bytes','256')
    out,_=D.communicate(); L.terminate(); lo,_=L.communicate()
    last=out.splitlines()[-1]
    if 'error' in last:
        bad+=1
        if not shown:
            shown=True; print(last[:200]); print('LISTENER',lo[:1500]); x=open('/tmp/gs.d.err').read().splitlines(); print(len(x)); print('\n'.join(l[:330] for l in x[:45]))
    else: ok+=1
print('ok',ok,'bad',bad)
