#!/bin/sh
# Build os/dist/models-pack.tar.zst — the search models baked into the OS
# image. The rootfs step unpacks it to /usr/share/luna/models, where lunad
# looks for them (crates/lunad/src/files/content/{meaning,clip}.rs).
#
#   models/potion-base-8M/  Model2Vec static embeddings (meaning search), MIT
#   models/tinyclip/        TinyCLIP-ViT-40M-32-Text-19M-LAION400M (photo search), MIT:
#                           image.onnx (int8 image encoder), text.onnx (float32
#                           text encoder), tokenizer.json. The text encoder must
#                           stay float32: int8 costs this model 15 points of
#                           recall, while the int8 image encoder loses under 1.
#   models/face/            People in Photos: YuNet detector (MIT) and AuraFace-v1
#                           embedder (Apache-2.0), plus their licence texts.
#
# Every download is pinned by revision and sha256. The two TinyCLIP encoders
# are cut out of the community ONNX export with onnx.utils.extract_model
# (onnx 1.23.2, which is deterministic: the results are checked by sha256
# too). That step needs Python with onnx==1.23.2: the release image
# (infra/release/images/luna-models) has it; elsewhere it runs in a pinned
# python container through podman.
#
# PACK_OUT_DIR / PACK_WORK_DIR move the output and scratch dirs (the release
# tool builds from a read-only source export and sets both).
set -eu

ROOT="$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)"
OUT="${PACK_OUT_DIR:-$ROOT/os/dist}"
WORK="${PACK_WORK_DIR:-$ROOT/os/work/models-pack}"
TARBALL="$OUT/models-pack.tar.zst"
STAMP="$TARBALL.sha256"

HF="https://huggingface.co"
M2V_REV="bf8b056651a2c21b8d2565580b8569da283cab23"
CLIP_REV="737108a175dc6c043d9e64cf738baa91a272f7cb"
CLIP_REPO="onnx-community/TinyCLIP-ViT-40M-32-Text-19M-LAION400M-ONNX"
YUNET_REV="47534e27c9851bb1128ccc0102f1145e27f23f98"
AURAFACE_REV="af6d057c9b0ec4071d4c49c80e3539258798b609"
ONNX_VERSION="1.23.2"
PYTHON_IMAGE="docker.io/library/python:3.12-slim@sha256:5e2bdb1b0d542d5039cffb8181c65930093949194a65c365dfb1b0fe13a4fa5b"

# name|url|sha256
DOWNLOADS="
potion-base-8M/model.safetensors|$HF/minishlab/potion-base-8M/resolve/$M2V_REV/model.safetensors|f65d0f325faadc1e121c319e2faa41170d3fa07d8c89abd48ca5358d9a223de2
potion-base-8M/tokenizer.json|$HF/minishlab/potion-base-8M/resolve/$M2V_REV/tokenizer.json|e67e803f624fb4d67dea1c730d06e1067e1b14d830e2c2202569e3ef0f70bb50
src/model.onnx|$HF/$CLIP_REPO/resolve/$CLIP_REV/onnx/model.onnx|893cc6ae59654fb23d22747d3af35442bab5ed995a493834f65a58fc4af4cf84
src/model_int8.onnx|$HF/$CLIP_REPO/resolve/$CLIP_REV/onnx/model_int8.onnx|0843578fa3e1c386a3be5250ccb13cc8836d062876a34756f380a2e371e86a75
tinyclip/tokenizer.json|$HF/$CLIP_REPO/resolve/$CLIP_REV/tokenizer.json|6d9109cc838977f3ca94a379eec36aecc7c807e1785cd729660ca2fc0171fb35
face/detector.onnx|https://media.githubusercontent.com/media/opencv/opencv_zoo/$YUNET_REV/models/face_detection_yunet/face_detection_yunet_2026may.onnx|ebafce4e3c118d6554634be5c27ab333b4c047a9a8c3faf1d7cf93101c22f0f0
face/embedder.onnx|$HF/fal/AuraFace-v1/resolve/$AURAFACE_REV/glintr100.onnx|a7933ea5330113b01c9b60351d8f4c33003f145d8470ac5f0e52ee2effe25c60
face/LICENSE-YuNet|https://raw.githubusercontent.com/opencv/opencv_zoo/$YUNET_REV/models/face_detection_yunet/LICENSE|c83b8120c50ccbd4c4f96edf53141bdd566ebb8f8e9227e415326aa1b1aba958
face/LICENSE-AuraFace|$HF/fal/AuraFace-v1/resolve/$AURAFACE_REV/LICENSE.md|609e2cb599f84aaa41d8ef29d8fdb04d164fab22e8d9292ca34a599d0f56a338
"
# Extracted encoders: name|sha256
EXTRACTED="
tinyclip/image.onnx|4752caf381efec6cf53d42f4191637ff1b48a06e4bdd4d277328e3e7dd4add9d
tinyclip/text.onnx|fff7dd47ff2ae0fadccc7bb662e51e476993a23b74db3bf70e9ed0075f372711
"

