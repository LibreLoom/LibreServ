"""Standalone research script (not CI): makes the 40 synthetic documents and scores
the "shows a document" margin. Run from the scratch directory used by the other
comparison scripts. Step 1 writes g/docs.bin (224 px CLIP tensors); step 2 is
`luna-clip g/image.onnx image < g/docs.bin > g/out-docs.bin` in alpine:3.24;
step 3 (`python synthetic-documents.py score`) prints the margins against
the Flickr8k photos run through the same worker (g/out-all-image.bin)."""
import sys, glob, random
import numpy as np

DOC = ["a photo of a receipt", "a scanned document", "a screenshot of a phone", "a page of printed text",
       "a letter on paper", "a form with text", "a whiteboard with handwriting"]
PLAIN = ["a photo of people", "a photo of a landscape", "a photo of an animal", "a photo of food",
         "a photo of a building", "a photo of a street", "a photo of a child playing"]
TOK = 'c/dl/onnx-community_TinyCLIP-ViT-40M-32-Text-19M-LAION400M-ONNX/tokenizer.json'
MEAN = np.array([.48145466, .4578275, .40821073], dtype=np.float32)
STD = np.array([.26862954, .26130258, .27577711], dtype=np.float32)


def make():
    from PIL import Image, ImageDraw, ImageFont, ImageFilter
    random.seed(7); np.random.seed(7)
    mono = glob.glob('/usr/share/fonts/**/DejaVuSansMono.ttf', recursive=True)[0]
    sans = glob.glob('/usr/share/fonts/**/DejaVuSans.ttf', recursive=True)[0]
    F = lambda p, s: ImageFont.truetype(p, s)
    items = ['Milk 2L', 'Bread', 'Eggs 12', 'Apples', 'Coffee beans', 'Butter', 'Rice 5kg', 'Olive oil', 'Tomatoes', 'Cheese', 'Pasta', 'Yoghurt']

    def receipt(i):
        im = Image.new('RGB', (420, 760), 'white'); d = ImageDraw.Draw(im); y = 20
        d.text((110, y), f'FRESH MARKET #{random.randint(10, 99)}', font=F(mono, 22), fill='black'); y += 50; tot = 0
        for it in random.sample(items, 9):
            p = random.uniform(.9, 14); tot += p
            d.text((24, y), f'{it:<16}{p:>9.2f}', font=F(mono, 19), fill='black'); y += 34
        d.line((24, y, 396, y), fill='black'); y += 16
        d.text((24, y), f'{"TOTAL":<16}{tot:>9.2f}', font=F(mono, 21), fill='black'); return im

    def page(i):
        im = Image.new('RGB', (600, 780), 'white'); d = ImageDraw.Draw(im); y = 50
        d.text((60, y), f'Dear Mr. Harris, ({i})', font=F(sans, 20), fill='black'); y += 50
        words = ['the', 'lease', 'agreement', 'tenant', 'property', 'notice', 'payment', 'dated', 'shall', 'month', 'rent', 'landlord', 'of', 'and', 'to']
        for _ in range(16):
            d.text((60, y), ' '.join(random.choice(words) for _ in range(9)), font=F(sans, 17), fill='black'); y += 34
        return im

    def phone(i):
        im = Image.new('RGB', (390, 780), (245, 245, 247)); d = ImageDraw.Draw(im)
        d.rectangle((0, 0, 390, 90), fill=(30, 30, 40)); d.text((20, 50), 'Messages', font=F(sans, 24), fill='white'); y = 110
        for k in range(9):
            left = k % 2 == 0; w = random.randint(140, 260); col = (225, 225, 230) if left else (60, 130, 246)
            d.rounded_rectangle((15 if left else 375 - w, y, 15 + w if left else 375, y + 52), 14, fill=col)
            d.text(((28 if left else 388 - w), y + 14), random.choice(['See you at 6', 'ok thanks!', 'Running late', 'Sent the file', 'Call me', 'lol']), font=F(sans, 16), fill='black' if left else 'white'); y += 70
        return im

    def form(i):
        im = Image.new('RGB', (620, 780), 'white'); d = ImageDraw.Draw(im); d.text((40, 30), 'APPLICATION FORM', font=F(sans, 26), fill='black'); y = 100
        for lab in ['Name', 'Address', 'Phone', 'Date of birth', 'Signature', 'Account no.', 'Email']:
            d.text((40, y), lab + ':', font=F(sans, 18), fill='black'); d.line((190, y + 24, 580, y + 24), fill='black'); y += 70
        return im

    def camera(im):  # a "photographed" version: tilted on a brown surface, noisy, slightly soft
        bg = Image.new('RGB', (800, 800), (95, 80, 65)); im = im.rotate(random.uniform(-6, 6), expand=True, fillcolor=(95, 80, 65)); im.thumbnail((620, 620))
        bg.paste(im, (random.randint(60, 150), random.randint(40, 120)))
        a = np.asarray(bg, dtype=np.float32) + np.random.normal(0, 6, (800, 800, 3))
        return Image.fromarray(np.clip(a, 0, 255).astype('uint8')).filter(ImageFilter.GaussianBlur(.8))

    import os; os.makedirs('g/docs', exist_ok=True); n = 0; names = []
    for kind, fn in [('receipt', receipt), ('page', page), ('phone', phone), ('form', form)]:
        for i in range(6): fn(i).save(f'g/docs/{n:02d}-{kind}-flat.png'); names.append(f'{kind}-flat'); n += 1
        for i in range(4): camera(fn(i)).save(f'g/docs/{n:02d}-{kind}-cam.png'); names.append(f'{kind}-cam'); n += 1
    open('g/docs/names.txt', 'w').write('\n'.join(names))
    with open('g/docs.bin', 'wb') as f:
        for p in sorted(glob.glob('g/docs/*.png')):
            im = Image.open(p).convert('RGB'); w, h = im.size
            sz = (224, int(224 * h / w)) if w < h else (int(224 * w / h), 224); im = im.resize(sz, Image.Resampling.BICUBIC)
            l = (im.width - 224) // 2; t = (im.height - 224) // 2; im = im.crop((l, t, l + 224, t + 224))
            a = (np.asarray(im, dtype=np.float32) / 255 - MEAN) / STD; f.write(np.ascontiguousarray(a.transpose(2, 0, 1)).tobytes())


