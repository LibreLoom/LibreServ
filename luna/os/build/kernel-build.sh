#!/bin/sh
# Build the kernel a Luna slot boots from, INSIDE build/Containerfile.os.
# Never calls podman or sudo.
#
# Why Luna builds its own: the common boot storage path (libata/AHCI, sd, NVMe,
# mmc, USB storage, virtio-blk) is built into the kernel so ordinary boxes do
# not depend on initramfs timing. Alpine's linux-lts package ships those drivers
# as modules, so its config is the starting point — every other root-capable
# controller stays available as a module for the storage initramfs.
#
#   out: /out/vmlinuz-lts, /out/modules/<uname -r>
#   env: JOBS (default: all cores)
#        KERNEL_BUILD_DIR (default /build): where the source, config and object
#        tree live. The image build attaches a host directory there (the image's
#        build-mounts), so a later build recompiles only what the recipe changed
#        instead of the whole kernel again.
#        KERNEL_CONFIG_ONLY=1 stops after the config is resolved and checked,
#        for verifying an edit here without waiting for the compile.
set -eu
KERNEL_VERSION=6.18.67
KERNEL_SHA256=5101aecb9198c8153f6915b5f5186333b8e5f01b7f19ae465f39c14dc3a0a54c
JOBS="${JOBS:-$(nproc)}"
BUILD="${KERNEL_BUILD_DIR:-/build}"

if [ "$(uname -m)" != x86_64 ]; then
	echo "error: the Luna kernel is built on an x86_64 host, not $(uname -m)" >&2
	exit 1
fi
for _t in gcc make bc bison flex bash ld.bfd objcopy tar xz curl sha256sum; do
	command -v "$_t" >/dev/null || { echo "error: kernel build needs $_t" >&2; exit 1; }
done

# Alpine's own kernel config is the base: it is the same one the package was
# built from, so nothing a Luna box could need is dropped by accident. The
# Containerfile copies it out of the package into /alpine-boot.
_cfg="$(ls /alpine-boot/config-* /boot/config-* 2>/dev/null | head -1)"
[ -n "$_cfg" ] || { echo "error: no Alpine kernel config in /alpine-boot or /boot" >&2; exit 1; }
_kv="$(basename "$_cfg" | sed 's/^config-//')"
case "$_kv" in
"$KERNEL_VERSION"-*) ;;
*)
	echo "error: Alpine ships kernel $_kv, this build is pinned to $KERNEL_VERSION; bump KERNEL_VERSION and KERNEL_SHA256 here when the Alpine pin moves" >&2
	exit 1
	;;
esac
# module tree name (uname -r) of the kernel being built
_lv="$(printf '%s' "$_kv" | sed "s/^$KERNEL_VERSION//")"

w="$(mktemp -d)"
trap 'rm -rf "$w"' EXIT

# The source comes from kernel.org, pinned: the config is Alpine's, the tree is
# upstream's, and a moving target is not allowed. The tarball stays in the build
# directory, so a later build does not download it again.
_src="linux-$KERNEL_VERSION.tar.xz"
mkdir -p "$BUILD"
echo "==> kernel $KERNEL_VERSION source"
if ! printf '%s  %s\n' "$KERNEL_SHA256" "$BUILD/$_src" | sha256sum -c - >/dev/null 2>&1; then
	curl -fsSL --retry 3 -o "$BUILD/$_src.part" \
		"https://cdn.kernel.org/pub/linux/kernel/v$(printf '%s' "$KERNEL_VERSION" | cut -d. -f1).x/$_src"
	mv "$BUILD/$_src.part" "$BUILD/$_src"
fi
printf '%s  %s\n' "$KERNEL_SHA256" "$BUILD/$_src" | sha256sum -c - >/dev/null || {
	echo "error: kernel source does not match KERNEL_SHA256" >&2
	exit 1
}

# One version at a time in the build directory: an old tree is several gigabytes.
for _old in "$BUILD"/linux-*/; do
	[ -d "$_old" ] || continue
	[ "$(cd "$_old" && pwd)" = "$BUILD/linux-$KERNEL_VERSION" ] || rm -rf "$_old"
