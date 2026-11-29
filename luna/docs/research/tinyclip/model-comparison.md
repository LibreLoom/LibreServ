# Photo search model comparison

Date: 2026-11-28. Follow-up to the [TinyCLIP feasibility study](README.md): is there a better image embedding model that doesn't cost much more? Result: Luna now ships TinyCLIP-ViT-40M-32-Text-19M-LAION400M (MIT) instead of TinyCLIP-8M.

## Setup

Same study as the feasibility report: 1,000 Flickr8k test photos, 5,000 captions, every photo ranked against every caption, one thread per encoder, fresh process per encoder, onnxruntime 1.32 on an i7-1185G7 (a desktop-class core, not a Wyse 3040). Scripts and raw logs are in [comparison/](comparison/); they are standalone investigation tools, not CI tests. The 8M row reproduces the feasibility study within a point.

## Results

Recall@K is the share of captions whose own photo is in the first K results. "Image" and "text" name the precision of each encoder.

| Model | Image / text | R@1 | R@5 | R@20 | Image per photo | Image peak | Text per query | Text peak | Files (image + text) |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|
| TinyCLIP-8M-16 (was shipped) | fp32 / int8 | 40.3 | 68.8 | 88.8 | 134 ms | 120 MiB | 2.0 ms | 134 MiB | 32 + 15 MiB |
| TinyCLIP-39M-16 | fp32 / int8 | 59.6 | 84.9 | 96.4 | 538 ms | 294 MiB | 8.4 ms | 160 MiB | 147 + 43 MiB |
| MobileCLIP2-S0 | fp32 / int8 (our own quantization) | 59.7 | 85.7 | 96.5 | 194 ms | 166 MiB | 71 ms | 179 MiB | 43 + 61 MiB |
| TinyCLIP-40M-32 | fp32 / int8 | 39.3 | 67.7 | 87.7 | 131 ms | 295 MiB | 8.3 ms | 167 MiB | 155 + 43 MiB |
| **TinyCLIP-40M-32 (shipped)** | **int8 / fp32** | **54.3** | **79.9** | **94.0** | **76 ms** | **143 MiB** | **18.6 ms** | **329 MiB** | **39 + 170 MiB** |

Full quantization grid for the two models that matter (R@1): 8M with fp32/fp32 41.0, fp32/int8 40.3, int8/fp32 38.8, int8/int8 38.0. 40M with fp32/fp32 54.7, int8/fp32 54.3, fp32/int8 39.3, int8/int8 38.5. The 40M model's text encoder loses 15 points when quantized, where the 8M model's loses under 1, so the right mix flips: **int8 image, float32 text**.

Why 40M-32 is cheap to index although it has five times the parameters: it cuts the image into 32-pixel patches (49 tokens) where the 16-pixel models use 196. TinyCLIP-39M-16 reaches the same accuracy at four times the indexing cost.

## Why not MobileCLIP2

MobileCLIP2-S0 matched 40M on accuracy, but its weights are under the Apple Machine Learning Research Model License: use "exclusively for Research Purposes", which "does not include any commercial exploitation, product development or use in any commercial product or service", and derivatives (such as an ONNX or int8 export) inherit the limit. The MIT licence on Apple's `ml-mobileclip` repository covers the code only. Every MobileCLIP2 size uses the same weights licence, so none can ship. It was also slower on text (71 ms per query with our int8 export, 199 ms in float32).

## In the shipped worker

Checked in `alpine:3.24` with Alpine's onnxruntime 1.24.4 and `os/clip/luna-clip.cpp` unchanged:

- Both encoders load and run under `prlimit --as` of 768, 640 and 512 MiB. Native peak resident memory: 73 MiB for images, 294 MiB for text.
- Text vectors equal the Python ones exactly (cosine 1.0). The int8 image vectors differ slightly (cosine 0.993 to 0.995 against onnxruntime 1.32), as dynamic int8 quantization does between runtime versions, so the thresholds below were calibrated on the worker's own vectors. Retrieval from those vectors: 54.2% at rank 1.

## Thresholds (`crates/lunad/src/files/content/photos.rs`)

Cosine scales differ between CLIP models, so the old cut-offs could not be reused. The search rule was replayed exactly (int8-stored image vectors, `cosine_i8`, best match within `NEAR_BEST`); replaying the old model at its old settings reproduced its documented 91% kept and about 22 photos per 1,000.

| | Old (8M) | New (40M) |
|---|---|---|
| `MIN_SIMILARITY` | 0.36 | 0.25 |
| `NEAR_BEST` | 0.07 | 0.07 |
| Captioned photo kept | 91% | 91% |
| Photos returned per 1,000 | 22 | 12 |
| Captions that find nothing | 0.1% | 0.3% |
| 30 off-topic queries that still return something | 47% | 20% |
| `DOC_MARGIN` | 0.03 | 0.02 |

The 40M model separates real from unrelated queries much better: on Flickr8k its weakest 5% of captions score 0.284 or more, while the 30 off-topic queries peaked at 0.282; the 8M model's two ranges overlapped (0.403 against 0.419). Caveats: the off-topic list is 30 hand-written queries and Flickr8k contains some of what they mention; the document check was calibrated on 40 synthetic documents (92% above 0.02; pale flat receipts missed) with no Flickr8k photo above 0.009 (`comparison/synthetic-documents.py`). Both want a check on real household files.

## Still open

- **Wyse 3040 timing.** All numbers above are from a fast desktop core. The int8 image encoder is what makes 40M cheap to index; int8 kernels may be slower on the Atom without AVX. If so, the float32 image encoder runs at the same speed as the old model did here (131 ms against 134 ms) with 54.7% at rank 1 and about 175 MiB more resident memory.
- **OS image slot.** The float32 text encoder is 170 MiB (about 155 MiB more than before) and compresses poorly. A float16 text encoder is an untested middle option.
- **Text worker memory.** It peaks at about 295 MiB and stays up for 5 minutes after a search, which matters on a 2 GB Luna; it only starts with 448 MiB free.

## Reproduction

`comparison/prepare-models.py` extracts the encoders and quantizes MobileCLIP2's text encoder; `compare-probe.py` is the single-thread corpus probe (`MODELS=t40 C=<dir> python compare-probe.py`); `calibrate.py` and `calib.py` replay the search rule; `synthetic-documents.py` makes and scores the synthetic documents. Model sources: the `onnx-community` TinyCLIP exports and `plhery/mobileclip2-onnx` on Hugging Face.
