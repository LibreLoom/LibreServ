# luna-face worker protocol

`luna-face` is the on-box face detector and embedder worker for People in Photos.
It runs as `nobody` with an address-space cap, like `luna-clip`, and is started by
lunad over pipes.

The worker loads two models from the models pack:

- `detector.onnx` - YuNet 2026may (MIT), five landmarks and confidence score
- `embedder.onnx` - AuraFace-v1 ResNet100, 512-dimensional ArcFace embeddings
  (Apache-2.0)

Both files and their licence texts are pinned in
`scripts/build-models-pack.sh` and shipped in the OS image under
`/usr/share/luna/models/face`. If the worker binary or either model is missing,
lunad leaves People scanning off and the system check reports the missing model.

## Command line

```text
luna-face <models_dir>
```

The worker loads `<models_dir>/detector.onnx` and `<models_dir>/embedder.onnx`
and writes a single `R` byte to stdout once both models are loaded. On Luna OS
`<models_dir>` is `/usr/share/luna/models/face` (`LUNA_PACK_ROOT` overrides the
pack root; `LUNA_DATA_DIR/models/face` is the dev fallback). Any load or request
error writes a message to stderr and exits non-zero.

lunad locates the worker at `LUNA_FACE_BIN` when set, else
`/usr/local/bin/luna-face`, else `luna-face` on `PATH`. People scanning requires
the worker and both model files to be present.

## What one request does

- Input is the oriented RGB8 image lunad decoded and resized (longest side at
  most 640 px). The worker pads it to a multiple of 32 for YuNet, converts to
  BGR float32 `[0, 255]`, and runs the detector one image at a time.
- Detections below score 0.75, boxes with a side under 24 px, and overlapping
  boxes (IoU at or above 0.3) are dropped. At most 32 faces are embedded.
- Each face is aligned to 112x112 with the five YuNet landmarks and the ArcFace
  reference points, then scaled to `[-1, 1]` in RGB order for AuraFace.
- Embeddings are L2-normalised before they are written.

## Wire format

All integers are little-endian. One request is followed by one response; the
worker handles one request at a time.

Request from lunad:

```text
u32 width
u32 height
u8  rgb[width * height * 3]   row-major RGB8, already resized and oriented
```

Response from the worker:

```text
u32 face_count
per face:
  f32 x1, y1, x2, y2          normalised box in 0..1 of the sent image
  f32 score
  u32 dim                     embedding length in floats
  f32 embedding[dim]          little-endian floats (unit length)
```

lunad rejects a response whose face count exceeds 64, whose embedding dimension
is outside 1..=2048, or that contains non-finite coordinates, scores or
embedding values. EOF on stdin ends the worker with status 0. lunad times out a
request after 30 seconds and restarts the worker, and stops the worker after
three failed starts or requests for 30 minutes, matching `clip.rs`.
`LUNA_FACE_BIN` overrides the binary path for tests and development (a stub
worker stands in for the real models).
