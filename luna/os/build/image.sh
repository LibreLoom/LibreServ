#!/bin/sh
# Luna OS slot image, IN-CONTAINER step (runs inside build/Containerfile.os).
# Never calls podman or sudo.
#
#   in:  the rootfs tree at ROOTFS (default /rootfs, read-only is fine)
#   out: OUT/luna-os-x86_64.img.zst            the release asset, compressed once
#        OUT/luna-os-x86_64.img.zst.sha256     "<hash>  luna-os-x86_64.img.zst"
#        OUT/luna-os-x86_64.img.zst.inputs     OS_INPUT_HASH, zstd=THREADS/LEVEL/LONG,
#                                              eurooffice=<hash>, and packs=<checksums>
#                                              when set (dev skip check)
#   env: SIZE_MB (default: the A/B slot size from lib/disk.sh), ZSTD_THREADS,
#        ZSTD_LEVEL, ZSTD_LONG (window log, optional), OS_INPUT_HASH
#
# The ext4 filesystem is written straight into a plain file with mkfs.ext4 -d
# (no loop device, no mount). The .img.zst is compressed exactly once: the ISO
# embeds these very bytes, and `os-image.sha256` on a box is the sha256 of the
# .img.zst, so nothing may ever recompress it.
set -eu

ROOTFS="${ROOTFS:-/rootfs}"
OUT="${OUT:-/out}"
OSDIR="${OSDIR:-/luna/os}"
ARCH="${ARCH:-x86_64}"
NAME="luna-os-$ARCH.img.zst"
# shellcheck source=../lib/disk.sh
. "$OSDIR/lib/disk.sh"
SIZE_MB="${SIZE_MB:-$LUNA_SLOT_SIZE_MIB}"
# The dev wrapper caps the container at 3 GiB (LUNA_BUILD_MEMORY). zstd has no
# --memlimit-compress, so default to three threads instead of host nproc: on a
# many-core build box level 19 x nproc can allocate past the container cap.
ZSTD_THREADS="${ZSTD_THREADS:-3}"
ZSTD_LEVEL="${ZSTD_LEVEL:-19}"
# Long windows find duplicates far apart in the pack tree, at the cost of
# decoder window memory on the box. Off by default; opt in with e.g. ZSTD_LONG=27.
ZSTD_LONG="${ZSTD_LONG:-}"

[ -d "$ROOTFS/boot" ] || { echo "missing rootfs at $ROOTFS: run the rootfs step first" >&2; exit 2; }
# Capture rootfs stamps before validation and mkfs.ext4, then re-verify after
# mkfs.ext4 so a concurrent rootfs refresh cannot slip into the ext4 image or
# stamp the wrong pack checksums onto .inputs after compression.
_rootfs_build_id="$(cat "$ROOTFS/etc/luna-rootfs-build-id" 2>/dev/null || true)"
[ "$_rootfs_build_id" != "building" ] \
    || { echo "rootfs build is currently in progress: wait for rootfs.sh to finish" >&2; exit 1; }
if [ -n "${EXPECTED_ROOTFS_BUILD_ID:-}" ]; then
    [ "$_rootfs_build_id" = "$EXPECTED_ROOTFS_BUILD_ID" ] \
        || { echo "rootfs belongs to another build (expected $EXPECTED_ROOTFS_BUILD_ID, found ${_rootfs_build_id:-none})" >&2; exit 1; }
fi
_rootfs_inputs="$(cat "$ROOTFS/etc/luna-image-inputs" 2>/dev/null || true)"
_rootfs_packs="$(cat "$ROOTFS/etc/luna-packs.sha256" 2>/dev/null || true)"
_rootfs_eurooffice_inputs="$(cat "$ROOTFS/usr/share/luna/eurooffice/pack-inputs.sha256" 2>/dev/null || true)"
if [ -n "${OS_INPUT_HASH:-}" ]; then
    [ "$_rootfs_inputs" = "$OS_INPUT_HASH" ] \
        || { echo "rootfs inputs changed: rebuild the rootfs before making the image" >&2; exit 1; }
fi
if [ -n "${EXPECTED_PACK_CHECKSUMS:-}" ]; then
    for _want in $EXPECTED_PACK_CHECKSUMS; do
        case " $_rootfs_packs " in
            *" $_want "*) ;;
            *)
                echo "rootfs packs changed (${_want%%=*}): rebuild the rootfs before making the image" >&2
                exit 1
                ;;
        esac
    done
fi
sh "$OSDIR/build/validate-rootfs.sh" "$ROOTFS"
mkdir -p "$OUT"
# Scratch space for the raw image: inside a lock-protected per-run directory on
# OUT's filesystem so it never fills the container's writable layer and any
# SIGKILLed run's temporaries are reclaimed on the next invocation.
if command -v flock >/dev/null 2>&1; then
	exec 6>"$OUT/.image-tmp-$ARCH.lock"
	flock -x 6
	for _old in "$OUT"/.tmp-image-"$ARCH".*; do
		[ -d "$_old" ] || continue
		if [ ! -e "$_old/.active.lock" ] || flock -n "$_old/.active.lock" true 2>/dev/null; then
			rm -rf "$_old"
		fi
	done
	TMPDIR_RUN="$(mktemp -d "$OUT/.tmp-image-$ARCH.XXXXXX")"
	exec 7>"$TMPDIR_RUN/.active.lock"
	flock -x 7
	flock -u 6
	exec 6>&-
