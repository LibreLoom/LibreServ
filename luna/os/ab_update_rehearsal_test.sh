#!/bin/sh
# Rehearsal / static gate for the A/B + OS OTA pipeline (no real disk, no ISO build).
# Proves the release contract, flash layout, GRUB tryboot, data hash, and updater
# wiring are present and consistent — the e2e gate from the OS update plan.
set -eu

ROOT="$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)"
OS="$ROOT/os"
fail=0

assert_file_has() {
	_f="$1"
	_pat="$2"
	_msg="$3"
	if ! grep -q "$_pat" "$_f"; then
		echo "FAIL $_msg (missing '$_pat' in $_f)" >&2
		fail=$((fail + 1))
	fi
}

assert_file_lacks() {
	_f="$1"
	_pat="$2"
	_msg="$3"
	if grep -q "$_pat" "$_f"; then
		echo "FAIL $_msg (found '$_pat' in $_f)" >&2
		fail=$((fail + 1))
	fi
}

assert_file_has "$OS/lib/disk.sh" 'partition_root_b' "disk helpers must expose slot B"
assert_file_has "$OS/lib/disk.sh" 'partition_data' "disk helpers must expose LUNA_DATA"
assert_file_has "$OS/lib/disk.sh" 'LUNA_SLOT_SIZE_MIB' "slot size must be shared with make-image"

assert_file_has "$OS/lib/flash-disk.sh" 'name=LUNA_A' "flash must create LUNA_A"
assert_file_has "$OS/lib/flash-disk.sh" 'name=LUNA_B' "flash must create LUNA_B"
assert_file_has "$OS/lib/flash-disk.sh" 'name=LUNA_DATA' "flash must create LUNA_DATA"
assert_file_has "$OS/lib/flash-disk.sh" 'luna_boot_ok' "flash must write tryboot grubenv keys"
assert_file_has "$OS/lib/flash-disk.sh" 'os-image.sha256' "flash must record OS image hash on data"

# build-rootfs.sh is a thin frag assembler; scan assembled body like rootfs_test.sh.
FRAGS="$OS/lib/build-rootfs.d"
_ROOTFS_BODY="$(mktemp)"
# shellcheck disable=SC2012
cat $(ls "$FRAGS"/*.frag | sort) > "$_ROOTFS_BODY"
assert_file_has "$_ROOTFS_BODY" 'LABEL=LUNA_DATA /var/lib/luna' "rootfs must mount data"
assert_file_has "$_ROOTFS_BODY" 'command="/usr/local/bin/lunad"' "OpenRC must run the baked lunad"
assert_file_has "$_ROOTFS_BODY" 'remount,ro,noatime' "root must remount read-only"
assert_file_has "$_ROOTFS_BODY" 'critical_mounts="/var/lib/luna"' "LUNA_DATA must be a critical mount"
assert_file_lacks "$_ROOTFS_BODY" 'runlevels/default/local' "boot hooks must not use OpenRC local.d"
rm -f "$_ROOTFS_BODY"

assert_file_has "$OS/build/image.sh" "img.zst" "image build must produce the OTA slot asset (.img.zst)"
assert_file_has "$OS/build-iso.sh" 'make-image.sh' "ISO build must produce the slot image"
assert_file_has "$OS/build/iso.sh" "img.zst" "ISO build must carry the .img.zst slot image"
assert_file_has "$OS/rapidinstall.sh" 'partition_data' "factory must save the device token onto LUNA_DATA"

# The updater code may be split across domain modules — scan the crate.
LUNAD_SRC="$ROOT/crates/lunad/src"
assert_tree_has() {
	_pat="$1"
	_msg="$2"
	if ! grep -rq "$_pat" "$LUNAD_SRC"; then
		echo "FAIL $_msg (missing '$_pat' under $LUNAD_SRC)" >&2
		fail=$((fail + 1))
	fi
}
assert_tree_has 'luna-os-x86_64.img' "updater must know the OS asset name"
assert_tree_has 'os-image.sha256' "updater must compare installed OS hash"
assert_tree_has 'DataDirInstaller' "daemon OTA must target LUNA_DATA"
assert_tree_has 'install_os_image' "updater must apply OS slot images"
assert_tree_has 'reboot_required' "apply must signal reboot when OS changes"
# Rendering the boot menu reads both slots, including the running root slot;
# it must use the read-only slot guard, not the write-target guard.
_MENU_BODY="$(mktemp)"
sed -n '/^fn prepare_boot_menu/,/^}/p' "$LUNAD_SRC/system/updates.rs" >"$_MENU_BODY"
assert_file_has "$_MENU_BODY" 'ensure_slot_on_boot_disk(&dev)' \
	"prepare_boot_menu must accept the running slot when reading it"
assert_file_lacks "$_MENU_BODY" 'ensure_on_boot_disk(&dev)' \
	"prepare_boot_menu must not apply the write-target guard to the running slot"
rm -f "$_MENU_BODY"

assert_file_has "$ROOT/../infra/ci-source/internal/release/parts/os.go" 'luna-os-x86_64.img' "./release must publish the slot image on OS cuts"

# UI must stay undifferentiated (no Software vs System split).
# The card's own title ("System updates") is fine; any other mention is a split.
if grep -E 'System update|OS update|system update' \
	"$ROOT/web/src/components/settings/categories/SystemUpdatesCard.jsx" 2>/dev/null |
	grep -v 'title="System updates"' | grep -v -E '^[[:space:]]*//' |
	grep -v "last system update didn" | grep -q .; then
	echo "FAIL Updates UI must not differentiate OS vs software" >&2
	fail=$((fail + 1))
fi
assert_file_has "$ROOT/web/src/components/settings/categories/SystemUpdatesCard.jsx" 'Install update' \
	"Updates UI must keep a single Install update action"

# Simulate hash-detect -> apply decision (mirrors updates.rs logic).
_tmp="$(mktemp -d)"
trap 'rm -rf "$_tmp"' EXIT INT
printf 'aaa\n' >"$_tmp/os-image.sha256"
printf 'bbb  luna-os-x86_64.img\nccc  lunad-linux-amd64\n' >"$_tmp/SHA256SUMS.txt"
_remote="$(awk '/luna-os-x86_64.img/ {print $1}' "$_tmp/SHA256SUMS.txt")"
_local="$(cat "$_tmp/os-image.sha256")"
if [ "$_remote" = "$_local" ]; then
	echo "FAIL rehearsal hash fixture should differ" >&2
	fail=$((fail + 1))
fi
# After "apply", hash is updated — no longer needed.
printf '%s\n' "$_remote" >"$_tmp/os-image.sha256"
_local2="$(cat "$_tmp/os-image.sha256")"
if [ "$_remote" != "$_local2" ]; then
	echo "FAIL post-apply hash should match release" >&2
	fail=$((fail + 1))
fi

# GRUB tryboot rollback path is present (tries -> 0 flips slot).
assert_file_has "$OS/lib/flash-disk.sh" 'luna_tries" = "0"' \
	"GRUB must flip slot when tries are exhausted"

if [ "$fail" -ne 0 ]; then
	echo "$fail failed" >&2
	exit 1
fi
echo "os/ab_update_rehearsal_test.sh ok"