done
for _old in "$BUILD"/linux-*.tar.xz; do
	[ -f "$_old" ] || continue
	[ "$_old" = "$BUILD/$_src" ] || rm -f "$_old"
done

TREE="$BUILD/linux-$KERNEL_VERSION"
[ -d "$TREE" ] || tar -xf "$BUILD/$_src" -C "$BUILD"
[ -d "$TREE" ] || { echo "error: $_src did not unpack into $TREE" >&2; exit 1; }
cd "$TREE"

# Objects a newer compiler produced must not be linked with older ones, so a
# toolchain change is the one thing that throws the cached tree away.
_cc="$(cc --version | head -1) / $(ld.bfd --version | head -1)"
if [ ! -f .luna-toolchain ] || [ "$(cat .luna-toolchain)" != "$_cc" ]; then
	echo "==> new toolchain, starting the cached kernel tree clean"
	make -s mrproper
	printf '%s\n' "$_cc" > .luna-toolchain
fi

cp "$_cfg" .config

# Stacks the image never ships: it is a headless, wired appliance with no GPU,
# camera, sound card or radio, and it mounts no network filesystem. The rootfs
# step (lib/build-rootfs.d/06.frag) deletes these from the module tree once the
# initramfs is built, so compiling them is pure waste — the GPU, media and sound
# trees are most of the build.
#
# One deliberate exception below: the DRM core with simpledrm stays built in.
# It is not a GPU driver — it binds the firmware-provided GOP framebuffer
# (sysfb registers a simple-framebuffer device when SYSFB_SIMPLEFB parses the
# mode, and simpledrm is the only x86 driver for it). Without it a UEFI box
# boots with no console at all: GRUB prints "Booting 'Luna'" and the screen
# never changes, while lunad actually serves. BIOS boots were unaffected
# (vgacon), which hid this in the QEMU e2e (BIOS only). Every real GPU driver
# (i915, amdgpu, radeon, nouveau) stays pruned.
#
# Storage is deliberately absent from this list. The slot's initramfs is built
# from this module tree and keeps every root-disk controller (scsi, ata, nvme,
# mmc, usb, virtio, block, firewire), so a card the installer can put Luna on
# must still have its driver here.
PRUNE_DIRS="
drivers/accel drivers/gpu drivers/infiniband drivers/media
drivers/bluetooth drivers/net/wireless
drivers/net/appletalk drivers/net/arcnet drivers/net/can drivers/net/dsa
drivers/net/fddi drivers/net/hamradio drivers/net/ieee802154 drivers/net/ppp
drivers/net/slip drivers/net/team drivers/net/wan drivers/net/wwan
drivers/gnss drivers/parport drivers/pps drivers/uio
fs/9p fs/afs fs/ceph fs/gfs2 fs/jffs2 fs/nfs fs/nfsd fs/nilfs2 fs/ocfs2
fs/orangefs fs/pstore fs/smb fs/ubifs
net/bluetooth net/mac80211 net/wireless
sound
"
_syms="$w/prune.syms"
: >"$_syms"
for _d in $PRUNE_DIRS; do
	[ -d "$_d" ] || continue
	find "$_d" \( -name Kconfig -o -name 'Kconfig.*' \) -type f -exec \
		sed -E -n 's/^[[:space:]]*(menuconfig|config)[[:space:]]+([A-Za-z0-9_]+).*/\2/p' {} + \
		>>"$_syms"
done
sort -u -o "$_syms" "$_syms"
# Only symbols this config has on can be turned off; the others are off already,
# and an int or string symbol must not be given "is not set" (Kconfig only
# warns, then picks a default for it).
awk -F= '/^CONFIG_[A-Za-z0-9_]+=[ym]$/ { sub(/^CONFIG_/, "", $1); print $1 }' .config | sort -u >"$w/on.syms"
comm -12 "$_syms" "$w/on.syms" >"$w/off.syms"
echo "==> turning off $(wc -l <"$w/off.syms") of $(wc -l <"$_syms") config symbols under the trees the image never ships"
# scripts/config reads one `-d SYM` pair per option, on its command line. An even
# chunk size keeps every -d with its symbol.
sed 's/^/-d /' "$w/off.syms" | xargs -r -n 400 ./scripts/config --file .config

