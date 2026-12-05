#!/usr/bin/env bash
# Extract EuroOffice static web assets into Luna's data dir, generate the font
# metrics sdkjs needs (the image only produces them at first boot), and fetch
# the x2t.wasm converter the browser uses instead of a Document Server.
# Requires podman (or docker). LUNA_DATA_DIR defaults to luna/dev.
#
# EUROOFFICE_IN_IMAGE=<documentserver dir>: the script already runs INSIDE the
# pinned image (the release tool's pack job), so it copies from that dir and
# runs the font generator directly instead of driving podman.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DATA_DIR="${LUNA_DATA_DIR:-$ROOT/dev}"
# Digest-pinned (matches the Makefile's DS_IMAGE; :latest floats) — bump via
# `skopeo inspect docker://ghcr.io/euro-office/documentserver:<tag>` -> .Digest.
IMAGE="${EUROOFFICE_IMAGE:-ghcr.io/euro-office/documentserver@sha256:889e681923d2dcc8bdfb92fe128d10e185fcff880d302b6a0c0c7bf339499290}"
FINAL_DEST="$DATA_DIR/eurooffice"
STAGE=""
# The converter is pinned by version AND by its sha512, kept here in the repo.
# The .sha512 file next to the zip on GitHub comes from the same release, so it
# only proves the download wasn't truncated; the pin below is what proves it is
# the reviewed file. Bump both together (and check the new value against the
# release's published .sha512). Overriding X2T_VERSION needs X2T_SHA512 too.
X2T_VERSION="${X2T_VERSION:-v9.3.0+0}"
X2T_SHA512="${X2T_SHA512:-e82fbf21fcdcff2cbaca5b9a49c3a3d6bc5f5f02ba9b704a7384ceb91e17e979bf7659aaf59f677edf319fde91dd847b419e018f58f38eb1df6ab433a6cd207c}"
X2T_URL="https://github.com/cryptpad/onlyoffice-x2t-wasm/releases/download/${X2T_VERSION}/x2t.zip"
# Extra fonts bundled into the EuroOffice pack (not in the upstream image).
# Pinned by sha256; update the pin whenever the archive changes.
TIMES_NEWER_ROMAN_URL="${TIMES_NEWER_ROMAN_URL:-https://timesnewerroman.com/assets/TimesNewerRoman.zip}"
TIMES_NEWER_ROMAN_SHA256="${TIMES_NEWER_ROMAN_SHA256:-2f4d66839d5b72105269d3a9d019ec19f0946280b33b2437460364c0d98dadba}"
RUNTIME="${OCI_RUNTIME:-podman}"
IN_IMAGE="${EUROOFFICE_IN_IMAGE:-}"
DS=/var/www/euro-office/documentserver
[ -z "$IN_IMAGE" ] || DS="$IN_IMAGE"

