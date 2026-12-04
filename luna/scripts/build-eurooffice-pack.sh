#!/bin/sh
# Build os/dist/eurooffice-pack.tar.zst — the trimmed EuroOffice pack baked
# into the OS image. The rootfs step unpacks it to /usr/share/luna/eurooffice,
# so office editing works on first boot with no runtime download.
#
# Source pack: $EUROOFFICE_DIR (default $LUNA_DATA_DIR/eurooffice -> luna/dev).
# When no pack exists, runs install-eurooffice-assets.sh into os/work first —
# that path needs podman + network, same as the rootfs build.
#
# Excludes web-apps/*/resources/help: ~500MB of offline-help PNGs that barely
# compress, and the Help menu is disabled anyway (customization.help=false
# in EuroOfficeHost). Keeps every core font and all dictionaries; the generated
# fonts/NNN copies become fonts/aliases.json and are rebuilt by lunad on request.
# PACK_OUT_DIR / PACK_WORK_DIR move the output and scratch dirs (the release
# tool builds from a read-only source export and sets both).
set -eu

ROOT="$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)"
OUT="${PACK_OUT_DIR:-$ROOT/os/dist}"
WORK="${PACK_WORK_DIR:-$ROOT/os/work/eurooffice-pack}"
PACK_SRC="${EUROOFFICE_DIR:-${LUNA_DATA_DIR:-$ROOT/dev}/eurooffice}"
TARBALL="$OUT/eurooffice-pack.tar.zst"
STAMP="$TARBALL.sha256"

SRC_INPUTS="$(
	cd "$ROOT"
	for _in in \
		scripts/install-eurooffice-assets.sh \
		scripts/dedupe-office-fonts.py \
		scripts/precompress-pack.sh \
		web/public/office-x2t-worker.js \
		web/public/licenses/agpl-3.0.txt; do
		printf 'file=%s %s\n' "$_in" "$(sha256sum < "$_in" | awk '{print $1}')"
	done | sha256sum | awk '{print $1}'
)"

pack_missing() {
	_dir="$1"
	for _f in \
		"$_dir/pack-inputs.sha256" \
		"$_dir/web-apps/apps/api/documents/api.js" \
		"$_dir/sdkjs/word/sdk-all-min.js" \
		"$_dir/sdkjs/common/AllFonts.js" \
		"$_dir/x2t/x2t.wasm" \
		"$_dir/fonts-manifest.json" \
		"$_dir/core-fonts/times-newer-roman/TimesNewerRoman-Regular.otf" \
		"$_dir/core-fonts/times-newer-roman/TimesNewerRoman-Bold.otf" \
		"$_dir/core-fonts/times-newer-roman/TimesNewerRoman-Italic.otf" \
		"$_dir/core-fonts/times-newer-roman/TimesNewerRoman-BoldItalic.otf" \
		"$_dir/core-fonts/times-newer-roman/TimesNewerLicense.pdf"; do
		if [ ! -f "$_f" ]; then
			printf '%s' "$_f"
			return 0
		fi
	done
	if [ "$(cat "$_dir/pack-inputs.sha256")" != "$SRC_INPUTS" ]; then
		printf '%s' "$_dir/pack-inputs.sha256 (stale recipe stamp)"
		return 0
	fi
	if ! grep -Fq '"Times Newer Roman"' "$_dir/sdkjs/common/AllFonts.js"; then
		printf '%s' "$_dir/sdkjs/common/AllFonts.js (missing Times Newer Roman)"
		return 0
	fi
	return 1
}

if _missing="$(pack_missing "$PACK_SRC")"; then
	if [ -n "${EUROOFFICE_DIR:-}" ]; then
		echo "ERROR: pack at $PACK_SRC is incomplete or stale (missing $_missing). Refresh it with 'make eurooffice'." >&2
		exit 1
	fi
	echo "EuroOffice pack at $PACK_SRC is missing or stale ($_missing) — fetching fresh into $WORK …"
	echo "(Run 'make eurooffice' to refresh your dev pack.)"
	LUNA_DATA_DIR="$WORK/data" bash "$ROOT/scripts/install-eurooffice-assets.sh"
	PACK_SRC="$WORK/data/eurooffice"
fi

if _missing="$(pack_missing "$PACK_SRC")"; then
	echo "ERROR: pack at $PACK_SRC is incomplete (missing $_missing)" >&2
	exit 1
fi

# Always run dedupe, even when a manifest already exists. The script is
# idempotent and its stale-manifest guard must also cover a regenerated dev
# pack that reintroduces fonts/NNN alongside an older aliases.json.
python3 "$ROOT/scripts/dedupe-office-fonts.py" "$PACK_SRC"

# Precompress the load-path files (gzip, plus brotli when installed) so the
# first office open on a slow link downloads ~4x less. Run on the source
# pack so the dev copy benefits too.
sh "$ROOT/scripts/precompress-pack.sh" "$PACK_SRC"

mkdir -p "$OUT"
echo "Packing $PACK_SRC -> $TARBALL (help dirs excluded)…"
tmp="$TARBALL.tmp"
# Pack the eurooffice/ dir itself so the tarball is self-describing and
# unpacks straight into the image's pack root (/usr/share/luna).
# *.js.map files are debug-only (browser devtools); ServeDir never serves a
# source map to the editor, so they are pure image weight (~23 MiB unpacked).
tar -C "$(dirname "$PACK_SRC")" --exclude='*/resources/help' --exclude='*.js.map' \
    -cf - eurooffice |
	zstd -19 -T0 -o "$tmp"
mv "$tmp" "$TARBALL"

( cd "$OUT" && sha256sum "$(basename "$TARBALL")" >"$(basename "$STAMP")" )
(
	cd "$ROOT"
	for _in in \
		scripts/install-eurooffice-assets.sh \
		scripts/build-eurooffice-pack.sh \
		scripts/dedupe-office-fonts.py \
		scripts/precompress-pack.sh \
		web/public/office-x2t-worker.js \
		web/public/licenses/agpl-3.0.txt; do
		printf 'file=%s %s\n' "$_in" "$(sha256sum < "$_in" | awk '{print $1}')"
	done
) | sha256sum | awk '{print $1}' >"$TARBALL.inputs"

_size="$(du -h "$TARBALL" | awk '{print $1}')"
echo "built $TARBALL ($_size)"
echo "checksum: $(cat "$STAMP")"
