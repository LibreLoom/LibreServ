#!/bin/sh
# Input hash of the Luna OS image: sha256 over everything that goes into the
# rootfs and the slot image.
#
# Includes application and UI sources: the development wrappers use this key
# before deciding whether to skip even building lunad. The release engine also
# keys the image by its exported commit and stamped version.
#
# Plain POSIX sh + sha256sum: runs on the host, in CI, or in any container.
#
#   usage: input-hash.sh            prints the hex hash
#   env:   ARCH ALPINE_VERSION CLOUDFLARED_VERSION DBIP_VERSION DBIP_SHA256 ALPINE_IMAGE SIZE_MB LUNA_OS_REFRESH
# Compression knobs (ZSTD_THREADS/ZSTD_LEVEL/ZSTD_LONG) are image-only and
# tracked in the image's .inputs file, not in this rootfs input hash.
#
# Not covered, on purpose: package updates inside Alpine's repository for the
# pinned release (apk resolves them at build time). Set LUNA_OS_REFRESH=<any
# text> (for example a date) to force a rebuild when you want those.
set -eu
OSDIR="$(cd "$(dirname "$0")/.." && pwd)"
export LC_ALL=C

# shellcheck source=../lib/alpine-image.sh
. "$OSDIR/lib/alpine-image.sh"
# shellcheck source=../lib/cloudflared-bake.sh
. "$OSDIR/lib/cloudflared-bake.sh"
# shellcheck source=../lib/dbip-bake.sh
. "$OSDIR/lib/dbip-bake.sh"
# shellcheck source=../lib/disk.sh
. "$OSDIR/lib/disk.sh"

{
	printf 'arch=%s\n' "${ARCH:-x86_64}"
	printf 'alpine_image=%s\n' "$ALPINE_IMAGE"
	printf 'alpine_version=%s\n' "${ALPINE_VERSION:-v3.24}"
	printf 'cloudflared=%s\n' "$CLOUDFLARED_VERSION"
	printf 'dbip=%s\n' "$DBIP_VERSION"
	printf 'dbip_sha256=%s\n' "$DBIP_SHA256"
	printf 'slot_mib=%s\n' "${SIZE_MB:-$LUNA_SLOT_SIZE_MIB}"
	printf 'refresh=%s\n' "${LUNA_OS_REFRESH:-}"
	# Dev wrappers see the full checkout. Release jobs mount only os/; their
	# outer cache key includes the exported commit and version instead.
	if [ -f "$OSDIR/../Cargo.toml" ]; then
		cd "$OSDIR/../.."
		find luna/crates luna/web luna/vendor shared/ui \( -name target -o -name node_modules -o -name dist \) -prune \
			-o -type f ! -path 'luna/web/testing/*' -exec sha256sum {} \; | sort
		sha256sum luna/Cargo.toml luna/Cargo.lock luna/VERSION keys/luna-feed.pub
	fi
	cd "$OSDIR"
	for f in build/Containerfile.os build/rootfs.sh build/image.sh build/validate-rootfs.sh build/kernel-build.sh clip/luna-clip.cpp face/luna-face.cpp lib/alpine-image.sh \
		lib/cloudflared-bake.sh lib/dbip-bake.sh lib/disk.sh lib/build-rootfs.d/*.frag; do
		printf 'file=%s %s\n' "$f" "$(sha256sum < "$f" | awk '{print $1}')"
	done
} | sha256sum | awk '{print $1}'
