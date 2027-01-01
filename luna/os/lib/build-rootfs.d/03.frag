# Remount root read-only in the boot runlevel, before lunad or other writers start.
cat > "$ROOTFS/usr/local/sbin/luna-root-ro" <<'NORW'
#!/bin/sh
exec mount -o remount,ro,noatime /
NORW
chmod +x "$ROOTFS/usr/local/sbin/luna-root-ro"

cat > "$ROOTFS/etc/init.d/luna-root-ro" <<'INIT'
#!/sbin/openrc-run
description="Remount Luna OS root read-only"
start() {
    ebegin "Remounting the Luna OS root read-only"
    /usr/local/sbin/luna-root-ro
    eend $?
}
depend() {
    need localmount
    # bootmisc cleans /run and /tmp; it must finish before / goes read-only.
    after bootmisc
    before luna-input luna-network luna avahi-daemon
}
INIT
chmod +x "$ROOTFS/etc/init.d/luna-root-ro"

# Mark tryboot success after lunad is up (best-effort; must never block boot).
cat > "$ROOTFS/usr/local/sbin/luna-boot-ok" <<'BOOTOK'
#!/bin/sh
# Call this boot good only once lunad really answers ("started" just means the
# supervisor launched it). Then clear GRUB's tryboot failure state and tell
# lunad: /run/luna/boot-ok holds this boot's id, written only after GRUB's
# luna_boot_ok=1 was saved. lunad records a new OS image as installed only once
# it sees that file, so it never gets ahead of GRUB. /run is empty after reboot.
#
# If lunad never answers while GRUB is still trying a new slot (luna_boot_ok=0),
# reboot: GRUB counts the failed try and, after three, goes back to the old slot.
if ! command -v grub-editenv >/dev/null 2>&1; then
    exit 0
fi
_up=0
_i=0
while [ "$_i" -lt 45 ]; do
    if curl -fs -m 2 -o /dev/null http://127.0.0.1/api/v1/health 2>/dev/null; then
        _up=1
        break
    fi
    _i=$((_i + 1))
    sleep 2
done
_saved=0
_pending=0
# Alpine uses mdev, which need not create /dev/disk/by-label links. Resolve
# the GPT name, then require the same parent disk as the running root slot.
_root_dev="$(findmnt -n -o SOURCE / 2>/dev/null)"
_root_disk="$(lsblk -ndo PKNAME "$_root_dev" 2>/dev/null)"
for _esp in $(blkid -t PARTLABEL=LUNAESP -o device 2>/dev/null); do
    [ -e "$_esp" ] || continue
    [ -n "$_root_disk" ] || continue
    [ "$(lsblk -ndo PKNAME "$_esp" 2>/dev/null)" = "$_root_disk" ] || continue
    _m="$(mktemp -d /tmp/luna-esp.XXXXXX 2>/dev/null)" || continue
    # A cut-power update can leave the FAT dirty, and the kernel then refuses
    # the write mount that confirms the boot. Repair it once and retry, still
    # bounded so a broken ESP never holds the boot forever.
    _mounted=0
    _try=0
    while [ "$_try" -lt 3 ]; do
        if timeout 5 mount -o rw "$_esp" "$_m" 2>/dev/null; then
            _mounted=1
            break
        fi
        if [ "$_try" -eq 0 ] && command -v fsck.fat >/dev/null 2>&1; then
            fsck.fat -a "$_esp" >/dev/null 2>&1 || true
        fi
        _try=$((_try + 1))
        sleep 1
    done
    if [ "$_mounted" = 1 ]; then
        if [ "$(grub-editenv "$_m/grub/grubenv" list 2>/dev/null | sed -n 's/^luna_boot_ok=//p')" = 0 ]; then
            _pending=1
        fi
        if [ "$_up" = 1 ]; then
            # Record the slot this boot is really running from: if GRUB had to fall
            # back to the other system, the next boot should start there too.
            _running="$(sed -n 's/.*luna\.slot=\([AB]\).*/\1/p' /proc/cmdline)"
            [ -z "$_running" ] || grub-editenv "$_m/grub/grubenv" set "luna_slot=$_running" 2>/dev/null || true
            if grub-editenv "$_m/grub/grubenv" set luna_boot_ok=1 2>/dev/null; then
                _saved=1
            fi
            grub-editenv "$_m/grub/grubenv" set luna_tries=3 2>/dev/null || true
        fi
        # The marker below tells lunad the boot is confirmed; the GRUB write
        # must reach the card first, or a power cut would arm a rollback the
        # box never actually confirmed.
        sync
        umount "$_m" 2>/dev/null || true
    else
        logger -t luna-boot-ok "Could not open the boot partition to confirm this boot." 2>/dev/null || true
    fi
    rmdir "$_m" 2>/dev/null || true
    break
done
if [ "$_up" = 0 ] && [ "$_pending" = 1 ]; then
    logger -t luna-boot-ok "Luna did not start on the new system; restarting so the previous one can take over" 2>/dev/null || true
    sync
    reboot -f
