# Builds one installer pack (EuroOffice or draw.io) with the repo's own pack
# scripts. Needs: PACK (eurooffice|drawio), PACK_FILE, PACK_KEY. /luna is the
# source (read-only), /work a scratch volume, /packs the cache dir the ISO job
# reads. Nothing is written anywhere else. The key file goes in last, so a
# half-finished run is never taken for a finished pack.
set -eu
build="$(mktemp -d "/packs/.build-$PACK.XXXXXX")"
trap 'rm -rf "$build"' EXIT
PACK_OUT_DIR="$build" PACK_WORK_DIR=/work sh "/luna/scripts/build-$PACK-pack.sh"
[ -s "$build/$PACK_FILE" ] && [ -s "$build/$PACK_FILE.sha256" ] || { echo "$PACK_FILE was not produced" >&2; exit 1; }
_pack_sha="$(awk '{print $1}' "$build/$PACK_FILE.sha256")"
[ -n "$_pack_sha" ] || { echo "$PACK_FILE.sha256 is empty" >&2; exit 1; }
printf '%s\nsha256=%s\n' "$PACK_KEY" "$_pack_sha" > "$build/$PACK_FILE.key"
publish() {
	rm -f "/packs/$PACK_FILE.key"
	mv -f "$build/$PACK_FILE" "/packs/$PACK_FILE"
	mv -f "$build/$PACK_FILE.sha256" "/packs/$PACK_FILE.sha256"
	if [ -s "$build/$PACK_FILE.inputs" ]; then
		mv -f "$build/$PACK_FILE.inputs" "/packs/$PACK_FILE.inputs"
	fi
	mv -f "$build/$PACK_FILE.key" "/packs/$PACK_FILE.key"
}
if command -v flock >/dev/null 2>&1; then
	(
		exec 9>"/packs/.publish-$PACK.lock"
		flock -x 9
		publish
	)
else
	publish
fi
