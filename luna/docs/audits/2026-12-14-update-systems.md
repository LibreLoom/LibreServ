# Luna update systems audit — 2026-12-14

Scope: the signed-feed receivers and installers for every Luna product, and
the release path that feeds them.

- Luna OS: `lunad` OS image update into the inactive A/B slot
  (`crates/lunad/src/system/updates.rs`, `boot_menu.rs`, `luna-boot-ok`)
- Luna web: Settings -> About -> System updates
- Luna Desktop Windows self-update, Linux Flatpak repo watcher
- Luna Android: F-Droid / sideload only, no in-app updater
- Luna Connect: `infra/connect-deploy/deploy.sh` from the signed feed
- Release publication: `./release`, `infra/ci-source/internal/feed`,
  `infra/ci-source/internal/release/publish`

No physical Luna was booted and no full `./ci run -p luna` was started for this
review. The statements below are source review, live released artifacts,
targeted tests, and a QEMU end-to-end reproduction on provisioned Luna disks.

## Root cause: OS updates always aborted activation (0.0.12 through 0.0.18)

`prepare_boot_menu` in `crates/lunad/src/system/updates.rs` reads both OS slots
to render the GRUB menu before arming an update. Commit `742ddada7` (2026-11-25)
added `ensure_on_boot_disk(&dev)?` inside that per-slot closure. That helper is
a **write-target** guard: it refuses the partition backing `/`. The active slot
is always the partition backing `/`, so the second slot check always failed and
`prepare_boot_menu` returned:

```
The update would overwrite the partition Luna is running from, so Luna stopped. Nothing was installed.
```

The image had already been decompressed and written to the inactive slot at
that point, which is why `apply` returned 500 and the box stayed on the old
version. The same code is present in 0.0.17 and 0.0.18 (no diff in
`updates.rs`, `api/updates.rs`, or `luna-feed` between the tags), so a 0.0.17 box
could never install 0.0.18 over the air.

Reproduced on a real 0.0.17 disk (provisioned from the released image, booted in
QEMU, local signed 0.0.18 feed): `apply` returned HTTP 500 `Luna couldn't
install the update. Try again.`; the log showed the spare-slot filesystem write
followed by the guard warning above.

### Fix

Added `ensure_slot_on_boot_disk`, which only checks that both slots are on the
disk Luna booted from and allows the running root slot. `prepare_boot_menu` now
uses it; `ensure_on_boot_disk` still guards every write target
(`inactive_slot_device`, `find_esp_mount_or_temp`).

Verified in QEMU with a fixed static `lunad` swapped into the 0.0.17 disk:

- Official 0.0.18 image via the local signed feed: `apply` returned 200, the box
  rebooted into 0.0.18, `current_version: 0.0.18`, `update_available: false`,
  `reboot_required: false`, no `os_update_failed`.
- Patched 0.0.19 image applied from the fixed base: 200, rebooted into slot B,
  health reports `0.0.19`; offline slot inspection showed slot A `0.0.18` and
  slot B `0.0.19`.

### Existing 0.0.17 boxes

The daemon that performs activation is the one already running, so publishing a
new image does not rescue an old box over the air: its own buggy `lunad` still
rejects the active slot. With no users to preserve, reflashing is acceptable.
Otherwise replace `lunad` in both slots with a fixed static build (for example
`os/iso/swap-lunad.sh DISK FIXED_LUNAD` offline, or a support shell on the box)
and then update normally. The next release after the fix updates over the air
normally.

## Retired pre-PQ feeds (tidy-up only)

Luna 0.0.12 and older embedded `keys/luna.minisign.pub` and fetched
`<feed>.minisig`. The PQ cutover removed that verifier and deleted the public
key, while the `feeds` branch still carries the old sidecars; their trusted
comments sign older feed bytes (for example `luna stable 0.0.12`). There are no
deployed pre-PQ users, so this is not a blocker and no bridge release or
migration path is needed. Deleting the stale `.minisig` files from `feeds`
would be optional tidying (the release tool never removes sidecars it stops
writing); leaving them does no harm to current PQ receivers. Android has no
in-app updater; Windows `luna-desktop` 0.0.3+ is on the PQ feed.

## Fixed in the update hardening commits

1. **Built-in key was stored as a custom key.** `include_str!` keeps the
   trailing newline of `keys/luna-feed.pub`; `normalize_pub_keys` trims it. A
   channel-only save therefore stored the trimmed built-in key, and
   `using_default_keys()`/`warn_on_custom_keys()` compared it with the
   untrimmed constant. The result was a false "Luna checks updates with a
   different signing key" warning and a frozen future default. Defaults are now
   normalized, channel-only saves store no key text, and the web form compares
   trimmed values too.
2. **Boot confirmation could be skipped when lunad failed.** The OpenRC unit
   used `need luna`; if the new daemon did not start, `luna-boot-ok` never ran,
   so the "lunad did not answer -> reboot to the previous slot" path could not
   fire. It now uses `after luna`, so it always runs and its own health wait
   decides. The ESP mount is retried (three bounded attempts), a dirty FAT is
   repaired once with `fsck.fat -a`, and GRUB writes are synced before unmount.
