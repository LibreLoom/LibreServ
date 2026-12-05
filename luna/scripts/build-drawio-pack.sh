#!/bin/sh
# Build os/dist/drawio-pack.tar.zst — the draw.io webapp pack baked into the
# OS image. The rootfs step unpacks it to /usr/share/luna/drawio, so diagram
# editing works on first boot with no download.
#
# Source pack: $DRAWIO_DIR (default $LUNA_DATA_DIR/drawio -> luna/dev).
# When no pack exists, runs install-drawio-assets.sh into os/work first —
# that path needs curl + network, same as the rootfs build.
# PACK_OUT_DIR / PACK_WORK_DIR move the output and scratch dirs (the release
# tool builds from a read-only source export and sets both).
set -eu

ROOT="$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)"
OUT="${PACK_OUT_DIR:-$ROOT/os/dist}"
WORK="${PACK_WORK_DIR:-$ROOT/os/work/drawio-pack}"
PACK_SRC="${DRAWIO_DIR:-${LUNA_DATA_DIR:-$ROOT/dev}/drawio}"
TARBALL="$OUT/drawio-pack.tar.zst"
STAMP="$TARBALL.sha256"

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
trap 'rm -rf "$RUN_WORK"' EXIT

if [ ! -f "$PACK_SRC/index.html" ]; then
	echo "No draw.io pack at $PACK_SRC — fetching into $RUN_WORK …"
	LUNA_DATA_DIR="$RUN_WORK/data" bash "$ROOT/scripts/install-drawio-assets.sh"
	PACK_SRC="$RUN_WORK/data/drawio"
fi

for f in \
	"$PACK_SRC/index.html" \
	"$PACK_SRC/js/app.min.js" \
	"$PACK_SRC/pack.json"; do
	[ -f "$f" ] || { echo "ERROR: pack at $PACK_SRC is incomplete (missing $f)" >&2; exit 1; }
done

# The tarball must contain a dir literally named drawio so it unpacks
# self-describing into the image's pack root (/usr/share/luna) — a custom
# DRAWIO_DIR ending otherwise would silently pack the wrong root name.
if [ "$(basename "$PACK_SRC")" != "drawio" ]; then
	echo "ERROR: pack dir must be named 'drawio' (got $PACK_SRC)" >&2
	exit 1
fi

mkdir -p "$OUT"
if command -v flock >/dev/null 2>&1; then
	exec 6>"$OUT/.drawio-tmp.lock"
	flock -x 6
	for _old in "$OUT"/.tmp-drawio.*; do
		[ -d "$_old" ] || continue
		if [ ! -e "$_old/.active.lock" ] || flock -n "$_old/.active.lock" true 2>/dev/null; then
			rm -rf "$_old"
		fi
	done
	OUT_TMP="$(mktemp -d "$OUT/.tmp-drawio.XXXXXX")"
	exec 8>"$OUT_TMP/.active.lock"
	flock -x 8
	flock -u 6
	exec 6>&-
else
	OUT_TMP="$(mktemp -d "$OUT/.tmp-drawio.XXXXXX")"
fi
trap 'rm -rf "$RUN_WORK" "$OUT_TMP"' EXIT
echo "Packing $PACK_SRC -> $TARBALL …"
tmp_tar="$RUN_WORK/drawio.tar"
tmp="$OUT_TMP/drawio-pack.tar.zst"
tmp_stamp="$OUT_TMP/drawio-pack.tar.zst.sha256"
# Source maps are for devtools only and are never requested at runtime.
# Run tar and zstd separately so a tar failure is never masked by zstd exiting 0.
tar -C "$(dirname "$PACK_SRC")" --exclude='*.js.map' -cf "$tmp_tar" drawio
zstd -19 -T0 -f -o "$tmp" "$tmp_tar"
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
		exec 9>"$OUT/.drawio-pack.publish.lock"
		flock -x 9
		publish_pack
	)
else
	publish_pack
fi

_size="$(du -h "$TARBALL" | awk '{print $1}')"
echo "built $TARBALL ($_size)"
echo "checksum: $(cat "$STAMP")"
