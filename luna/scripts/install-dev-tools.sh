#!/usr/bin/env bash
# Dev copy of the helper programs and models Luna's System check looks for, so
# a dev lunad reports them as working. Everything lands in $LUNA_DATA_DIR/tools
# and $LUNA_DATA_DIR/models (gitignored), no root needed:
#
#   smartctl, heif-convert   already installed ones are used; missing ones are unpacked
#                            from the distro's package (apt, dnf or pacman) without root
#   luna-clip, luna-face     os/clip/luna-clip.cpp and os/face/luna-face.cpp built
#                            against ONNX Runtime (header + library from the
#                            Microsoft.ML.OnnxRuntime NuGet package)
#   models/                  the models pack (make models-pack output)
#
# Then run lunad with PATH, LUNA_CLIP_BIN and LUNA_FACE_BIN from `make dev` /
# `make dev-daemon`.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DATA_DIR="${LUNA_DATA_DIR:-$ROOT/dev}"
TOOLS="$DATA_DIR/tools"
ORT_VERSION="${ORT_VERSION:-1.24.4}"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

mkdir -p "$TOOLS/bin" "$TOOLS/ort/include" "$TOOLS/ort/lib"

# Fetch distro packages into $1 without root. Prints nothing; fails if the
# package manager isn't one we know.
fetch_packages() {
  local dest="$1"; shift
  mkdir -p "$dest" "$TOOLS/root"
  if command -v apt-get >/dev/null; then          # Debian, Ubuntu, Mint
    (cd "$dest" && apt-get download "$@")
    for f in "$dest"/*.deb; do dpkg -x "$f" "$TOOLS/root"; done
  elif command -v dnf >/dev/null; then            # Fedora, RHEL
    dnf download --resolve --destdir "$dest" "$@"
    for f in "$dest"/*.rpm; do (cd "$TOOLS/root" && rpm2cpio "$f" | cpio -idmu --quiet); done
  elif command -v pacman >/dev/null; then         # Arch, Manjaro
    # -Sp only prints download URLs, so it needs no root.
    pacman -Sp --noconfirm "$@" | while read -r url; do
      curl -fsSL -o "$dest/$(basename "$url")" "$url"
    done
    for f in "$dest"/*.pkg.tar.*; do tar -xf "$f" -C "$TOOLS/root" --exclude='.*'; done
  else
    return 1
  fi
}

# Package names differ: smartmontools everywhere; the HEIF tools are
# libheif-examples (Debian), libheif-tools (Fedora), libheif (Arch).
heif_pkg() {
  if command -v dnf >/dev/null; then echo libheif-tools
  elif command -v pacman >/dev/null; then echo libheif
  else echo libheif-examples; fi
}

# Programs already on PATH win; only fetch what is missing.
want=()
have_heif() { command -v heif-dec >/dev/null || command -v heif-convert >/dev/null; }
command -v smartctl >/dev/null || [ -x "$TOOLS/bin/smartctl" ] || want+=(smartmontools)
have_heif || [ -x "$TOOLS/bin/heif-convert" ] || [ -x "$TOOLS/bin/heif-dec" ] || want+=($(heif_pkg))
if [ ${#want[@]} -gt 0 ]; then
  echo "==> ${want[*]}"
  fetch_packages "$WORK/pkgs" "${want[@]}" \
    || { echo "No apt, dnf or pacman found: install ${want[*]} with your package manager instead" >&2; exit 1; }
  # Wrappers, so libraries unpacked next to the tools are found. System
  # libraries still win: ours are only appended to the search path.
  for prog in usr/sbin/smartctl usr/bin/smartctl usr/bin/heif-convert usr/bin/heif-dec; do
    [ -x "$TOOLS/root/$prog" ] || continue
    name="$(basename "$prog")"
    rm -f "$TOOLS/bin/$name"
    cat >"$TOOLS/bin/$name" <<WRAP
#!/bin/sh
here="\$(cd "\$(dirname "\$0")/.." && pwd)/root"
export LD_LIBRARY_PATH="\${LD_LIBRARY_PATH:+\$LD_LIBRARY_PATH:}\$here/usr/lib:\$here/usr/lib64:\$here/usr/lib/x86_64-linux-gnu"
exec "\$here/$prog" "\$@"
WRAP
    chmod +x "$TOOLS/bin/$name"
  done
  for prog in "$TOOLS"/bin/smartctl "$TOOLS"/bin/heif-*; do
    [ -e "$prog" ] || continue
    if ! "$prog" --version >/dev/null 2>&1; then
      echo "warning: $(basename "$prog") does not run here; install the package with your package manager instead" >&2
    fi
  done
fi

need_clip=0
if [ ! -x "$TOOLS/bin/luna-clip" ] \
  || [ "$(cat "$TOOLS/ort/VERSION" 2>/dev/null || true)" != "$ORT_VERSION" ] \
  || [ "$ROOT/os/clip/luna-clip.cpp" -nt "$TOOLS/bin/luna-clip" ]; then
  need_clip=1
fi
need_face=0
if [ ! -x "$TOOLS/bin/luna-face" ] \
  || [ "$(cat "$TOOLS/ort/VERSION" 2>/dev/null || true)" != "$ORT_VERSION" ] \
  || [ "$ROOT/os/face/luna-face.cpp" -nt "$TOOLS/bin/luna-face" ]; then
  need_face=1
fi
if [ "$need_clip" = 1 ] || [ "$need_face" = 1 ]; then
  case "$(uname -m)" in
    x86_64) ort_rid=linux-x64 ;;
    aarch64) ort_rid=linux-arm64 ;;
    *) echo "luna-clip and luna-face require ONNX Runtime for x86-64 or ARM64 Linux" >&2; exit 1 ;;
  esac
  echo "==> ONNX Runtime helpers (version $ORT_VERSION)"
  if [ "$need_clip" = 1 ] \
    || [ "$(cat "$TOOLS/ort/VERSION" 2>/dev/null || true)" != "$ORT_VERSION" ] \
    || [ ! -f "$TOOLS/ort/include/onnxruntime_c_api.h" ]; then
    curl -fsSL -o "$WORK/ort.nupkg" "https://www.nuget.org/api/v2/package/Microsoft.ML.OnnxRuntime/$ORT_VERSION"
    rm -rf "$TOOLS/ort/include" "$TOOLS/ort/lib"
    mkdir -p "$TOOLS/ort/include" "$TOOLS/ort/lib"
    unzip -o -j -q "$WORK/ort.nupkg" "build/native/include/*" -d "$TOOLS/ort/include"
    unzip -o -j -q "$WORK/ort.nupkg" "runtimes/$ort_rid/native/libonnxruntime.so" -d "$TOOLS/ort/lib"
    ln -sf libonnxruntime.so "$TOOLS/ort/lib/libonnxruntime.so.1"
  fi
  if [ "$need_clip" = 1 ]; then
    g++ -O2 -std=c++17 -Wall -Werror -I"$TOOLS/ort/include" "$ROOT/os/clip/luna-clip.cpp" \
      -Wl,-rpath,'$ORIGIN/../ort/lib' -L"$TOOLS/ort/lib" -l:libonnxruntime.so -o "$TOOLS/bin/luna-clip.new"
    mv "$TOOLS/bin/luna-clip.new" "$TOOLS/bin/luna-clip"
  fi
  if [ "$need_face" = 1 ]; then
    g++ -O2 -std=c++17 -Wall -Werror -I"$TOOLS/ort/include" "$ROOT/os/face/luna-face.cpp" \
      -Wl,-rpath,'$ORIGIN/../ort/lib' -L"$TOOLS/ort/lib" -l:libonnxruntime.so -o "$TOOLS/bin/luna-face.new"
    mv "$TOOLS/bin/luna-face.new" "$TOOLS/bin/luna-face"
  fi
  printf '%s\n' "$ORT_VERSION" > "$TOOLS/ort/VERSION"
fi

if [ ! -f "$DATA_DIR/models/tinyclip/image.onnx" ] || [ ! -f "$DATA_DIR/models/face/embedder.onnx" ]; then
  echo "==> models"
  if [ ! -f "$ROOT/os/dist/models-pack.tar.zst" ] \
    || ! zstd -dc "$ROOT/os/dist/models-pack.tar.zst" | tar -t 2>/dev/null | grep -Fx 'models/face/embedder.onnx' >/dev/null; then
    sh "$ROOT/scripts/build-models-pack.sh"
  fi
  zstd -dc "$ROOT/os/dist/models-pack.tar.zst" | tar -x -C "$DATA_DIR"
fi

echo "==> done: $TOOLS/bin and $DATA_DIR/models are ready"
