#!/usr/bin/env bash
# Dev copy of the helper programs and search models Luna's System check looks
# for, so a dev lunad reports them as working. Everything lands in
# $LUNA_DATA_DIR/tools and $LUNA_DATA_DIR/models (gitignored), no root needed:
#
#   smartctl, heif-convert   unpacked from Ubuntu/Debian .deb files (apt-get download)
#   luna-clip                os/clip/luna-clip.cpp built against ONNX Runtime
#                            (header + library from the Microsoft.ML.OnnxRuntime NuGet package)
#   models/                  the search models pack (make models-pack output)
#
# Then run lunad with PATH and LUNA_CLIP_BIN from `make dev` / `make dev-daemon`.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DATA_DIR="${LUNA_DATA_DIR:-$ROOT/dev}"
TOOLS="$DATA_DIR/tools"
ORT_VERSION="${ORT_VERSION:-1.22.0}"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

mkdir -p "$TOOLS/bin" "$TOOLS/ort/include" "$TOOLS/ort/lib"

if [ ! -x "$TOOLS/bin/smartctl" ] || [ ! -x "$TOOLS/bin/heif-convert" ]; then
  echo "==> smartctl and heif-convert"
  command -v apt-get >/dev/null || { echo "apt-get not found: install smartmontools and libheif-examples with your package manager instead" >&2; exit 1; }
  (cd "$WORK" && apt-get download smartmontools libheif-examples)
  for deb in "$WORK"/*.deb; do dpkg -x "$deb" "$TOOLS/root"; done
  ln -sf ../root/usr/sbin/smartctl "$TOOLS/bin/smartctl"
  ln -sf ../root/usr/bin/heif-convert "$TOOLS/bin/heif-convert"
fi

if [ ! -x "$TOOLS/bin/luna-clip" ]; then
  echo "==> luna-clip (ONNX Runtime $ORT_VERSION)"
  curl -fsSL -o "$WORK/ort.nupkg" "https://www.nuget.org/api/v2/package/Microsoft.ML.OnnxRuntime/$ORT_VERSION"
  unzip -o -j -q "$WORK/ort.nupkg" "build/native/include/*" -d "$TOOLS/ort/include"
  unzip -o -j -q "$WORK/ort.nupkg" "runtimes/linux-x64/native/libonnxruntime.so" -d "$TOOLS/ort/lib"
  ln -sf libonnxruntime.so "$TOOLS/ort/lib/libonnxruntime.so.1"
  g++ -O2 -std=c++17 -Wall -Werror -I"$TOOLS/ort/include" "$ROOT/os/clip/luna-clip.cpp" \
    -Wl,-rpath,'$ORIGIN/../ort/lib' -L"$TOOLS/ort/lib" -l:libonnxruntime.so -o "$TOOLS/bin/luna-clip"
fi

if [ ! -f "$DATA_DIR/models/tinyclip/image.onnx" ]; then
  echo "==> search models"
  [ -f "$ROOT/os/dist/models-pack.tar.zst" ] || sh "$ROOT/scripts/build-models-pack.sh"
  zstd -dc "$ROOT/os/dist/models-pack.tar.zst" | tar -x -C "$DATA_DIR"
fi

echo "==> done: $TOOLS/bin and $DATA_DIR/models are ready"