else
	TMPDIR_RUN="$(mktemp -d "$OUT/.tmp-image-$ARCH.XXXXXX")"
fi
RAW="$TMPDIR_RUN/luna-os-$ARCH.img"
IMGTMP="$TMPDIR_RUN/$NAME"
SHATMP="$TMPDIR_RUN/$NAME.sha256"
INTMP="$TMPDIR_RUN/$NAME.inputs"
trap 'rm -rf "$TMPDIR_RUN"' EXIT

truncate -s "${SIZE_MB}M" "$RAW"
# e2fsprogs >= 1.47.4 requires a UUID for hash_seed (bare integers are rejected).
mkfs.ext4 -q -F -L LUNA_A -E hash_seed=00000000-0000-4000-8000-000000000042 -d "$ROOTFS" "$RAW"
# Verify the shared rootfs was not refreshed while mkfs.ext4 was reading it.
if [ "$(cat "$ROOTFS/etc/luna-rootfs-build-id" 2>/dev/null || true)" != "$_rootfs_build_id" ] \
    || [ "$(cat "$ROOTFS/etc/luna-image-inputs" 2>/dev/null || true)" != "$_rootfs_inputs" ] \
    || [ "$(cat "$ROOTFS/etc/luna-packs.sha256" 2>/dev/null || true)" != "$_rootfs_packs" ] \
    || [ "$(cat "$ROOTFS/usr/share/luna/eurooffice/pack-inputs.sha256" 2>/dev/null || true)" != "$_rootfs_eurooffice_inputs" ]; then
    echo "rootfs changed while building the image: rebuild the image from a settled rootfs" >&2
    exit 1
fi
# e2fsck must match the e2fsprogs that created the image; host tools may be
# older and reject newer ext4 features.
e2fsck -fn "$RAW" >/dev/null

# zstd replaces xz here. Measured on Fedora, 3 cores, real editor packs in a
# 2 GiB ext4 slot (2026-11-22): shipped xz -3 = 382,112,828 bytes, new zstd -19
# = 267,191,512 bytes (0.70x) and streams to disk in 1.8s vs 14.1s for xz.
# zstd -22 --long=27 reaches 239,051,726 bytes (0.63x) but needs a 128 MiB
# decoder window on the box, so level 19 is the default. ZSTD_THREADS is capped
# at three for the same reason the old xz call had --memlimit-compress: the
# build container only gets 3 GiB.
if [ -n "$ZSTD_LONG" ]; then
	zstd -"$ZSTD_LEVEL" --long="$ZSTD_LONG" -T"$ZSTD_THREADS" -q -c "$RAW" > "$IMGTMP"
else
	zstd -"$ZSTD_LEVEL" -T"$ZSTD_THREADS" -q -c "$RAW" > "$IMGTMP"
fi
zstd -t "$IMGTMP"
rm -f "$RAW"

SHA="$(sha256sum "$IMGTMP" | awk '{print $1}')"
printf '%s  %s\n' "$SHA" "$NAME" > "$SHATMP"
# The dev wrappers pass OS_INPUT_HASH so they can skip an unchanged rebuild.
# The release tool does not: it always builds the image.
if [ -n "${OS_INPUT_HASH:-}" ]; then
	{
		printf '%s\n' "$OS_INPUT_HASH"
		# Compression settings affect only this image, not the rootfs, so they
		# live here instead of in the shared rootfs input hash.
		printf 'zstd=%s/%s/%s\n' "$ZSTD_THREADS" "$ZSTD_LEVEL" "${ZSTD_LONG:-}"
		printf 'eurooffice=%s\n' "${EXPECTED_EUROOFFICE_PACK_INPUTS:-}"
		printf 'packs=%s\n' "$_rootfs_packs"
	} > "$INTMP"
fi
chmod 0644 "$IMGTMP" "$SHATMP"
# Invalidate completion and checksum sidecars before replacing the image, then
# publish the image, checksum, and finally .inputs so an interrupted publish
# can never leave a stale sidecar matching an updated image.
rm -f "$OUT/$NAME.inputs" "$OUT/$NAME.sha256"
mv -f "$IMGTMP" "$OUT/$NAME"
mv -f "$SHATMP" "$OUT/$NAME.sha256"
if [ -n "${OS_INPUT_HASH:-}" ]; then
	chmod 0644 "$INTMP"
	mv -f "$INTMP" "$OUT/$NAME.inputs"
fi
printf 'built %s (%s MiB slot, %s bytes zstd, sha256 %s)\n' "$OUT/$NAME" "$SIZE_MB" "$(wc -c < "$OUT/$NAME" | tr -d ' ')" "$SHA"
