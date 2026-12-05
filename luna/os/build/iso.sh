#!/bin/sh
# Rapidinstall ISO, IN-CONTAINER step (runs inside build/Containerfile.iso).
# Never calls podman or sudo, and needs no root on the host.
#
#   in:  OSDIR   (/luna/os, read-only) installer scripts, package lists, hooks
#        PAYLOAD (/payload, read-only) must hold luna-os-x86_64.img.zst and its
#                .sha256. The image carries the daemon, cloudflared and both
#                editor packs, so nothing else is needed here.
#        CACHE   (/cache, optional volume) apt downloads + the finished live
#                system, reused while its inputs are unchanged
#   out: OUT/luna-rapidinstall-x86_64.iso   BIOS+UEFI hybrid, volume LUNAINST
#   env: LIVE_ONLY=1 builds (or finds) only the cached live system and needs
#        no payload. ARCH SUITE DEBIAN_MIRROR XZ_THREADS LUNA_LIVE_REFRESH (forces a rebuild
#        of the cached live system, e.g. to pick up Debian updates)
set -eu

OSDIR="${OSDIR:-/luna/os}"
PAYLOAD="${PAYLOAD:-/payload}"
OUT="${OUT:-/out}"
CACHE="${CACHE:-/cache}"
ARCH="${ARCH:-x86_64}"
SUITE="${SUITE:-bookworm}"
MIRROR="${DEBIAN_MIRROR:-http://deb.debian.org/debian}"
THREADS="${XZ_THREADS:-$(nproc)}"
WORK="${WORK:-/build}"
ISO="$OUT/luna-rapidinstall-$ARCH.iso"
IMG="luna-os-$ARCH.img.zst"

# What find-media.sh and the installer rely on (see README: kernel line).
LIVE_APPEND='boot=live text nomodeset console=tty0 net.ifnames=0 biosdevname=0 init=/usr/lib/luna-installer/init.sh'
VOLID=LUNAINST

die() {
	echo "ERROR: $*" >&2
	exit 1
}

mkdir -p "$OUT" "$WORK"
rm -rf "$WORK/iso"
mkdir -p "$WORK/iso/live" "$WORK/iso/boot/grub" "$WORK/iso/luna/lib"

# --- the live system (cached while its inputs are unchanged) ----------------
# build/live.sh builds filesystem.squashfs + vmlinuz + initrd.img. The cache key
# covers everything that shapes them: that script, the customize hook, the
# package lists / hooks / includes, find-media.sh, the toolchain Containerfile
# and the base image name. grub.cfg and the payload are outside it on purpose.
KEY="$(
	{
		printf 'suite=%s mirror=%s refresh=%s base=%s\n' "$SUITE" "$MIRROR" "${LUNA_LIVE_REFRESH:-}" "${DEBIAN_IMAGE:-}"
		(cd "$OSDIR" && find debian-live/config iso/find-media.sh build/live.sh build/iso-customize.sh \
			build/Containerfile.iso -type f | LC_ALL=C sort |
			while read -r f; do printf '%s %s\n' "$f" "$(sha256sum <"$f" | awk '{print $1}')"; done)
	} | sha256sum | awk '{print substr($1, 1, 16)}'
)"
LIVE_CACHE="$CACHE/live-$KEY"
if [ -s "$LIVE_CACHE/filesystem.squashfs" ] && [ -s "$LIVE_CACHE/vmlinuz" ] && [ -s "$LIVE_CACHE/initrd.img" ]; then
	echo "==> live system: reusing cached build $KEY"
	cp "$LIVE_CACHE/filesystem.squashfs" "$LIVE_CACHE/vmlinuz" "$LIVE_CACHE/initrd.img" "$WORK/iso/live/"
else
	OSDIR="$OSDIR" CACHE="$CACHE" WORK="$WORK" LIVE_OUT="$WORK/iso/live" SUITE="$SUITE" \
		DEBIAN_MIRROR="$MIRROR" XZ_THREADS="$THREADS" sh "$OSDIR/build/live.sh"
	mkdir -p "$LIVE_CACHE"
	for f in filesystem.squashfs vmlinuz initrd.img; do
		cp "$WORK/iso/live/$f" "$LIVE_CACHE/$f.tmp" && mv "$LIVE_CACHE/$f.tmp" "$LIVE_CACHE/$f"
	done
	# Keep only the newest cached live system.
	for d in "$CACHE"/live-*; do
		[ "$d" = "$LIVE_CACHE" ] || rm -rf "$d"
	done
fi

# LIVE_ONLY=1 stops here: the release tool builds the live system as its own
# job, in parallel with the OS image, and the ISO job then finds it cached.
[ -z "${LIVE_ONLY:-}" ] || exit 0

[ -s "$PAYLOAD/$IMG" ] || die "missing $PAYLOAD/$IMG: build the OS image first"
[ -s "$PAYLOAD/$IMG.sha256" ] || die "missing $PAYLOAD/$IMG.sha256"
# The installer trusts this file; make sure it describes exactly these bytes.
_want="$(awk '{print $1; exit}' "$PAYLOAD/$IMG.sha256")"
_have="$(sha256sum "$PAYLOAD/$IMG" | awk '{print $1}')"
[ "$_want" = "$_have" ] || die "$IMG does not match its .sha256"