# Boot path built in, everything else left as Alpine ships it. A driver that is
# built in is also still loadable by name (modprobe finds it in modules.builtin).
./scripts/config --file .config \
	-e SCSI -e SCSI_MOD -e BLK_DEV_SD \
	-e ATA -e ATA_PIIX -e SATA_AHCI \
	-e VIRTIO -e VIRTIO_PCI -e VIRTIO_BLK -e SCSI_VIRTIO \
	-e NVME_CORE -e BLK_DEV_NVME \
	-e MMC -e MMC_BLOCK -e MMC_SDHCI -e MMC_SDHCI_PCI -e MMC_SDHCI_ACPI \
	-e EXT4_FS \
	-e USB -e USB_XHCI_HCD -e USB_EHCI_HCD -e USB_STORAGE -e USB_UAS \
	-e DRM -e DRM_SIMPLEDRM -e DRM_FBDEV_EMULATION \
	--set-str MODULE_SIG_KEY certs/signing_key.pem
# Nothing in the image reads debug data: the crash path is lunad's own log, not
# a symbolized backtrace, and build/validate-rootfs.sh refuses to ship a
# System.map. Dropping it roughly halves the build.
./scripts/config --file .config \
	-d DEBUG_INFO -d DEBUG_INFO_BTF -d DEBUG_INFO_BTF_MODULES \
	-e DEBUG_INFO_NONE
make -s ARCH=x86_64 olddefconfig

# The whole point of this build: prove the boot path is not a module.
# DRM_SIMPLEDRM is on the list for the same reason as the storage drivers:
# with SYSFB_SIMPLEFB, sysfb registers only a simple-framebuffer device on
# UEFI, and simpledrm is the only driver that binds it.
for _s in SCSI BLK_DEV_SD ATA SATA_AHCI EXT4_FS VIRTIO_BLK VIRTIO_PCI \
	BLK_DEV_NVME NVME_CORE MMC_BLOCK USB_STORAGE USB_XHCI_HCD \
	DRM DRM_SIMPLEDRM DRM_FBDEV_EMULATION; do
	grep -q "^CONFIG_$_s=y$" .config \
		|| { echo "error: CONFIG_$_s is not built into the kernel" >&2; exit 1; }
done
# And that the prune still holds: a Kconfig dependency that selects one of these
# back would quietly add an hour to every build and megabytes to the image.
# DRM itself is exempt (core + simpledrm above); the GPU drivers are not.
for _s in DRM_I915 DRM_AMDGPU DRM_RADEON DRM_NOUVEAU \
	SOUND MEDIA_SUPPORT INFINIBAND BT CFG80211; do
	if grep -q "^CONFIG_$_s=[ym]$" .config; then
		echo "error: CONFIG_$_s is still on after the prune in kernel-build.sh; find what selects it and add that to PRUNE_DIRS" >&2
		exit 1
	fi
done

if [ -n "${KERNEL_CONFIG_ONLY:-}" ]; then
	echo "==> config only, stopping before the compile"
	exit 0
fi

echo "==> kernel $KERNEL_VERSION$_lv: bzImage + modules (jobs $JOBS)"
make -j"$JOBS" ARCH=x86_64 LOCALVERSION="$_lv" bzImage modules
rm -rf /out/modroot
mkdir -p /out/modroot
# INSTALL_MOD_STRIP=1 strips the debug data the size check would otherwise carry
# into every download.
make -s -j"$JOBS" ARCH=x86_64 LOCALVERSION="$_lv" \
	INSTALL_MOD_PATH=/out/modroot INSTALL_MOD_STRIP=1 modules_install
mkdir -p /out
rm -rf /out/modules /out/vmlinuz-lts
cp arch/x86/boot/bzImage /out/vmlinuz-lts
mv /out/modroot/lib/modules /out/modules
rm -rf /out/modroot
printf '%s\n' "$KERNEL_VERSION$_lv" > /out/kernel-release
echo "KERNEL_OK $(cat /out/kernel-release)"