check_sum() {
	[ "$(sha256sum "$1" | awk '{print $1}')" = "$2" ]
}

DL="$WORK/download"
mkdir -p "$DL"
if command -v flock >/dev/null 2>&1; then
	exec 6>"$WORK/.runs.lock"
	flock -x 6
	for _old in "$WORK"/run.*; do
		[ -d "$_old" ] || continue
		if [ ! -e "$_old/.active.lock" ] || flock -n "$_old/.active.lock" true 2>/dev/null; then
			chmod -R u+w "$_old" 2>/dev/null || true
			rm -rf "$_old"
		fi
	done
	RUN_WORK="$(mktemp -d "$WORK/run.XXXXXX")"
	exec 7>"$RUN_WORK/.active.lock"
	flock -x 7
	flock -u 6
	exec 6>&-
else
	RUN_WORK="$(mktemp -d "$WORK/run.XXXXXX")"
fi
chmod 0755 "$RUN_WORK"
STAGE="$RUN_WORK/stage/models"
trap 'rm -rf "$RUN_WORK"' EXIT
mkdir -p "$STAGE/potion-base-8M" "$STAGE/tinyclip"

# Key cached downloads by their pinned sha256 digest so concurrent builds with
# different pins never overwrite or copy each other's cached blobs.
echo "$DOWNLOADS" | while IFS='|' read -r name url sum; do
	[ -n "$name" ] || continue
	dest="$DL/$sum"
	if [ -f "$dest" ] && check_sum "$dest" "$sum"; then
		continue
	fi
	echo "Fetching $name …"
	part="$RUN_WORK/dl.part"
	rm -f "$part"
	curl -fsSL --retry 3 -o "$part" "$url" || { rm -f "$part"; exit 1; }
	check_sum "$part" "$sum" || { echo "ERROR: $name does not match its pinned sha256" >&2; rm -f "$part"; exit 1; }
	chmod 0644 "$part"
	mv -f "$part" "$dest"
done

