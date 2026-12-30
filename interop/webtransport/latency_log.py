import sys,re
# per 50 ms: cwnd, inflight max, lost, spurious etc
rows={}
t0=None
for l in open(sys.argv[1],errors='replace'):
    m=re.match(r"I(\d+) \S+ (\S+) (.*)",l)
    if not m: continue
    t=int(m[1]); r=rows.setdefault(t//int(sys.argv[2] if len(sys.argv)>2 else 50),dict(cwnd=0,infl=0,lost=0,sent=0,lim=0,ev=[]))
    x=m[3]
    c=re.search(r"cwnd=(\d+)",x)
    if c: r['cwnd']=int(c[1])
    c=re.search(r"bytes_in_flight=(\d+)",x)
    if c: r['infl']=max(r['infl'],int(c[1]))
    if 'cwnd limited' in x: r['lim']+=1
    if 'lost' in x and 'pkn' in x: r['lost']+=1
    if m[2]=='pkt' and x.startswith('tx'): r['sent']+=1
    if m[2] in('cca','ldc') and not re.search('bytes acked|cwnd limited|loss_detection_timer|latest_rtt|loss detection timer|timer canceled',x): 
        if len(r['ev'])<3: r['ev'].append(x[:110])
    if re.search('MAX_DATA|MAX_STREAM_DATA',x) and 'rx' in x: r['ev'].append(re.sub(r'.*(MAX_\w+).*?(max_\w+=\d+).*',r'\1 \2',x)[:60]) if len(r['ev'])<4 else None
for k in sorted(rows): r=rows[k]; print(k*int(sys.argv[2] if len(sys.argv)>2 else 50),'cwnd',r['cwnd'],'infl',r['infl'],'sent',r['sent'],'lost',r['lost'],'lim',r['lim'],'|'.join(r['ev']))
