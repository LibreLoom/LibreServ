import numpy as np,json,sys,onnxruntime as ort
sys.path.insert(0,'s')
from calib import nrm,i8,load,run
from tokenizers import Tokenizer
OFF=["a spaceship docking with a space station","a nuclear power plant cooling tower","a sushi platter","a cat sleeping on a sofa","a snow covered mountain cabin","a bride in a wedding dress","a red sports car","a laptop on a desk","a birthday cake with candles","an aquarium with colorful fish","an acoustic guitar","a train station platform","a christmas tree with presents","a hospital room","a bookshelf full of books","a tractor in a wheat field","a hot air balloon","a pepperoni pizza","a castle on a hill","a field of sunflowers","a plate of spaghetti","a close up of an eye","a violin and sheet music","a lighthouse at night","a camel in the desert","a tropical beach with palm trees","a city skyline at night","a washing machine","a stack of pancakes","a garden with tulips"]
def enc(m,prec,tokdir):
    o=ort.SessionOptions();o.intra_op_num_threads=1
    s=ort.InferenceSession(f'c/models/{m}-{prec}-text.onnx',o,providers=['CPUExecutionProvider'])
    tok=Tokenizer.from_file(f'c/dl/{tokdir}/tokenizer.json');tok.enable_truncation(max_length=77);out=[]
    for t in OFF:
        ids=tok.encode(t).ids;out.append(s.run(None,{'input_ids':np.array([ids],dtype=np.int64),'attention_mask':np.ones((1,len(ids)),dtype=np.int64)})[0][0])
    return nrm(np.stack(out))
def best(im,tx):
    q=i8(im);return ((tx@q.T)/np.linalg.norm(q,axis=1)).max(axis=1)
for name,(m,ip,tp,alp,tokdir) in {'t8':('t8','fp32','int8',False,'onnx-community_TinyCLIP-ViT-8M-16-Text-3M-YFCC15M-ONNX'),'t40':('t40','int8','fp32',True,'onnx-community_TinyCLIP-ViT-40M-32-Text-19M-LAION400M-ONNX')}.items():
    im,tx=load(m,ip,tp,alp);ib=best(im,tx);ob=best(im,enc(m,tp,tokdir))
    print(name,'in-set best-sim p5/p10/median %.3f %.3f %.3f | off-topic best-sim median/p90/max %.3f %.3f %.3f'%(*np.percentile(ib,[5,10,50]),np.median(ob),np.percentile(ob,90),ob.max()))
    for MIN in ([0.36] if name=='t8' else [0.20,0.22,0.24,0.26,0.28,0.30]):
        print(f'   MIN {MIN}: in-set returns nothing {np.mean(ib<MIN)*100:4.1f}%  off-topic false returns {np.mean(ob>=MIN)*100:4.1f}%')
