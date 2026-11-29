import numpy as np
def nrm(a): return a/np.linalg.norm(a,axis=-1,keepdims=True)
def i8(v): return np.clip(np.round(v*127),-127,127)
def load(m,ip,tp,alpine=False):
    if alpine: im=np.frombuffer(open('g/out-all-image.bin','rb').read()[1:],dtype=np.float32).reshape(1000,512)
    else: im=np.fromfile(f'c/{m}-{ip}-image.vec',dtype=np.float32).reshape(1000,512)
    tx=np.fromfile(f'c/{m}-{tp}-text.vec',dtype=np.float32).reshape(5000,512)
    return nrm(im),nrm(tx)
def run(im,tx,MIN,NEAR):
    q=i8(im);sims=(tx@q.T)/np.linalg.norm(q,axis=1)
    truth=np.repeat(np.arange(1000),5);kept=0;cnt=0
    for k in range(5000):
        s=sims[k];m=s>=MIN
        if m.any():
            best=s[m].max();keep=m&(s>=best-NEAR);cnt+=keep.sum();kept+=keep[truth[k]]
    return kept/5000*100,cnt/5000