# --- the Luna payload at /luna ----------------------------------------------
echo "==> Luna payload"
LUNA="$WORK/iso/luna"
install -m 0755 "$OSDIR/rapidinstall.sh" "$LUNA/rapidinstall.sh"
for f in disk.sh flash-disk.sh console.sh factory-assets.sh; do
	install -m 0644 "$OSDIR/lib/$f" "$LUNA/lib/$f"
done
chmod 0755 "$LUNA/lib/flash-disk.sh"
# The image is grafted from the payload directory instead of copied. It already
# holds the daemon, cloudflared and the editor packs, so it is the only file.
GRAFTS="$WORK/grafts"
: >"$GRAFTS"
for f in "$IMG" "$IMG.sha256"; do
	printf -- '-map %s /luna/%s\n' "$PAYLOAD/$f" "$f" >>"$GRAFTS"
done

# --- boot menu --------------------------------------------------------------
cat >"$WORK/iso/boot/grub/grub.cfg" <<GRUBCFG
set timeout=2
set default=0
insmod iso9660
insmod part_gpt
insmod part_msdos
# Hand the kernel a framebuffer on UEFI (no VGA text mode there): without a
# video driver GRUB says "booting in blind mode" and the screen stays empty.
if [ "\$grub_platform" = "efi" ]; then
	insmod all_video
	insmod efi_gop
	insmod efi_uga
	set gfxpayload=keep
fi
# Plain VGA text console: gfxterm without a font file in the ISO renders
# nothing on firmware whose GOP handling differs from QEMU's.
terminal_output console
# UEFI hybrid boots often start with \$root on the small ESP FAT, which has no
# /live/. Find the ISO9660 volume that holds the live kernel.
search --no-floppy --set=root --file /live/vmlinuz
menuentry "Luna rapidinstall" {
	linux /live/vmlinuz $LIVE_APPEND
	initrd /live/initrd.img
}
menuentry "Luna rapidinstall (failsafe)" {
	linux /live/vmlinuz $LIVE_APPEND memtest noapic noapm nodma nomce nolapic nosmp
	initrd /live/initrd.img
}
GRUBCFG

# --- hybrid ISO -------------------------------------------------------------
# Writable factory FAT (LUNAASSETS): the TOKENS device-token magazine + later device photos.
# ISO9660 is read-only after dd; this appended partition is mountable rw.
ASSETS="$WORK/lunaassets.img"
rm -f "$ASSETS"
truncate -s 256M "$ASSETS"
mkfs.vfat -F 32 -n LUNAASSETS "$ASSETS" >/dev/null

echo "==> hybrid ISO (BIOS + UEFI)"
# Write the ISO to a lock-protected per-run directory on OUT's filesystem so
# concurrent runs never collide on a shared temp name, an existing ISO stays
# intact if grub-mkrescue fails, and SIGKILLed runs are reclaimed next run.
if command -v flock >/dev/null 2>&1; then
	exec 6>"$OUT/.iso-tmp-$ARCH.lock"
	flock -x 6
	for _old in "$OUT"/.tmp-iso-"$ARCH".*; do
		[ -d "$_old" ] || continue
		if [ ! -e "$_old/.active.lock" ] || flock -n "$_old/.active.lock" true 2>/dev/null; then
			rm -rf "$_old"
		fi
	done
	ISO_TMPDIR="$(mktemp -d "$OUT/.tmp-iso-$ARCH.XXXXXX")"
	exec 7>"$ISO_TMPDIR/.active.lock"
	flock -x 7
	flock -u 6
	exec 6>&-
else
	ISO_TMPDIR="$(mktemp -d "$OUT/.tmp-iso-$ARCH.XXXXXX")"
fi
trap 'rm -rf "$ISO_TMPDIR"' EXIT
TMP_ISO="$ISO_TMPDIR/luna-rapidinstall-$ARCH.iso"
# grub-mkrescue adds the BIOS El Torito image, the EFI image and the hybrid
# MBR/GPT; everything after -- goes to xorriso. It puts its EFI partition at
# 2, so LUNAASSETS is partition 3, as before.
# Everything after -- is native xorriso syntax; -map adds the big payload files
# from the payload directory instead of copying them into the tree first.
# shellcheck disable=SC2046
grub-mkrescue -o "$TMP_ISO" --product-name="Luna rapidinstall" \
	"$WORK/iso" \
	-- -volid "$VOLID" -application_id "Luna rapidinstall" -joliet on \
	-append_partition 3 0x0c "$ASSETS" \
	$(tr '\n' ' ' <"$GRAFTS") >"$WORK/mkrescue.log" 2>&1 \
	|| { tail -30 "$WORK/mkrescue.log" >&2; die "grub-mkrescue failed"; }

chmod 0644 "$TMP_ISO"
mv -f "$TMP_ISO" "$ISO"
printf 'built %s (%s bytes, volume %s)\n' "$ISO" "$(wc -c <"$ISO" | tr -d ' ')" "$VOLID"
