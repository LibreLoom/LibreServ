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
review. The statements below are source review plus the live released artifacts
and targeted tests listed at the end.

## Blocker: a pre-PQ Luna box cannot verify today's feed

Luna 0.0.12 and older embedded `keys/luna.minisign.pub` (key id
`7AA9417DBF891F5E`) and fetched `<feed>.minisig`. The PQ cutover removed that
verifier from lunad and deleted the public key, but the `feeds` branch still
carries the old sidecar files. They are **stale**:

```
$ minisign -Vm luna/stable.json -x luna/stable.json.minisig \
    -p keys/luna.minisign.pub   # from luna/v0.0.12
Signature verification failed
```

The current `luna/stable.json.minisig` trusted comment names
`luna stable 0.0.12`, so it signs the 0.0.12 bytes, not the 0.0.18 feed. The
same is true for `luna-desktop/stable.json.minisig` (last legacy signature over
a pre-0.0.3 feed). A 0.0.12 box therefore reports "That update could not be
verified. Nothing was installed." for every check. Newer 0.0.13+ boxes fetch
`.json.pq` and are fine; the current feed verifies against
`keys/luna-feed.pub`, its `seq`/`prev` match the 0.0.17 feed, and the 0.0.18
image on the registry matches the feed's size and sha256.

This is a release-graph migration blocker, not a fault in the current release:

1. **If the retired minisign secret still exists** (`~/.minisign/luna.key`,
   key id `7AA9417DBF891F5E`), cut one bridge release signed with both the PQ key
   and that key. Old boxes verify `.minisig`, install the image, and are then
   PQ-capable. This needs the old public key restored for verification and a
   dual-signing path in `./release`; `infra/ci-source/scripts/pq-guardrails.sh`
   currently rejects both on purpose.
2. **Without the old secret**, point each old box at a custom update source
   signed with a minisign key we control, listing the current OS image. A 0.0.12
   updater can verify that feed and install the 0.0.18 image; files stay in
   place. Do this from Settings -> About -> Advanced -> Update source. The
   newest image must be the `os` part of that temporary feed.
3. Reflash the box with the current ISO. This erases the disk and is not the
   default recommendation.

Also delete the stale `.minisig` files from the `feeds` branch. A feed that is
not signed with that key must not carry a signature that fails: a future old
receiver should see a clear missing signature, not a false tampered-feed error.
The release tool never removes sidecars it stops writing.

The same migration applies to `luna-desktop` <= 0.0.2 on Windows. Android has no
in-app updater, so it is unaffected.

## Fixed in this commit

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
- `sh luna/os/rootfs_test.sh` and `sh luna/os/ab_update_rehearsal_test.sh`: ok.
- `./ci check -r`: 12 passed, 1 failed. The failure is
  `luna-connect-web-typecheck` in the existing uncommitted working-tree changes
  (`luna/connect/web/src/lib/zip.js`, `backupWorker.js`, `test/setup.js`, and
  `shared/ui/lib/cloud/*`), not in the files changed here. Luna web typecheck,
  ESLint, colour scan and motion scan passed.

Not run: the full `./ci run -p luna` gate, the QEMU e2e update/rollback stages,
and a physical update. Those are required before a release that contains these
changes.
