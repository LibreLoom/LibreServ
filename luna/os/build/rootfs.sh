#!/bin/sh
# Luna OS rootfs, IN-CONTAINER step (runs inside build/Containerfile.os).
# Never calls podman or sudo. The body lives in lib/build-rootfs.d/*.frag
# (MCP-sized parts); this joins and runs them.
#
#   in:  /luna/os (read-only, this directory's parent), LUNAD_BIN and
#        LUNA_CONSOLE_BIN (paths inside the container)
#   out: the rootfs tree at ROOTFS (default /rootfs, a podman volume)
#   env: ARCH ALPINE_VERSION CLOUDFLARED_VERSION DBIP_VERSION DBIP_SHA256 LUNA_CACHE_DIR (optional cache)
set -eu
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="${ROOT:-$(cd "$HERE/../.." && pwd)}"
export ROOT
PARTS="$HERE/../lib/build-rootfs.d"
TMP="$(mktemp)"
trap 'rm -f "$TMP"' EXIT
ROOTFS_DIR="${ROOTFS:-/rootfs}"
# shellcheck disable=SC2012
cat $(ls "$PARTS"/*.frag | sort) > "$TMP"
/bin/sh "$TMP" "$@"

# Validate the finished tree independently of the fragment control flow.
sh "$HERE/validate-rootfs.sh" "$ROOTFS_DIR"
# The dev image wrapper must not label a stale rootfs with today's source key.
if [ -n "${OS_INPUT_HASH:-}" ]; then
    printf '%s\n' "$OS_INPUT_HASH" > "$ROOTFS_DIR/etc/luna-image-inputs"
fi
# Mark the rootfs build complete with the caller's build ID (or a fresh unique
# ID) so image.sh verifies it packages this exact build's settled rootfs.
if [ -n "${ROOTFS_BUILD_ID:-}" ]; then
    printf '%s\n' "$ROOTFS_BUILD_ID" > "$ROOTFS_DIR/etc/luna-rootfs-build-id"
elif [ -r /proc/sys/kernel/random/uuid ]; then
    cat /proc/sys/kernel/random/uuid > "$ROOTFS_DIR/etc/luna-rootfs-build-id"
else
    printf '%s-%s\n' "$(date -u +%s)" "$$" > "$ROOTFS_DIR/etc/luna-rootfs-build-id"
fi
