#!/usr/bin/env bash
# Bootstrap the local lunad + Vite development stack.
set -euo pipefail

# GNU Make invokes recursive recipes in dry-run, query, and touch mode.
make_options="${MAKEFLAGS:-}"
short_make_options="${make_options%% *}"
if [[ "$short_make_options" != -* && "$short_make_options" == *[nqt]* ]]; then
  exit 0
fi

export PATH="$PATH:/usr/local/sbin:/usr/sbin:/sbin"

root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"
data_dir="$(realpath -m "${LUNA_DATA_DIR:-$root/dev}")"
toolchain="$data_dir/toolchain"
make_cmd="${MAKE:-make}"
# Match the Luna CI toolchains and keep the checksums in sync with the pins.
node_version=26.13.1
rust_version=1.99.0
rustup_version=1.29.1

case "$(uname -s)/$(uname -m)" in
  Linux/aarch64)
    node_arch=arm64
    rust_target=aarch64-unknown-linux-gnu
    node_sha=89e1853138db51e8b82d3e98ba9c0d3f2956a28e5e55ea1b7e12d25aae92d5dd
    rustup_sha=15f6e4ce9f583b929c996c91562bad6d4454f3281de858b02cdfdef615fac433
    ;;
  Linux/x86_64)
    node_arch=x64
    rust_target=x86_64-unknown-linux-gnu
    node_sha=5c063e46bab0fbc1c17cc445d7ff129cbdcd0471be6ed83b6ab864f8143bc864
    rustup_sha=dda7234360b7f578ca8b0ddcb80145646fa61a67c1720a5abc7051b35c9fcb71
    ;;
  *) echo "Luna's dev installer requires ARM64 or x86-64 Linux." >&2; exit 1 ;;
esac

mkdir -p "$toolchain"
echo "==> Luna dev dependencies ($rust_target)"
# Serialise installs for this data directory, including pack extraction.
exec 9>"$toolchain/install.lock"
flock 9

packages=()
need() {
  if ! command -v "$1" >/dev/null; then
    packages+=("$2")
  fi
}

if command -v apt-get >/dev/null; then
  manager=apt-get
  need g++ build-essential; need gcc build-essential
  need xz xz-utils
  need tesseract tesseract-ocr
  need ffmpeg ffmpeg; need ffprobe ffmpeg
  heif_package=libheif-examples
elif command -v dnf >/dev/null; then
  manager=dnf
  need g++ gcc-c++
  need gcc gcc
  need xz xz
  need tesseract tesseract
  need ffmpeg ffmpeg-free; need ffprobe ffmpeg-free
  heif_package=libheif-tools
else
  echo "Luna's dev installer supports apt and dnf distributions." >&2
  exit 1
fi

# Use system packages for the HEIF decoder plugins and runtime libraries.
if ! command -v heif-dec >/dev/null && ! command -v heif-convert >/dev/null; then
  packages+=("$heif_package")
fi
need smartctl smartmontools
need pdftotext poppler-utils; need pdftoppm poppler-utils
need pkg-config pkg-config
need curl curl
need unzip unzip
need zstd zstd
need python3 python3
need podman podman

if (( ${#packages[@]} )); then
  as_root=()
  (( EUID == 0 )) || as_root=(sudo)
  if [[ "$manager" == apt-get ]]; then
    "${as_root[@]}" apt-get update
  fi
  "${as_root[@]}" "$manager" install -y ca-certificates "${packages[@]}"
fi

work="$(mktemp -d "$toolchain/.install.XXXXXX")"
trap 'rm -rf "$work"' EXIT
download() {
  curl -fsSL --retry 3 --proto '=https' -o "$2" "$1"
  if ! echo "$3  $2" | sha256sum --check --status; then
    echo "Checksum verification failed for $1" >&2
    return 1
  fi
}

export PATH="$toolchain/node/bin:$toolchain/rust/bin:$PATH"
if ! command -v npm >/dev/null || ! node -e 'process.exit(Number(process.versions.node.split(".")[0]) < 26 ? 1 : 0)' 2>/dev/null; then
  echo "==> Node $node_version"
  download "https://nodejs.org/dist/v$node_version/node-v$node_version-linux-$node_arch.tar.xz" "$work/node.tar.xz" "$node_sha"
  mkdir "$work/node"
  tar -xJf "$work/node.tar.xz" --strip-components=1 -C "$work/node"
  rm -rf "$toolchain/node"
  mv "$work/node" "$toolchain/node"
fi

# Reuse an installed Rust toolchain when it meets the workspace MSRV.
rustc_version="$(rustc --version 2>/dev/null | awk '{ print $2 }' || true)"
if [[ -z "$rustc_version" || "$(printf '%s\n' "$rust_version" "$rustc_version" | sort -V | head -1)" != "$rust_version" ]] || ! command -v cargo >/dev/null; then
  echo "==> Rust $rust_version"
  if rustup run "$rust_version" rustc --version >/dev/null 2>&1; then
    rustc_path="$(rustup which --toolchain "$rust_version" rustc)"
  else
    download "https://static.rust-lang.org/rustup/archive/$rustup_version/$rust_target/rustup-init" "$work/rustup-init" "$rustup_sha"
    chmod +x "$work/rustup-init"
    RUSTUP_HOME="$toolchain/rustup" CARGO_HOME="$toolchain/cargo" \
      "$work/rustup-init" -y --no-modify-path --profile minimal --default-toolchain "$rust_version"
    rustc_path="$toolchain/rustup/toolchains/$rust_version-$rust_target/bin/rustc"
  fi
  ln -sfn "$(dirname "$(dirname "$rustc_path")")" "$toolchain/rust"
fi

# Refresh the Vite dependencies and build the daemon with its embedded UI.
"$make_cmd" web-deps DATA_DIR="$data_dir" PM=npm
"$make_cmd" build-daemon DATA_DIR="$data_dir" PM=npm
"$make_cmd" dev-tools DATA_DIR="$data_dir" PM=npm
if [[ ! -s "$data_dir/eurooffice/pack-inputs.sha256" ]]; then
  "$make_cmd" eurooffice DATA_DIR="$data_dir" PM=npm
fi
if [[ ! -s "$data_dir/drawio/pack.json" ]]; then
  "$make_cmd" drawio DATA_DIR="$data_dir" PM=npm
fi

echo "==> Ready. Start Luna with make dev (use the same DATA_DIR if overridden)."
