import json,subprocess,signal,sys,time,threading,concurrent.futures as cf
R='/srv/interop/webrtc'; H=R+'/ping'
C={'blood':[H+'/peer-new'],'go':[R+'/peers/go/peer'],'rust':[R+'/peers/rust/target/release/peer']}
def one(k):
    d,l=k
    p=subprocess.Popen(C[l]+['--mode','listen','--seed','11'*32,'--timeout','60','--listen','/ip4/127.0.0.1/udp/0/webrtc-direct'],stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,text=True)
    at=''
    for x in p.stdout:
        if '"listening"' in x and 'certhash' in x: at=json.loads(x)['addr'];break
    threading.Thread(target=p.stdout.read,daemon=True).start()
    t=time.time()
    try:
        r=subprocess.run(C[d]+['--mode','dial','--seed','22'*32,'--timeout','30','--peer',at,'--do','ping','--count','5'],capture_output=True,text=True,timeout=45)
        rc,o=r.returncode,r.stdout+r.stderr
    except subprocess.TimeoutExpired: rc,o=124,'timeout'
    t=time.time()-t
    p.send_signal(signal.SIGTERM)
    try: p.wait(8)
    except subprocess.TimeoutExpired: p.kill()
    return k,rc==0,'channel' if 'channel opening' in o else o[-200:],t
P=[('blood','blood'),('go','blood'),('blood','go'),('go','go'),('rust','blood'),('rust','go'),('rust','rust')]
n=int(sys.argv[1]); s={k:[0,0,[],[]] for k in P}; b=time.time()
with cf.ThreadPoolExecutor(4) as ex:
    for k,ok,w,t in ex.map(one,P*n):
        v=s[k]; v[0]+=ok; v[1]+=1; v[3].append(t)
        if not ok: v[2].append(w)
for k,(g,m,w,t) in s.items():
    t.sort(); print(f'{k[0]:5} -> {k[1]:5} ok {g}/{m}  median {t[m//2]:.2f}s  max {t[-1]:.2f}s  over 3s {sum(x>3 for x in t)}',w[:8])
print('total s',round(time.time()-b))