def score():
    import onnxruntime as ort
    from tokenizers import Tokenizer
    nrm = lambda a: a / np.linalg.norm(a, axis=-1, keepdims=True)
    s = ort.InferenceSession('c/models/t40-fp32-text.onnx', providers=['CPUExecutionProvider'])
    tok = Tokenizer.from_file(TOK); tok.enable_truncation(max_length=77)
    enc = lambda L: nrm(np.stack([s.run(None, {'input_ids': np.array([tok.encode(t).ids], dtype=np.int64), 'attention_mask': np.ones((1, len(tok.encode(t).ids)), dtype=np.int64)})[0][0] for t in L]))
    d, p = enc(DOC), enc(PLAIN)
    rd = lambda f: nrm(np.frombuffer(open(f, 'rb').read()[1:], dtype=np.float32).reshape(-1, 512))  # [1:] skips the ready byte
    m = lambda v: (v @ d.T).max(1) - (v @ p.T).max(1)
    mf, md = m(rd('g/out-all-image.bin')), m(rd('g/out-docs.bin'))
    print('Flickr8k margin: p99 %.3f max %.3f' % (np.percentile(mf, 99), mf.max()))
    for T in (0.02, 0.03, 0.05):
        print(f'DOC_MARGIN {T}: photos flagged {np.mean(mf > T) * 100:.1f}%  synthetic docs caught {np.mean(md > T) * 100:.0f}%')


if __name__ == '__main__':
    score() if sys.argv[1:] == ['score'] else make()
