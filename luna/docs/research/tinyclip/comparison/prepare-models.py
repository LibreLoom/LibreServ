import onnx, onnx.utils, pathlib, json, io, sys
import pyarrow.parquet as pq
from onnxruntime.quantization import quantize_dynamic, QuantType
from huggingface_hub import hf_hub_download
C=pathlib.Path(sys.argv[1]); M=C/'models'; M.mkdir(exist_ok=True)
for name,repo in [('t8','onnx-community_TinyCLIP-ViT-8M-16-Text-3M-YFCC15M-ONNX'),('t39','onnx-community_TinyCLIP-ViT-39M-16-Text-19M-YFCC15M-ONNX')]:
    for prec,f in [('fp32','model.onnx'),('int8','model_int8.onnx')]:
        src=str(C/'dl'/repo/'onnx'/f)
        onnx.utils.extract_model(src,str(M/f'{name}-{prec}-image.onnx'),['pixel_values'],['image_embeds'])
        onnx.utils.extract_model(src,str(M/f'{name}-{prec}-text.onnx'),['input_ids','attention_mask'],['text_embeds'])
mc=C/'dl'/'plhery_mobileclip2-onnx'/'onnx'/'s0'
import shutil
shutil.copy(mc/'vision_model.onnx',M/'mc2s0-fp32-image.onnx'); shutil.copy(mc/'text_model.onnx',M/'mc2s0-fp32-text.onnx')
quantize_dynamic(str(mc/'text_model.onnx'),str(M/'mc2s0-int8-text.onnx'),weight_type=QuantType.QInt8)
p=hf_hub_download('jxie/flickr8k','data/test-00000-of-00001-42a2661d12c73e48.parquet',repo_type='dataset',local_dir=str(C/'ds'))
t=pq.read_table(p).to_pylist()
print(len(t),list(t[0].keys()))
(C/'images').mkdir(exist_ok=True); caps=[]
for i,r in enumerate(t[:1000]):
    im=r['image']; (C/'images'/f'{i:04d}.jpg').write_bytes(im['bytes'])
    caps.append([r[f'caption_{k}'] for k in range(5)])
(C/'captions.json').write_text(json.dumps(caps))
