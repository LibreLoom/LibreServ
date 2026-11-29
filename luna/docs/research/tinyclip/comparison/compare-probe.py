import os
os.environ['OMP_NUM_THREADS']='1'
import sys,json,time,resource,pathlib,subprocess,statistics
C=pathlib.Path(os.environ['C'])
CFG={'t8':dict(res=224,mean=[.48145466,.4578275,.40821073],std=[.26862954,.26130258,.27577711],tok='onnx-community_TinyCLIP-ViT-8M-16-Text-3M-YFCC15M-ONNX',mask=True),
     't39':dict(res=224,mean=[.48145466,.4578275,.40821073],std=[.26862954,.26130258,.27577711],tok='onnx-community_TinyCLIP-ViT-39M-16-Text-19M-YFCC15M-ONNX',mask=True),
     't40':dict(res=224,mean=[.48145466,.4578275,.40821073],std=[.26862954,.26130258,.27577711],tok='onnx-community_TinyCLIP-ViT-40M-32-Text-19M-LAION400M-ONNX',mask=True),
     'mc2s0':dict(res=256,mean=[0,0,0],std=[1,1,1],tok='plhery_mobileclip2-onnx',mask=False)}
def rss():
 for l in pathlib.Path('/proc/self/status').read_text().splitlines():
  if l.startswith('VmRSS:'):return int(l.split()[1])/1024
def worker(model,prec,mode):
 import numpy as np, onnxruntime as ort
 from PIL import Image,ImageOps
 from tokenizers import Tokenizer
 cfg=CFG[model]
 o=ort.SessionOptions();o.intra_op_num_threads=1;o.inter_op_num_threads=1
 o.execution_mode=ort.ExecutionMode.ORT_SEQUENTIAL;o.enable_cpu_mem_arena=False;o.enable_mem_pattern=False
 o.add_session_config_entry('session.intra_op.allow_spinning','0')
 t0=time.perf_counter()
 s=ort.InferenceSession(str(C/'models'/f'{model}-{prec}-{mode}.onnx'),sess_options=o,providers=['CPUExecutionProvider'])
 load=time.perf_counter()-t0;loaded=rss()
 caps=json.loads((C/'captions.json').read_text())
 mean=np.array(cfg['mean'],dtype=np.float32);std=np.array(cfg['std'],dtype=np.float32);R=cfg['res']
 if mode=='text':
  tok=Tokenizer.from_file(str(C/'dl'/cfg['tok']/'tokenizer.json'));tok.enable_truncation(max_length=77)
 out=[];times=[]
 for i in range(1000):
  items=[None] if mode=='image' else caps[i]
  for it in items:
   t=time.perf_counter()
   if mode=='image':
    with Image.open(C/'images'/f'{i:04d}.jpg') as src:
     im=ImageOps.exif_transpose(src).convert('RGB');w,h=im.size
     sz=(R,int(R*h/w)) if w<h else (int(R*w/h),R)
     im=im.resize(sz,Image.Resampling.BICUBIC);l=(im.width-R)//2;tp=(im.height-R)//2
     im=im.crop((l,tp,l+R,tp+R));a=(np.asarray(im,dtype=np.float32)/255-mean)/std
     inp={'pixel_values':np.ascontiguousarray(a.transpose(2,0,1)[None])}
   else:
    ids=tok.encode(it).ids
    if cfg['mask']: inp={'input_ids':np.array([ids],dtype=np.int64),'attention_mask':np.ones((1,len(ids)),dtype=np.int64)}
    else: inp={'input_ids':np.array([ids+[0]*(77-len(ids))],dtype=np.int64)}
   v=s.run(None,inp)[0][0];times.append((time.perf_counter()-t)*1000);out.append(v.astype(np.float32))
 np.stack(out).tofile(C/f'{model}-{prec}-{mode}.vec')
 print(json.dumps(dict(model=model,prec=prec,mode=mode,n=len(times),load_s=round(load,2),loaded_MiB=round(loaded,1),peak_MiB=round(resource.getrusage(resource.RUSAGE_SELF).ru_maxrss/1024,1),mean_ms=round(statistics.mean(times),2),p90_ms=round(float(np.percentile(times,90)),2))))
def score(model,ip,tp):
 import numpy as np
 im=np.fromfile(C/f'{model}-{ip[0]}-image.vec',dtype=np.float32).reshape(1000,-1);tx=np.fromfile(C/f'{model}-{tp}-text.vec',dtype=np.float32).reshape(5000,-1)
 im/=np.linalg.norm(im,axis=1,keepdims=True);tx/=np.linalg.norm(tx,axis=1,keepdims=True)
 order=np.argsort(-(tx@im.T),axis=1);truth=np.repeat(np.arange(1000),5);r=np.argmax(order==truth[:,None],axis=1)+1
 return {f'R@{k}':round(float(np.mean(r<=k))*100,1) for k in (1,5,10,20)}
if __name__=='__main__':
 if len(sys.argv)>1: worker(*sys.argv[2:5])
 else:
  jobs=[(m,p,mo) for m,ps in [(m,['fp32','int8']) for m in os.environ.get('MODELS','t8,t39,mc2s0').split(',')] for p in ps for mo in ['image','text'] if not (m=='mc2s0' and p=='int8' and mo=='image')]
  res=[]
  for m,p,mo in jobs:
   r=subprocess.run([sys.executable,__file__,'w',m,p,mo],capture_output=True,text=True,env=os.environ)
   print(r.stdout.strip() or r.stderr[-1500:],flush=True)
   if r.returncode==0:res.append(json.loads(r.stdout))
  sc={}
  for m,ip,tp in [(m,'fp32',t) for m in os.environ.get('MODELS','t8,t39,mc2s0').split(',') for t in ('int8','fp32')]:
   try: sc[f'{m} image={ip} text={tp}']=score(m,[ip],tp);print(m,ip,tp,sc[f'{m} image={ip} text={tp}'],flush=True)
   except Exception as e: print('score fail',m,e)
  (C/'results2.json').write_text(json.dumps(dict(workers=res,retrieval=sc),indent=1));print('EXIT 0')
