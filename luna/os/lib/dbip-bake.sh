#!/bin/sh
# Pinned DB-IP Lite City bake helper for Luna OS rootfs builds.
# Sourced by build-rootfs.d/00.frag; never fetches an unpinned archive.
# shellcheck shell=sh

DBIP_VERSION="${DBIP_VERSION:-2026-12}"
# SHA-256 of the release archive for exactly that version (re-check when
# bumping DBIP_VERSION).
DBIP_SHA256="${DBIP_SHA256:-9d04994aff5295a26485012de9ef78510b62d2855f23b770f6934235afc12ae4}"
DBIP_URL="https://download.db-ip.com/free/dbip-city-lite-${DBIP_VERSION}.mmdb.gz"

luna_dbip_sha256() {
    sha256sum "$1" 2>/dev/null | awk '{print $1}'
}

# Verify (or download and verify) the pinned archive, then decompress it to $1.
# A checksum mismatch fails loudly and removes both the bad download and a bad
# cache entry.
luna_dbip_bake_city() {
    _dest="$1"
    _tmp="$(mktemp)" || return 1
    _cached=""
    if [ -d "${LUNA_CACHE_DIR:-/nonexistent}" ]; then
        _cached="$LUNA_CACHE_DIR/dbip-city-lite-${DBIP_VERSION}.mmdb.gz"
    fi
    _have=0
    if [ -n "$_cached" ] && [ -s "$_cached" ]; then
        if [ "$(luna_dbip_sha256 "$_cached")" = "$DBIP_SHA256" ]; then
            cp "$_cached" "$_tmp" || { rm -f "$_tmp"; return 1; }
            _have=1
        else
            echo "warning: cached DB-IP City archive does not match its pinned SHA-256; discarding it" >&2
            rm -f "$_cached"
        fi
    fi
    if [ "$_have" = 0 ]; then
        if ! curl -fsSL --proto '=https' --tlsv1.2 -o "$_tmp" "$DBIP_URL"; then
            rm -f "$_tmp"
            echo "error: could not download pinned DB-IP City archive $DBIP_URL" >&2
            return 1
        fi
    fi
    if [ "$(luna_dbip_sha256 "$_tmp")" != "$DBIP_SHA256" ]; then
        rm -f "$_tmp"
        echo "error: DB-IP City archive ${DBIP_VERSION} does not match its pinned SHA-256" >&2
        return 1
    fi
    if [ -n "$_cached" ] && [ "$_have" = 0 ]; then
        cp "$_tmp" "$_cached.tmp" && mv "$_cached.tmp" "$_cached" \
            || rm -f "$_cached.tmp"
    fi
    mkdir -p "$(dirname "$_dest")" || { rm -f "$_tmp"; return 1; }
    if ! gzip -dc "$_tmp" > "$_dest"; then
        rm -f "$_tmp" "$_dest"
        echo "error: could not decompress DB-IP City archive ${DBIP_VERSION}" >&2
        return 1
    fi
    rm -f "$_tmp"
    if [ ! -s "$_dest" ]; then
        rm -f "$_dest"
        echo "error: DB-IP City database is empty after decompression" >&2
        return 1
    fi
    chmod 0644 "$_dest"
    return 0
}
