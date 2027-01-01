# luna-face worker protocol

`luna-face` is the on-box face detector and embedder worker for People in Photos.
It runs as `nobody` with an address-space cap, like `luna-clip`, and is started by
lunad over pipes. Model selection and licence clearance are Phase 0 of
`docs/photo-people-tags/plan.md`; until cleared pretrained weights pass licence
review and both the models and a matching worker binary ship in the OS image,
People scanning stays off and the People in photos settings card says Luna can't find people until its face models are installed.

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
  f32 embedding[dim]          little-endian floats (lunad normalises)
```

lunad rejects a response whose face count exceeds 64, whose embedding dimension
is outside 1..=2048, or that contains non-finite coordinates, scores or
embedding values. EOF on stdin ends the worker with status 0. lunad times out a
request after 30 seconds and restarts the worker, and stops the worker after
three failed starts or requests for 30 minutes, matching `clip.rs`.
`LUNA_FACE_BIN` overrides the binary path for tests and development (a stub
worker stands in for the real models).
