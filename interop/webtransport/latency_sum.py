import sys,re,collections
v=collections.OrderedDict()
for f in sys.argv[1:]:
    for l in open(f):
        m=re.match(r"(\S+) listener:dialer (d=\S+ j=\S+ loss=\S+ rate=\S+ \S+ \S+) s=(.*?) netdrop=(\S+) rcvbuf=(\S+)",l)
        if not m: print("??",l.strip()); continue
        k=(m[2],m[1]); v.setdefault(k,[[],set(),set()]); 
        try: s="%.2f"%float(m[3])
        except: s=m[3]
        v[k][0].append(s); v[k][1].add(m[5])
for k,(s,b,_) in v.items(): print(k[0],k[1]," ".join(sorted(s,key=lambda x: float(x) if x[0].isdigit() else 1e9)),"" if b=={"0,0"} else b)