fi
if [ "$_saved" = 1 ] && [ -r /proc/sys/kernel/random/boot_id ]; then
    mkdir -p /run/luna 2>/dev/null || true
    _tmp=/run/luna/boot-ok.tmp
    if cat /proc/sys/kernel/random/boot_id > "$_tmp" 2>/dev/null; then
        mv "$_tmp" /run/luna/boot-ok 2>/dev/null || true
    fi
fi
exit 0
BOOTOK
chmod +x "$ROOTFS/usr/local/sbin/luna-boot-ok"

cat > "$ROOTFS/etc/init.d/luna-boot-ok" <<'INIT'
#!/sbin/openrc-run
description="Mark Luna GRUB tryboot successful"
start() {
    ebegin "Marking this boot successful"
    /usr/local/sbin/luna-boot-ok
    eend $?
}
depend() {
    # `after`, not `need`: the script's own health wait decides whether the
    # daemon is usable, and it must still run (and reboot to the previous
    # system) when lunad refuses to start at all.
    after luna
    keyword -timeout -noparallel
}
INIT
chmod +x "$ROOTFS/etc/init.d/luna-boot-ok"

# Install the daemon binary.
install -m 0755 "$BIN" "$ROOTFS/usr/local/bin/lunad"
CONSOLE_BIN="${LUNA_CONSOLE_BIN:-}"
if [ -z "$CONSOLE_BIN" ]; then
    CONSOLE_BIN="$(dirname "$BIN")/luna-console"
fi
if [ ! -x "$CONSOLE_BIN" ]; then
    echo "missing luna-console binary next to lunad ($CONSOLE_BIN)" >&2
    echo "build it first: cargo build --release -p lunad --bin luna-console (musl) or set LUNA_CONSOLE_BIN" >&2
    exit 1
fi
install -m 0755 "$CONSOLE_BIN" "$ROOTFS/usr/local/bin/luna-console"

# Photo search's model runner (os/clip/luna-clip.cpp). lunad is a static
# binary and can't load ONNX Runtime itself, so this small program does,
# built here against the same Alpine onnxruntime the image ships.
_clip_tmp="$(mktemp -d)"
g++ -O2 -std=c++17 -Wall -Werror -I/usr/include/onnxruntime \
    "$ROOT/os/clip/luna-clip.cpp" -lonnxruntime -o "$_clip_tmp/luna-clip" \
    || { echo "luna-clip did not build" >&2; exit 1; }
install -m 0755 "$_clip_tmp/luna-clip" "$ROOTFS/usr/local/bin/luna-clip"
rm -rf "$_clip_tmp"

# People in Photos' face detector and embedder (os/face/luna-face.cpp), built
# against the same Alpine onnxruntime.
_face_tmp="$(mktemp -d)"
g++ -O2 -std=c++17 -Wall -Werror -I/usr/include/onnxruntime \
    "$ROOT/os/face/luna-face.cpp" -lonnxruntime -o "$_face_tmp/luna-face" \
    || { echo "luna-face did not build" >&2; exit 1; }
install -m 0755 "$_face_tmp/luna-face" "$ROOTFS/usr/local/bin/luna-face"
rm -rf "$_face_tmp"
mkdir -p "$ROOTFS/var/lib/luna"



# Seed console issue file (lunad overwrites with live IP and the device token state).
cat > "$ROOTFS/var/lib/luna/issue" <<'ISSUE'

============================================================
  Luna is starting. Open it from a browser.
============================================================

ISSUE

# Console accounts (HDMI/USB keyboard only; no SSH).
# `root` keeps an empty password for local tty1 login.
# `luna` stays locked (!). Rootfs is remounted read-only later.
if grep -q "^root:" "$ROOTFS"/etc/passwd; then
    sed -i -E "s|^root:([^:]*):([^:]*):([^:]*):([^:]*):([^:]*):[^:]*$|root:\1:\2:\3:\4:\5:/bin/ash|" "$ROOTFS"/etc/passwd
fi
if ! grep -q "^luna:" "$ROOTFS"/etc/passwd; then
    echo "luna:x:1000:1000:Luna:/home/luna:/sbin/nologin" >> "$ROOTFS"/etc/passwd
    echo "luna:x:1000:" >> "$ROOTFS"/etc/group
    mkdir -p "$ROOTFS"/home/luna
    chown 1000:1000 "$ROOTFS"/home/luna
else
    sed -i -E "s|^luna:([^:]*):([^:]*):([^:]*):([^:]*):([^:]*):[^:]*$|luna:\1:\2:\3:\4:\5:/sbin/nologin|" "$ROOTFS"/etc/passwd
fi
# Empty hash for root (blank password login); lock luna.
if grep -q "^root:" "$ROOTFS"/etc/shadow; then
    sed -i -E "s|^root:[^:]*:|root::|" "$ROOTFS"/etc/shadow
else
