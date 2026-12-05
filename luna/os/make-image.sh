#!/bin/sh
# Dev wrapper: Luna OS slot image from the rootfs volume (see build-rootfs.sh).
# Output in os/dist/: luna-os-x86_64.img.zst (compressed once; the OTA part and
# the ISO payload are these exact bytes), its .sha256 and .inputs.
# Skips the work when the inputs did not change; LUNA_OS_FORCE=1 rebuilds.
# The work is build/image.sh, which runs inside build/Containerfile.os.
set -eu

OSDIR="$(CDPATH= cd -- "$(dirname "$0")" && pwd)"
OUT="${OUT:-$OSDIR/dist}"
# shellcheck source=lib/host-podman.sh
. "$OSDIR/lib/host-podman.sh"
# shellcheck source=lib/alpine-image.sh
. "$OSDIR/lib/alpine-image.sh"
ARCH="${ARCH:-x86_64}"

luna_need_podman
mkdir -p "$OUT"
# Serialize concurrent writers targeting the same OUT directory and recheck
# freshness under that lock so two runs never race scratch files or sidecars.
if command -v flock >/dev/null 2>&1; then
	exec 8>"$OUT/.luna-image-$ARCH.lock"
	flock -x 8
fi
if luna_os_image_current "$OUT"; then
	echo "OS image is up to date for these inputs: $OUT/luna-os-$ARCH.img.zst"
	exit 0
fi
podman volume exists "$LUNA_ROOTFS_VOLUME" || luna_die "no rootfs yet: run os/build-rootfs.sh first"

IMAGE="$(luna_build_image os "$OSDIR/build/Containerfile.os" "ALPINE_IMAGE=$ALPINE_IMAGE" "KERNEL_RECIPE=$(luna_kernel_recipe)")"
if command -v flock >/dev/null 2>&1; then
	exec 9>"${TMPDIR:-/tmp}/luna-rootfs-${LUNA_ROOTFS_VOLUME}.lock"
	flock -s 9
fi
echo "==> OS slot image (ext4 + zstd)"
podman run --rm --security-opt label=disable --memory "$LUNA_BUILD_MEMORY" \
	-v "$OSDIR:/luna/os:ro" \
	-v "$LUNA_ROOTFS_VOLUME:/rootfs:ro" \
	-v "$OUT:/out" \
	-e ARCH="$ARCH" -e OS_INPUT_HASH="$(luna_os_input_hash)" \
	-e EXPECTED_EUROOFFICE_PACK_INPUTS="$(luna_eurooffice_source_inputs)" \
	-e EXPECTED_PACK_CHECKSUMS="$(luna_expected_pack_checksums "${LUNA_PACKS_DIR:-$OSDIR/dist}")" \
	${EXPECTED_ROOTFS_BUILD_ID:+-e EXPECTED_ROOTFS_BUILD_ID="$EXPECTED_ROOTFS_BUILD_ID"} \
	${SIZE_MB:+-e SIZE_MB="$SIZE_MB"} \
	${ZSTD_THREADS:+-e ZSTD_THREADS="$ZSTD_THREADS"} \
	${ZSTD_LEVEL:+-e ZSTD_LEVEL="$ZSTD_LEVEL"} \
	${ZSTD_LONG:+-e ZSTD_LONG="$ZSTD_LONG"} \
	"$IMAGE" sh /luna/os/build/image.sh
# The old flow's raw image and rootfs tarball no longer exist.
rm -f "$OUT/luna-os-$ARCH.img" "$OUT/luna-os-$ARCH.img.sha256" "$OUT/luna-rootfs-$ARCH.tar.gz"
