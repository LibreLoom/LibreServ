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

# Allocate a per-run scratch directory under WORK and reclaim any abandoned
# run.* directories left behind by SIGKILL without touching active builds.
mkdir -p "$WORK"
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
STAGE_PACK="$RUN_WORK/snapshot/eurooffice"
trap 'chmod -R u+w "$RUN_WORK" 2>/dev/null || true; rm -rf "$RUN_WORK"' EXIT

# Snapshot the resolved source directory under the installer's publish lock so
# an in-flight `install-eurooffice-assets.sh` refresh cannot swap/delete files
# mid-archive, and dedupe/precompress only our private snapshot (never mutating
# a live dev pack or following a bare symlink into the source).
snapshot_pack() {
	_src="$1"
	rm -rf "$RUN_WORK/snapshot"
	mkdir -p "$RUN_WORK/snapshot"
	_target="$(CDPATH= cd -- "$_src" 2>/dev/null && pwd -P)" || {
		printf '%s' "$_src" > "$RUN_WORK/snapshot.missing"
		return 2
	}
	_lock_dir="$(dirname "$_target")"
	_lock="$_lock_dir/.eurooffice.publish.lock"
	copy_resolved() {
		_real="$(CDPATH= cd -- "$_src" 2>/dev/null && pwd -P)" || {
			printf '%s' "$_src" > "$RUN_WORK/snapshot.missing"
			return 2
		}
		if [ "$_real" != "$_target" ]; then
			printf '%s' "$_src (target moved)" > "$RUN_WORK/snapshot.missing"
			return 2
		fi
		if _m="$(pack_missing "$_real")"; then
			printf '%s' "$_m" > "$RUN_WORK/snapshot.missing"
			return 2
		fi
		cp -a "$_real" "$STAGE_PACK"
	}
	if [ -d "$_lock_dir" ] && [ -w "$_lock_dir" ] && command -v flock >/dev/null 2>&1; then
		(
			exec 9>"$_lock" || exit 1
			flock -s 9 || exit 1
			copy_resolved
		)
		return $?
	fi
	copy_resolved
}

if ! snapshot_pack "$PACK_SRC"; then
	_missing="$(cat "$RUN_WORK/snapshot.missing" 2>/dev/null || printf '%s' "$PACK_SRC")"
	rm -f "$RUN_WORK/snapshot.missing"
	if [ -n "${EUROOFFICE_DIR:-}" ]; then
		echo "ERROR: pack at $PACK_SRC is incomplete or stale (missing $_missing). Refresh it with 'make eurooffice'." >&2
		exit 1
	fi
	echo "EuroOffice pack at $PACK_SRC is missing or stale ($_missing) — fetching fresh into $RUN_WORK …"
	echo "(Run 'make eurooffice' to refresh your dev pack.)"
	LUNA_DATA_DIR="$RUN_WORK/data" bash "$ROOT/scripts/install-eurooffice-assets.sh"
	PACK_SRC="$RUN_WORK/data/eurooffice"
	if ! snapshot_pack "$PACK_SRC"; then
		_missing="$(cat "$RUN_WORK/snapshot.missing" 2>/dev/null || printf '%s' "$PACK_SRC")"
		echo "ERROR: pack at $PACK_SRC is incomplete (missing $_missing)" >&2
		exit 1
	fi
fi
rm -f "$RUN_WORK/snapshot.missing"

# Always run dedupe on the private snapshot, even when a manifest already exists.
python3 "$ROOT/scripts/dedupe-office-fonts.py" "$STAGE_PACK"

# Precompress the load-path files (gzip, plus brotli when installed) so the
# first office open on a slow link downloads ~4x less.
sh "$ROOT/scripts/precompress-pack.sh" "$STAGE_PACK"

mkdir -p "$OUT"
# Keep output temporaries inside a lock-protected directory on OUT's filesystem
# so SIGKILLed runs are reclaimed on the next invocation.
if command -v flock >/dev/null 2>&1; then
	exec 6>"$OUT/.eurooffice-tmp.lock"
	flock -x 6
	for _old in "$OUT"/.tmp-eurooffice.*; do
		[ -d "$_old" ] || continue
		if [ ! -e "$_old/.active.lock" ] || flock -n "$_old/.active.lock" true 2>/dev/null; then
			rm -rf "$_old"
		fi
	done
	OUT_TMP="$(mktemp -d "$OUT/.tmp-eurooffice.XXXXXX")"
	exec 8>"$OUT_TMP/.active.lock"
	flock -x 8
	flock -u 6
	exec 6>&-
else
	OUT_TMP="$(mktemp -d "$OUT/.tmp-eurooffice.XXXXXX")"
fi
trap 'chmod -R u+w "$RUN_WORK" 2>/dev/null || true; rm -rf "$RUN_WORK" "$OUT_TMP"' EXIT
echo "Packing $STAGE_PACK -> $TARBALL (help dirs excluded)…"
tmp_tar="$RUN_WORK/eurooffice.tar"
tmp="$OUT_TMP/eurooffice-pack.tar.zst"
tmp_stamp="$OUT_TMP/eurooffice-pack.tar.zst.sha256"
tmp_inputs="$OUT_TMP/eurooffice-pack.tar.zst.inputs"
# Pack the eurooffice/ dir itself so the tarball is self-describing and
# unpacks straight into the image's pack root (/usr/share/luna).
# *.js.map files are debug-only (browser devtools); ServeDir never serves a
# source map to the editor, so they are pure image weight (~23 MiB unpacked).
# Run tar and zstd as separate steps (not a POSIX pipeline) so a tar error is
# never masked by zstd exiting 0.
rm -f "$tmp_tar"
tar -C "$(dirname "$STAGE_PACK")" --exclude='*/resources/help' --exclude='*.js.map' \
	-cf "$tmp_tar" eurooffice
zstd -19 -T0 -f -o "$tmp" "$tmp_tar"
rm -f "$tmp_tar"

_sha="$(sha256sum "$tmp" | awk '{print $1}')"
printf '%s  %s\n' "$_sha" "$(basename "$TARBALL")" >"$tmp_stamp"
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
) | sha256sum | awk '{print $1}' >"$tmp_inputs"

# Publish under an exclusive lock, invalidating the completion stamp (.inputs)
# first and moving it into place last so concurrent runs or an interruption
# cannot leave mismatched archive/checksum/inputs sidecars.
publish_pack() {
	chmod 0644 "$tmp" "$tmp_stamp" "$tmp_inputs"
	rm -f "$TARBALL.inputs" "$STAMP"
	mv -f "$tmp" "$TARBALL"
	mv -f "$tmp_stamp" "$STAMP"
	mv -f "$tmp_inputs" "$TARBALL.inputs"
}
if command -v flock >/dev/null 2>&1; then
	(
		exec 9>"$OUT/.eurooffice-pack.publish.lock"
		flock -x 9
		publish_pack
	)
else
	publish_pack
fi

_size="$(du -h "$TARBALL" | awk '{print $1}')"
echo "built $TARBALL ($_size)"
echo "checksum: $(cat "$STAMP")"