3. **System check claimed updates could install without checking them.** It
   only looked for `grub-editenv` and `findfs`. It now checks every program the
   updater runs (`findfs`, `blkid`, `lsblk`, `findmnt`, `grub-editenv`, `mount`,
   `umount`, `fsck.fat`, `e2fsck`, `tune2fs`, `e2label`, `blockdev`, `reboot`).
   It also has a new `os_update_record` row: when `os-image.sha256` is missing
   or malformed, the box now says it cannot match the running system instead of
   silently reporting "up to date" forever.
4. **A download could fill the data disk.** Before writing the staging file,
   the updater checks free space and needs the image plus 64 MiB. A shortage is
   a 507 with the two sizes in plain words, not a generic install failure.
5. **The slot cap was a guess.** The decompressor now caps at the real inactive
   partition size (`blockdev --getsize64`), falling back to the fixed limit, so
   an image too large for the slot stops with the existing "larger than the
   space set aside" message instead of writing to the partition's end.
6. **Settlement errors were invisible.** A failed write of the new installed
   hash is now logged; the pending record still stays for a later retry.
7. Update-source buttons now use the shared icon language (Save, RotateCcw, X),
   and "Use defaults" separates multiple key files with a blank line rather than
   merging them into one.

## Remaining findings (not changed here)

- **Windows installer is unsigned.** SmartScreen can block a downloaded update;
  the silent install then fails with no UI. Authenticode should be wired before
  a broad Windows release. The release-side size/sha checks are correct.
- **Windows installs are silent-only.** There is no download progress, no
  "cancelled" state, and a failed installer is only written to stderr. The
  banner itself is correct (state, not toast).
- **Connect deploy needs a Go toolchain on the server.** `verify_sig` builds
  `cmd/lunafeed` on first use. It worked in the stage-only check, but a
  prebuilt verifier would be more robust for a production server.
- **Flatpak watcher only keeps `published` and `version`.** It does not store
  the feed `seq`/digest chain like lunad does. Signed replay with an older
  version is refused, but the chain rule is not enforced there.
- **Feed replay watermark is not fsynced.** `write_feed_seen` replaces the JSON
  without a file/directory flush. A power cut can lose the watermark and allow
  a signed replay; it cannot install an unsigned image.
- **`e2fsck` exit 2 is refused.** It usually means "corrected, reboot advised",
  which is harmless for an unmounted spare slot. The current images are clean.
- **`boot_menu::initrd_name` takes the alphabetically first file.** Today only
  `initramfs-lts` exists, but a future slot with two initramfs files could pick
  the wrong one. Prefer `initramfs-lts`, as `kernel_name` already prefers
  `vmlinuz-lts`.
- **ESP repair can run on an already-mounted ESP.** `find_esp_mount_or_temp`
  repairs before checking whether the branch already mounted it elsewhere.
  Luna OS does not mount the ESP, so this is latent.
- **The 0.0.18 tag is `luna/v0.0.18` on the remote only.** The local
  `luna-v0.0.18` tag is an old legacy tag, not this release. Fetch tags before
  comparing release history.

## Verification in this turn

Live artifacts:

- `luna/stable.json.pq` verifies with `keys/luna-feed.pub`; `seq` 5 and
  `prev` match the 0.0.17 feed bytes.
- `luna-os-x86_64.img.zst` at 0.0.18 is 625,763,836 bytes and sha256
  `5c9ec2cc1891048d468014c59b97ef72ef030f0691a5ae2c3a6f2bf0c63cd5e0`,
  exactly the feed.
- The 0.0.18 image contains `lunad` with version slot `0.0.18`,
  `/usr/local/sbin/luna-boot-ok`, `/etc/init.d/luna-boot-ok` in the default
  runlevel, `vmlinuz-lts`, `initramfs-lts`, `lsblk`, `findmnt`,
  `grub-editenv`, `tune2fs`, `e2label`, `e2fsck`, `fsck.fat`, and `/sbin/reboot`.
- `luna-desktop` 0.0.5 Windows installer and Flatpak input match their feed
  size and sha256.
- `infra/connect-deploy/deploy.sh luna-connect --stage-only` fetched, verified
  and unpacked 0.0.11.

Code and tests:

- `cargo test -p luna-feed`: 4 passed.
- `cargo test -p lunad --lib system::updates`: 41 passed.
- `cargo test -p lunad --lib api::updates`: 11 passed.
- `cargo test -p lunad --lib system::system_health`: 33 passed.
- `npx vitest run .../UpdateSourceCard.test.jsx .../SystemUpdatesCard.test.jsx`:
  15 passed.
- `npx vitest run src/lib/healthChecks.test.js`: 4 passed.
- `sh luna/os/rootfs_test.sh` and `sh luna/os/ab_update_rehearsal_test.sh`: ok;
  the rehearsal gate now also asserts `prepare_boot_menu` uses
  `ensure_slot_on_boot_disk`, not the write-target guard.
- `./ci check -r`: 13 passed, 0 failed. Luna web typecheck, ESLint, colour
  scan, motion scan and the Connect web typecheck passed.
- Manual QEMU end-to-end checks: reproduced the 0.0.17 -> 0.0.18 HTTP 500 with
  the released 0.0.17 disk before the fix; after swapping in the fixed static
  `lunad`, applied the official 0.0.18 image (200, rebooted, `current_version`
  0.0.18) and a patched 0.0.19 image (200, rebooted into slot B, health reports
  0.0.19, slots offline show A 0.0.18 / B 0.0.19).

Not run: the full `./ci run -p luna` gate, the containerized QEMU e2e
update/rollback stage suite, and a physical update. Those are required before a
release that contains these changes.
