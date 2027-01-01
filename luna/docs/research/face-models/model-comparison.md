# Face model comparison

Date: 2027-01-01. This picks the detector and embedder for People in Photos,
following the same format as the [TinyCLIP comparison](../tinyclip/model-comparison.md).
The requirement is fully on-box scanning with no external upload or API, a
1 GB box as the full-performance baseline (512 MB boxes defer scanning), no
age/gender/emotion/ethnicity outputs, and weights that can be redistributed in
a sold appliance.

## Shipped pair

| Role | Model | Size | Output | Licence | Source |
| --- | --- | ---: | --- | --- | --- |
| Detector | YuNet 2026may | 230 KB | box, score, 5 landmarks | MIT | OpenCV Zoo, commit `47534e27c9851bb1128ccc0102f1145e27f23f98` |
| Embedder | AuraFace-v1 ResNet100 (`glintr100.onnx`) | 261 MB | 512-d embedding | Apache-2.0 | `fal/AuraFace-v1`, commit `af6d057c9b0ec4071d4c49c80e3539258798b609` |

Published AuraFace verification figures from the model card: LFW 99.65,
CFP-FP 95.19, AgeDB 96.10, CALFW 94.70, CPLFW 90.93. The model card says it was
trained on commercially and publicly available data for commercial use.

YuNet is the lightweight detector from OpenCV Zoo with dynamic input size,
five landmarks, and a 0.834/0.824/0.708 WIDER Face AP_easy/medium/hard table.
Its model directory is MIT licensed.

## Candidates considered

| Candidate | Role | Licence finding | Why not chosen |
| --- | --- | --- | --- |
| InsightFace `buffalo_l` (ResNet50) / `antelopev2` (ResNet100) and SCRFD | detector + embedder | Code MIT, pretrained model weights explicitly non-commercial research only; commercial use needs a separate licence from InsightFace | Technically strongest benchmark numbers (e.g. `buffalo_l` IJB-C 97.25) but cannot ship as-is |
| SFace 2021dec | embedder | Model files labelled Apache-2.0; training data undocumented and the upstream paper mentions CASIA-WebFace, VGGFace2 and MS1M; OpenCV Zoo issues asking for training-data and commercial clarification are unresolved | Faster and far smaller (39 MB, 128-d) but lower accuracy and its training-data provenance is less clear than AuraFace's explicit commercial-data statement |
| EdgeFace-XXS/XS/S/Base | embedder | Repository code BSD-3-Clause/MIT, but Idiap's model cards release the weights as CC BY-NC-SA 4.0 and training used WebFace260M | Non-commercial weights cannot ship |
| Luxonis ArcFace ResNet100 | embedder | Model page marks MIT, but the training data list is MS1MV3 and IBUG500K | Research-dataset provenance, and no advantage over AuraFace |
| SCRFD (InsightFace) | detector | Coupled to the InsightFace non-commercial model zoo | Replaced by YuNet |
| BlazeFace / MediaPipe | detector | Apache-2.0 | No five-landmark ArcFace alignment output and extra runtime packaging; YuNet is self-contained ONNX |

## Residual licence note

AuraFace's own weights are Apache-2.0 and its card states commercial training
data, but fal does not name the datasets and has not publicly answered repeated
requests to confirm that `glintr100.onnx` is independent of InsightFace's
non-commercial `glintr100` weights. The shipped distribution relies on fal's
Apache-2.0 grant and keeps the full licence text in the models pack. The bundled
`scrfd_10g_bnkps.onnx`, `2d106det.onnx`, `1k3d68.onnx` and `genderage.onnx` in
that repository are not shipped.

## Initial worker settings

These are the starting constants in `os/face/luna-face.cpp` and
`crates/lunad/src/photos/faces.rs`:

- Scan input: longest side 640 px, decoded and oriented by lunad from the
  stored thumbnail.
- Detector confidence floor: 0.75; minimum face box side: 24 px; NMS IoU: 0.3;
  at most 32 faces embedded per photo.
- Embedder input: 112x112 ArcFace-aligned RGB crop scaled to `[-1, 1]`;
  embeddings L2-normalised.
- Worker memory cap: 768 MB address space, one thread, no CPU arena or spinning.
  ONNX Runtime graph optimization is disabled for the worker: on the dev host
  that kept the loaded worker at about 332 MB peak RSS (with 291 ms for one
  face on a single thread), compared with about 541 MB and 200 ms per face with
  default optimizations, and the embeddings are identical. Expected footprint
  is inside the 1 GB envelope; 512 MB boxes never start the worker.

The thresholds and the 640 px input are conservative defaults, not a calibrated
household-photo evaluation. A private household-like calibration set was not
available in this change, so threshold tuning, children/glasses/profile and
multi-year checks, rotated/HEIC fixture verification, and 1 GB/512 MB timing
remain to be run when that data and hardware are available.
