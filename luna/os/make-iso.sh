#!/bin/sh
# Dev wrapper: build the rapidinstall ISO (BIOS + UEFI hybrid, volume LUNAINST)
# from os/dist/luna-os-x86_64.img.zst. Rootless podman only; no sudo, no
# live-build. The work is build/iso.sh, which runs inside build/Containerfile.iso.
#
# Needs first: ./os/make-image.sh (the .img.zst). The image carries the editor
# packs, so no pack files are passed separately.
set -eu

OSDIR="$(CDPATH= cd -- "$(dirname "$0")" && pwd)"
OUT="${OUT:-$OSDIR/dist}"
# shellcheck source=lib/host-podman.sh
. "$OSDIR/lib/host-podman.sh"
ARCH="${ARCH:-x86_64}"
DEBIAN_IMAGE="${DEBIAN_IMAGE:-docker.io/library/debian@sha256:2c037a04925515fdd6ea85ea14a682d0e79931f5e9f5d07b6dbfc6ba12f9e858}"
ISO="$OUT/luna-rapidinstall-$ARCH.iso"

luna_need_podman
# Snapshot the image and its checksum under make-image.sh's lock so a concurrent
# image publish cannot swap files between iso.sh's checksum verification and xorriso.
mkdir -p "$OUT"
if command -v flock >/dev/null 2>&1; then
	exec 6>"$OUT/.payload-$ARCH.lock"
	flock -x 6
	for _old in "$OUT"/.payload-"$ARCH".*; do
		[ -d "$_old" ] || continue
		if [ ! -e "$_old/.active.lock" ] || flock -n "$_old/.active.lock" true 2>/dev/null; then
			rm -rf "$_old"
		fi
	done
	PAYLOAD_DIR="$(mktemp -d "$OUT/.payload-$ARCH.XXXXXX")"
	chmod 0755 "$PAYLOAD_DIR"
	exec 7>"$PAYLOAD_DIR/.active.lock"
	flock -x 7
	flock -u 6
	exec 6>&-
else
	PAYLOAD_DIR="$(mktemp -d "$OUT/.payload-$ARCH.XXXXXX")"
	chmod 0755 "$PAYLOAD_DIR"
fi
trap 'rm -rf "$PAYLOAD_DIR"' EXIT
copy_payload() {
	[ -s "$OUT/luna-os-$ARCH.img.zst" ] && [ -s "$OUT/luna-os-$ARCH.img.zst.sha256" ] \
		|| luna_die "missing $OUT/luna-os-$ARCH.img.zst (or .sha256): run os/make-image.sh first"
	cp "$OUT/luna-os-$ARCH.img.zst" "$OUT/luna-os-$ARCH.img.zst.sha256" "$PAYLOAD_DIR/"
}
if command -v flock >/dev/null 2>&1; then
	(
		exec 8>"$OUT/.luna-image-$ARCH.lock"
		flock -s 8
		copy_payload
	)
else
	copy_payload
fi

IMAGE="$(luna_build_image iso "$OSDIR/build/Containerfile.iso" "DEBIAN_IMAGE=$DEBIAN_IMAGE")"
podman volume exists "$LUNA_ISO_CACHE_VOLUME" || podman volume create "$LUNA_ISO_CACHE_VOLUME" >/dev/null

echo "==> rapidinstall ISO"
podman run --rm --security-opt label=disable --memory "$LUNA_BUILD_MEMORY" \
	-v "$OSDIR:/luna/os:ro" \
	-v "$PAYLOAD_DIR:/payload:ro" \
	-v "$OUT:/out" \
	-v "$LUNA_ISO_CACHE_VOLUME:/cache" \
	-e ARCH="$ARCH" -e DEBIAN_IMAGE="$DEBIAN_IMAGE" -e LUNA_LIVE_REFRESH="${LUNA_LIVE_REFRESH:-}" \
	"$IMAGE" sh /luna/os/build/iso.sh

[ -f "$ISO" ] || luna_die "build reported success but $ISO is missing"
date -u +%Y-%m-%dT%H:%M:%SZ >"$OUT/.luna-rapidinstall-$ARCH.stamp"
printf 'Write to USB: dd if=%s of=/dev/sdX bs=4M status=progress conv=fsync\n' "$ISO"
printf 'Boot any x86_64 PC from USB (BIOS or UEFI; Secure Boot off).\n'
