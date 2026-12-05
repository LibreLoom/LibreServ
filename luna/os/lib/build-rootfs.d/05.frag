# The editor packs and the search models are part of the OS image, not the
# data partition.
#
# EuroOffice (~900 MiB extracted) and draw.io (~150 MiB) are program files:
# they change with a release, they are identical on every Luna, and nothing
# about them belongs to the person using the box. Keeping them on LUNA_DATA
# meant the "data" partition was mostly software, and it made the packs a
# second update path that could drift from the image.
#
# They land in /usr/share/luna/<pack>, read-only with the rest of the root
# slot. lunad serves them from there (see crates/lunad/src/packs.rs).
PACKS_IN="${LUNA_PACKS_IN:-/in/packs}"
PACK_DEST="$ROOTFS/usr/share/luna"
# This fragment must be at top level, after all console-account conditionals.
[ -d "$PACKS_IN" ] || { echo "error: packs are not mounted at $PACKS_IN" >&2; exit 1; }
mkdir -p "$PACK_DEST" "$ROOTFS/etc"
_pack_sums=""
for _pack in eurooffice drawio models; do
    _blob="$PACKS_IN/$_pack-pack.tar.zst"
    [ -s "$_blob" ] && [ -s "$_blob.sha256" ] \
        || { echo "error: missing $_pack pack or checksum" >&2; exit 1; }
    _want_sum="$(awk '{print $1}' "$_blob.sha256")"
    _snap="$(mktemp)"
    _tar="$(mktemp)"
    cp "$_blob" "$_snap" || { rm -f "$_snap" "$_tar"; exit 1; }
    _actual_sum="$(sha256sum "$_snap" | awk '{print $1}')"
    if [ -z "$_want_sum" ] || [ "$_actual_sum" != "$_want_sum" ]; then
        rm -f "$_snap" "$_tar"
        echo "error: $_pack pack does not match its checksum" >&2
        exit 1
    fi
    if [ -n "${EXPECTED_PACK_CHECKSUMS:-}" ]; then
        for _pinned in $EXPECTED_PACK_CHECKSUMS; do
            case "$_pinned" in
                "$_pack"=*)
                    if [ "${_pinned#"$_pack"=}" != "$_actual_sum" ]; then
                        rm -f "$_snap" "$_tar"
                        echo "error: $_pack pack changed after release planning" >&2
                        exit 1
                    fi
                    ;;
            esac
        done
    fi
    _pack_sums="${_pack_sums:+${_pack_sums} }${_pack}=${_actual_sum}"
    echo "==> $_pack pack into the image"
    rm -rf "$PACK_DEST/$_pack"
    # Decompress from the verified private snapshot: POSIX pipelines can hide a
    # failed decompressor, and reopening $_blob could race a concurrent publisher.
    zstd -dc "$_snap" > "$_tar" || { rm -f "$_snap" "$_tar"; exit 1; }
    rm -f "$_snap"
    tar -xf "$_tar" -C "$PACK_DEST"
    rm -f "$_tar"
done
printf '%s\n' "$_pack_sums" > "$ROOTFS/etc/luna-packs.sha256"
chmod -R a+rX "$PACK_DEST"