mkdir -p "$RUN_WORK/src"
echo "$DOWNLOADS" | while IFS='|' read -r name _url sum; do
	[ -n "$name" ] || continue
	case "$name" in
		src/*)
			target="$RUN_WORK/$name"
			;;
		*)
			target="$STAGE/$name"
			;;
	esac
	mkdir -p "$(dirname "$target")"
	cp "$DL/$sum" "$target"
	check_sum "$target" "$sum" || { echo "ERROR: staged $name does not match its pinned sha256" >&2; exit 1; }
done

EXTRACT_PY='
import sys, onnx.utils as u
src, out = sys.argv[1], sys.argv[2]
u.extract_model(src + "/model_int8.onnx", out + "/image.onnx", ["pixel_values"], ["image_embeds"])
u.extract_model(src + "/model.onnx", out + "/text.onnx", ["input_ids", "attention_mask"], ["text_embeds"])
'
if python3 -c "import onnx, sys; sys.exit(0 if onnx.__version__ == '$ONNX_VERSION' else 1)" 2>/dev/null; then
	python3 -I -c "$EXTRACT_PY" "$RUN_WORK/src" "$STAGE/tinyclip"
elif command -v podman >/dev/null 2>&1; then
	echo "Extracting the TinyCLIP encoders in $PYTHON_IMAGE …"
	podman run --rm --network=host --security-opt label=disable \
		-v "$RUN_WORK/src:/src:ro" -v "$STAGE/tinyclip:/out" "$PYTHON_IMAGE" \
		sh -c "pip install -q --no-cache-dir onnx==$ONNX_VERSION && python -I -c '$EXTRACT_PY' /src /out"
else
	echo "ERROR: extracting the encoders needs python3 with onnx==$ONNX_VERSION, or podman" >&2
	exit 1
fi

echo "$EXTRACTED" | while IFS='|' read -r name sum; do
	[ -n "$name" ] || continue
	check_sum "$STAGE/$name" "$sum" || { echo "ERROR: extracted $name does not match its pinned sha256" >&2; exit 1; }
done

cat > "$STAGE/SOURCES.txt" <<EOF
Models in this folder:

potion-base-8M — Model2Vec static embeddings by Minish Lab (MIT)
  $HF/minishlab/potion-base-8M (revision $M2V_REV)

tinyclip — TinyCLIP-ViT-40M-32-Text-19M-LAION400M by the TinyCLIP authors (MIT)
  $HF/wkcn/TinyCLIP-ViT-40M-32-Text-19M-LAION400M
  ONNX export: $HF/$CLIP_REPO (revision $CLIP_REV)
  image.onnx is the image encoder cut out of onnx/model_int8.onnx and
  text.onnx the text encoder cut out of onnx/model.onnx (float32), both
  with onnx $ONNX_VERSION.

face/detector.onnx — YuNet face detector by Shiqi Yu (MIT)
  https://github.com/opencv/opencv_zoo/tree/$YUNET_REV/models/face_detection_yunet
  face_detection_yunet_2026may.onnx, licence in face/LICENSE-YuNet.

face/embedder.onnx — AuraFace-v1 by fal (Apache-2.0)
  $HF/fal/AuraFace-v1 (revision $AURAFACE_REV)
  glintr100.onnx, ResNet100 ArcFace embedder; licence in face/LICENSE-AuraFace.
  Only the recognition graph is shipped; the other files in that repository
  are InsightFace models under non-commercial terms and are not included.
EOF

mkdir -p "$OUT"
# Keep output temporaries inside a lock-protected directory on OUT's filesystem
# so SIGKILLed runs are reclaimed on the next invocation.
if command -v flock >/dev/null 2>&1; then
	exec 6>"$OUT/.models-tmp.lock"
	flock -x 6
	for _old in "$OUT"/.tmp-models.*; do
		[ -d "$_old" ] || continue
		if [ ! -e "$_old/.active.lock" ] || flock -n "$_old/.active.lock" true 2>/dev/null; then
			rm -rf "$_old"
		fi
	done
	OUT_TMP="$(mktemp -d "$OUT/.tmp-models.XXXXXX")"
	exec 8>"$OUT_TMP/.active.lock"
	flock -x 8
	flock -u 6
	exec 6>&-
else
	OUT_TMP="$(mktemp -d "$OUT/.tmp-models.XXXXXX")"
fi
trap 'rm -rf "$RUN_WORK" "$OUT_TMP"' EXIT
echo "Packing $STAGE -> $TARBALL …"
tmp_tar="$RUN_WORK/models.tar"
tmp="$OUT_TMP/models-pack.tar.zst"
tmp_stamp="$OUT_TMP/models-pack.tar.zst.sha256"
tar -C "$RUN_WORK/stage" -cf "$tmp_tar" models
zstd -19 -T0 -q -f -o "$tmp" "$tmp_tar"
rm -f "$tmp_tar"
_sha="$(sha256sum "$tmp" | awk '{print $1}')"
printf '%s  %s\n' "$_sha" "$(basename "$TARBALL")" >"$tmp_stamp"
publish_pack() {
	chmod 0644 "$tmp" "$tmp_stamp"
	rm -f "$STAMP"
	mv -f "$tmp" "$TARBALL"
	mv -f "$tmp_stamp" "$STAMP"
}
if command -v flock >/dev/null 2>&1; then
	(
		exec 9>"$OUT/.models-pack.publish.lock"
		flock -x 9
		publish_pack
	)
else
	publish_pack
fi

_size="$(du -h "$TARBALL" | awk '{print $1}')"
echo "built $TARBALL ($_size)"
echo "checksum: $(cat "$STAMP")"
