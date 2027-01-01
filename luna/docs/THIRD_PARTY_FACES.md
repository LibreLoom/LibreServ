# Third-party face models

People in Photos ships two pinned ONNX models in the models pack under
`/usr/share/luna/models/face`, together with their licence texts. The worker
`luna-face` links against Alpine's ONNX Runtime, which is already shipped for
photo search.

## YuNet 2026may (face detector)

- File: `detector.onnx` (`face_detection_yunet_2026may.onnx`, 229,738 bytes)
- Source: OpenCV Zoo, commit `47534e27c9851bb1128ccc0102f1145e27f23f98`,
  `models/face_detection_yunet/face_detection_yunet_2026may.onnx`
- Licence: MIT, copyright Shiqi Yu. Full text: `LICENSE-YuNet`.
- Use here: boxes, confidence scores and five landmarks for YuNet's 112x112
  ArcFace alignment input.

## AuraFace-v1 (face embedder)

- File: `embedder.onnx` (`glintr100.onnx`, 260,694,151 bytes)
- Source: `fal/AuraFace-v1` on Hugging Face, commit
  `af6d057c9b0ec4071d4c49c80e3539258798b609`
- Licence: Apache-2.0. Full text: `LICENSE-AuraFace`.
- Use here: 512-dimensional face embeddings from aligned 112x112 RGB crops.
- Provenance note: fal's model card says AuraFace was trained on commercially
  and publicly available data for commercial use. The training datasets are not
  named and public provenance questions to fal remain unanswered, so the
  distribution relies on fal's Apache-2.0 grant.
- Only the recognition graph is shipped. The other files in the upstream
  repository (`scrfd_10g_bnkps.onnx`, `2d106det.onnx`, `1k3d68.onnx`,
  `genderage.onnx`) are InsightFace pretrained models under non-commercial
  research terms and are not included.

The shorter comparison of candidates, sizes, accuracy and licence findings is
in `docs/research/face-models/model-comparison.md`.