cid=""
tmp_tnr_zip=""
tmp_zip=""
tmp_sum=""
cleanup() {
  rm -f "$tmp_tnr_zip" "$tmp_zip" "$tmp_sum"
  if [[ -n "$STAGE" && -e "$STAGE" ]]; then
    chmod -R u+w "$STAGE" 2>/dev/null || true
    rm -rf "$STAGE"
  fi
  if [[ -n "$cid" ]]; then
    $RUNTIME rm -f "$cid" >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT

if [[ -n "$IN_IMAGE" ]]; then
  # cpout <path under documentserver> <destination>
  cpout() { cp -a "$DS/$1" "$2"; }
else
  echo "Pulling $IMAGE …"
  $RUNTIME pull "$IMAGE"
  cid="$($RUNTIME create "$IMAGE")"
  cpout() { $RUNTIME cp "$cid:$DS/$1" "$2"; }
fi

# Build into a staging directory next to FINAL_DEST and swap it in only after
# font generation, api.js version stamping, precompression, and pack-inputs
# stamping all finish, so a live lunad never observes an unstamped or partial pack.
mkdir -p "$DATA_DIR"
STAGE="$(mktemp -d "$DATA_DIR/.eurooffice.stage.XXXXXX")"
chmod 0755 "$STAGE"
DEST="$STAGE"
echo "Copying web-apps + sdkjs + fonts inputs into $DEST …"
cpout web-apps "$DEST/web-apps"
cpout sdkjs "$DEST/sdkjs"
cpout dictionaries "$DEST/dictionaries" 2>/dev/null || true
# core-fonts are the TTFs the browser-side wasm converter needs — not optional.
cpout core-fonts "$DEST/core-fonts"

# Make the copy writable so the next run (and `rm`) can replace it.
chmod -R u+w "$DEST"

echo "Fetching Times Newer Roman font …"
tmp_tnr_zip="$(mktemp)"
curl -fsSL --proto '=https' --tlsv1.2 "$TIMES_NEWER_ROMAN_URL" -o "$tmp_tnr_zip"
tnr_actual="$(sha256sum "$tmp_tnr_zip" | awk '{print $1}')"
if [[ "$tnr_actual" != "$TIMES_NEWER_ROMAN_SHA256" ]]; then
  echo "ERROR: TimesNewerRoman.zip sha256 mismatch (pinned $TIMES_NEWER_ROMAN_SHA256, got $tnr_actual)" >&2
  exit 1
fi
TNR_DIR="$DEST/core-fonts/times-newer-roman"
mkdir -p "$TNR_DIR"
python3 - "$tmp_tnr_zip" "$TNR_DIR" <<'PY'
import os, stat, sys, zipfile
from pathlib import Path

archive, out_dir = Path(sys.argv[1]), Path(sys.argv[2])
expected = [
    "TimesNewerRoman-Regular.otf",
    "TimesNewerRoman-Bold.otf",
    "TimesNewerRoman-Italic.otf",
    "TimesNewerRoman-BoldItalic.otf",
    "TimesNewerLicense.pdf",
]
with zipfile.ZipFile(archive) as zf:
    for name in expected:
        try:
            info = zf.getinfo(name)
        except KeyError:
            raise SystemExit(f"ERROR: expected {name} inside TimesNewerRoman.zip")
        if info.is_dir() or stat.S_ISLNK(info.external_attr >> 16):
            raise SystemExit(f"ERROR: unexpected entry type for {name} in TimesNewerRoman.zip")
        dest = out_dir / name
        dest.write_bytes(zf.read(info))
        os.chmod(dest, 0o644)
PY

# Keep AGPL notices with the assets: copy any license/notice files the image
# ships at the documentserver root (best effort — names vary by release).
for f in LICENSE LICENSE.txt license.txt license.html AGPL-3.0.txt COPYING NOTICE 3rdPartyLicenses.txt ThirdPartyNotices.txt; do
  cpout "$f" "$DEST/$f" 2>/dev/null || true
done
# The image ships no top-level license file, and we ship this pack in the
# install ISO — always drop the AGPL text + attribution at the pack root.
cp "$ROOT/web/public/licenses/agpl-3.0.txt" "$DEST/AGPL-3.0.txt"
cat > "$DEST/NOTICE" <<'EOF'
EuroOffice office suite — AGPL-3.0
Derived from ONLYOFFICE DocumentServer (C) Ascensio System SIA.
Editor assets (web-apps, sdkjs, fonts, dictionaries) extracted from
ghcr.io/euro-office/documentserver. x2t.wasm OOXML converter from
github.com/cryptpad/onlyoffice-x2t-wasm (AGPL-3.0).
Corresponding source for EuroOffice and x2t.wasm:
github.com/ONLYOFFICE/DocumentServer and the linked repos in
luna/docs/THIRD_PARTY_EUROOFFICE.md.

Times Newer Roman — GPL-2.0
Created by MSCHF, derived from Nimbus Roman No.9 L by (URW)++ Design &
Development, downloaded from https://timesnewerroman.com/. The unmodified
upstream OTF files and TimesNewerLicense.pdf ship directly in
core-fonts/times-newer-roman/.
EOF

API="$DEST/web-apps/apps/api/documents/api.js"
if [[ ! -f "$API" ]]; then
  echo "ERROR: expected $API after extract" >&2
  exit 1
fi

echo "Generating font metrics + thumbnails (one-shot in the image, no daemon)…"
# Mirrors the image's own documentserver-generate-allfonts.sh. allfontsgen
# silently emits zero font files (still exit 0) when pointed at the bind
# mount or a missing --input dir, so it runs against the image's own paths
# exactly like the stock script and the results are copied out.
# It runs with --network=none: the tool is offline, and this skips rootless
# networking (pasta needs /dev/net/tun, which some build hosts lack).
# allthemesgen failures (mobile thumbnail sizes) are tolerated — the desktop
# editor doesn't need them.
#
# The container runs as root so allfontsgen can read the image's paths. With
# rootless podman that root is already the invoking user on the host; with
# docker or rootful podman it is real root, so the script hands /out back to
# the invoking user at the end (CHOWN_TO) instead of leaving root-owned files.
CHOWN_TO=""
if [[ "$(id -u)" != 0 ]] && \
   [[ "$($RUNTIME info --format '{{.Host.Security.Rootless}}' 2>/dev/null || echo false)" != true ]]; then
  CHOWN_TO="$(id -u):$(id -g)"
fi
GEN='
set -e
DIR=${DS_DIR:-/var/www/euro-office/documentserver}
export LD_LIBRARY_PATH=$DIR/server/FileConverter/bin:$LD_LIBRARY_PATH
# Stage extra bundled fonts inside the container filesystem: allfontsgen
# skips files pointed at a bind mount directly, so copy them into Data/custom-fonts.
rm -rf "$DIR/../Data/custom-fonts/times-newer-roman"
mkdir -p "$DIR/../Data/custom-fonts/times-newer-roman"
cp "$OUT/core-fonts/times-newer-roman"/*.otf "$DIR/../Data/custom-fonts/times-newer-roman/"
INPUTS="--input=$DIR/core-fonts"
# custom-fonts exists in upstream DS images; a missing --input dir makes
# allfontsgen skip the web-font output entirely (still exit 0).
[ -d "$DIR/../Data/custom-fonts" ] && INPUTS="$INPUTS --input=$DIR/../Data/custom-fonts"
# shellcheck disable=SC2086
"$DIR/server/tools/allfontsgen" \
  $INPUTS \
  --allfonts-web="$DIR/sdkjs/common/AllFonts.js" \
  --allfonts="$DIR/server/FileConverter/bin/AllFonts.js" \
  --images="$DIR/sdkjs/common/Images" \
  --selection="$DIR/server/FileConverter/bin/font_selection.bin" \
  --output-web="$DIR/fonts" \
  --use-system="true" \
  --use-system-user-fonts="false"
cp "$DIR/sdkjs/common/AllFonts.js" "$OUT/sdkjs/common/AllFonts.js"
cp "$DIR/server/FileConverter/bin/AllFonts.js" "$OUT/AllFonts.bin.js"
cp "$DIR/server/FileConverter/bin/font_selection.bin" "$OUT/font_selection.bin"
mkdir -p "$OUT/fonts"
cp -r "$DIR"/fonts/. "$OUT/fonts/"
# allfontsgen also writes the font-list sprite (fonts_thumbnail*.png +
# .png.bin) into --images; the font dropdown fetches it and crashes hard on
# a 404, so it must ship. Merge (not replace) — the stock sdkjs Images dir
# holds cursors/icons the editor also needs.
mkdir -p "$OUT/sdkjs/common/Images"
cp -r "$DIR"/sdkjs/common/Images/. "$OUT/sdkjs/common/Images/"
"$DIR/server/tools/allthemesgen" \
  --converter-dir="$DIR/server/FileConverter/bin" \
  --src="$OUT/sdkjs/slide/themes" \
  --output="$OUT/sdkjs/common/Images" || true
[ -z "$CHOWN_TO" ] || chown -R "$CHOWN_TO" "$OUT"
'
if [[ -n "$IN_IMAGE" ]]; then
  DS_DIR="$DS" OUT="$DEST" CHOWN_TO="" sh -c "$GEN"
else
  $RUNTIME run --rm --network=none --user 0 --entrypoint /bin/sh \
    -e CHOWN_TO="$CHOWN_TO" -e OUT=/out \
    -v "$DEST:/out" \
    "$IMAGE" -c "$GEN"
fi
rm -f "$DEST"/fonts/*.gz "$DEST"/sdkjs/common/AllFonts.js.gz 2>/dev/null || true

if [[ ! -f "$DEST/sdkjs/common/AllFonts.js" ]]; then
  echo "ERROR: font generation did not produce sdkjs/common/AllFonts.js" >&2
  exit 1
fi
if [[ ! -d "$DEST/fonts" || -z "$(ls -A "$DEST/fonts" 2>/dev/null)" ]]; then
  echo "ERROR: font generation did not produce $DEST/fonts" >&2
  exit 1
fi
if [[ ! -f "$DEST/sdkjs/common/Images/fonts_thumbnail.png.bin" ]]; then
  echo "ERROR: font-list sprite (fonts_thumbnail.png.bin) missing — the font" >&2
  echo "dropdown will crash the editor. Check the allfontsgen step above." >&2
  exit 1
fi
if ! grep -Fq '"Times Newer Roman"' "$DEST/sdkjs/common/AllFonts.js"; then
  echo "ERROR: Times Newer Roman missing from sdkjs/common/AllFonts.js" >&2
  exit 1
fi

# allfontsgen copies each source TTF into fonts/ and masks its first <=32 bytes.
# Keep only the masked bytes: lunad rebuilds the original file from core-fonts.
command -v python3 >/dev/null 2>&1 || {
  echo "ERROR: python3 is required to dedupe the generated office fonts." >&2
  exit 1
}
python3 "$ROOT/scripts/dedupe-office-fonts.py" "$DEST"

echo "Fetching x2t.wasm $X2T_VERSION …"
tmp_zip="$(mktemp)"; tmp_sum="$(mktemp)"
curl -fsSL --proto '=https' --tlsv1.2 "$X2T_URL" -o "$tmp_zip"
curl -fsSL --proto '=https' --tlsv1.2 "$X2T_URL.sha512" -o "$tmp_sum"
published="$(awk "{print \$1}" "$tmp_sum")"
actual="$(sha512sum "$tmp_zip" | awk "{print \$1}")"
if [[ "$actual" != "$X2T_SHA512" ]]; then
  echo "ERROR: x2t.zip sha512 is not the pinned one (pinned $X2T_SHA512, got $actual)" >&2
  exit 1
fi
if [[ "$published" != "$X2T_SHA512" ]]; then
  echo "ERROR: the release's x2t.zip.sha512 ($published) disagrees with the pinned sha512" >&2
  exit 1
fi
mkdir -p "$DEST/x2t"
unzip -o "$tmp_zip" -d "$DEST/x2t" >/dev/null
# The zip ships x2t.js + x2t.wasm (+ .br variants). Flatten if nested.
if [[ -d "$DEST/x2t/x2t" ]]; then mv "$DEST/x2t/x2t"/* "$DEST/x2t/"; rmdir "$DEST/x2t/x2t"; fi
# The zip's own .br files are kept: lunad serves precompressed copies.
if [[ ! -f "$DEST/x2t/x2t.js" || ! -f "$DEST/x2t/x2t.wasm" ]]; then
  echo "ERROR: x2t.js/x2t.wasm missing after unzip" >&2
  exit 1
fi
# The conversion worker ships with the repo, not the pack release — it must
# sit next to x2t.js/wasm because the build resolves the wasm relative to the
# worker script's directory.
cp "$ROOT/web/public/office-x2t-worker.js" "$DEST/x2t/office-x2t-worker.js"

# Manifest of fonts the wasm worker loads into its filesystem. Keep the stock
# TTF list and add only our extra bundled OTFs so the retry path does not pull
# ~27 MiB of unrelated Noto Sans KR OTFs.
echo "Writing fonts-manifest.json …"
( cd "$DEST" && find core-fonts \( -name '*.ttf' -o -path 'core-fonts/times-newer-roman/*.otf' \) | sort | \
  python3 -c 'import json,sys; print(json.dumps([l.strip() for l in sys.stdin if l.strip()]))' \
  > fonts-manifest.json ) 2>/dev/null || \
( cd "$DEST" && find core-fonts \( -name '*.ttf' -o -path 'core-fonts/times-newer-roman/*.otf' \) | sort | \
  awk 'BEGIN{printf "["} {printf "%s\"%s\"", NR>1?",":"", $0} END{print "]"}' \
  > fonts-manifest.json )

# Derive the version segment in api.js from EVERY file in the built pack tree
# (minus pre-existing api.js compressed sidecars and pack-inputs.sha256) so any
# change to fonts, AllFonts.js, thumbnails, x2t.wasm, or upstream assets produces
# a new versioned URL and invalidates 1-year immutable caches cleanly.
echo "Stamping pack content version into api.js …"
rm -f "$API.gz" "$API.br"
python3 - "$DEST" <<'PY'
import hashlib, os, re, sys
from pathlib import Path

dest = Path(sys.argv[1])
api_path = dest / "web-apps/apps/api/documents/api.js"
text = api_path.read_text(encoding="utf-8")
pattern = re.compile(r"(const\s+ver\s*=\s*'/(\d+\.\d+\.\d+)-)([0-9a-fA-F]+)('\s*;)")
m = pattern.search(text)
if not m:
    raise SystemExit(f"ERROR: could not find version segment in {api_path}")

images_dir = dest / "sdkjs/common/Images"
if not any(
    p.is_file() and p.suffix not in (".gz", ".br")
    for p in images_dir.glob("fonts_thumbnail*")
):
    raise SystemExit(f"ERROR: no fonts_thumbnail* files under {images_dir}")

h = hashlib.sha256()
h.update(f"upstream={m.group(2)}-{m.group(3)}\n".encode("utf-8"))
entries = []
for dirpath, dirnames, filenames in os.walk(dest, followlinks=False):
    dirnames.sort()
    filenames.sort()
    rel_dir = Path(dirpath).relative_to(dest)
    for name in dirnames:
        p = Path(dirpath) / name
        if p.is_symlink():
            entries.append(((rel_dir / name).as_posix(), p))
    for name in filenames:
        rel = (rel_dir / name).as_posix()
        if rel == "pack-inputs.sha256":
            continue
        entries.append((rel, Path(dirpath) / name))
entries.sort(key=lambda item: item[0])

for rel, path in entries:
    if path.is_symlink():
        target = os.readlink(path)
        h.update(f"link={rel}\0{target}\n".encode("utf-8"))
    elif path.is_file():
        size = path.stat().st_size
        h.update(f"file={rel}\0{size}\n".encode("utf-8"))
        with path.open("rb") as fh:
            for chunk in iter(lambda: fh.read(1024 * 1024), b""):
                h.update(chunk)

new_hash = h.hexdigest()[:32]
updated = pattern.sub(rf"\g<1>{new_hash}\g<4>", text, count=1)
api_path.write_text(updated, encoding="utf-8")
print(f"api.js version segment: {m.group(2)}-{new_hash}")
PY
rm -f "$API.gz" "$API.br"

echo "Compressing the pack's load-path files …"
sh "$ROOT/scripts/precompress-pack.sh" "$DEST"

# Stamp the source-pack recipe hash last so build-eurooffice-pack.sh and
# validate-rootfs.sh can tell a current pack apart from a stale pre-update one.
(
  cd "$ROOT"
  for _in in \
    scripts/install-eurooffice-assets.sh \
    scripts/dedupe-office-fonts.py \
    scripts/precompress-pack.sh \
    web/public/office-x2t-worker.js \
    web/public/licenses/agpl-3.0.txt; do
    printf 'file=%s %s\n' "$_in" "$(sha256sum < "$_in" | awk '{print $1}')"
  done
) | sha256sum | awk '{print $1}' > "$DEST/pack-inputs.sha256"

# Publish the finished pack atomically onto FINAL_DEST under an exclusive
# lock so concurrent installers cannot nest directories and a live lunad never
# observes a missing eurooffice/ gap.
python3 - "$DATA_DIR/.eurooffice.publish.lock" "$STAGE" "$FINAL_DEST" <<'PY'
import ctypes, fcntl, os, shutil, stat, sys

lock_path, stage, final_dest = sys.argv[1], sys.argv[2], sys.argv[3]
AT_FDCWD = -100
RENAME_EXCHANGE = 2

def make_writable_and_rmtree(root):
    if os.path.islink(root) or not os.path.isdir(root):
        os.unlink(root)
        return
    for dirpath, dirnames, filenames in os.walk(root):
        try:
            os.chmod(dirpath, os.stat(dirpath).st_mode | stat.S_IWUSR | stat.S_IXUSR)
        except OSError:
            pass
        for name in filenames:
            p = os.path.join(dirpath, name)
            if not os.path.islink(p):
                try:
                    os.chmod(p, os.stat(p).st_mode | stat.S_IWUSR)
                except OSError:
                    pass
    shutil.rmtree(root)

with open(lock_path, "a+") as lock_file:
    fcntl.flock(lock_file.fileno(), fcntl.LOCK_EX)
    if not os.path.lexists(final_dest):
        os.rename(stage, final_dest)
    else:
        libc = ctypes.CDLL(None, use_errno=True)
        libc.renameat2.argtypes = [
            ctypes.c_int, ctypes.c_char_p,
            ctypes.c_int, ctypes.c_char_p,
            ctypes.c_uint,
        ]
        libc.renameat2.restype = ctypes.c_int
        rc = libc.renameat2(
            AT_FDCWD, os.fsencode(stage),
            AT_FDCWD, os.fsencode(final_dest),
            RENAME_EXCHANGE,
        )
        if rc != 0:
            err = ctypes.get_errno()
            raise OSError(err, f"renameat2(RENAME_EXCHANGE) failed: {os.strerror(err)}")
        # `stage` now holds the swapped-out previous pack; delete it while
        # still holding the lock so concurrent runs never race cleanup.
        make_writable_and_rmtree(stage)
PY
STAGE=""

echo "OK: $FINAL_DEST/web-apps/apps/api/documents/api.js"
echo "OK: $FINAL_DEST/x2t/x2t.wasm (browser-side converter)"
echo "Restart lunad so it serves /eurooffice (ServeDir is wired at boot)."
echo "Reminder: this pack is AGPL-3.0. Do not commit it (the default luna/dev"
echo "data dir is gitignored). If you redistribute it, see"
echo "luna/docs/THIRD_PARTY_EUROOFFICE.md."
