# Luna backups: one shared idea (2026-11-21)

This is the canonical description of what Luna's backup system is, what it does, and what it will never do. It replaces the backup parts of `protect-rebuild/plan.md`, `recovery-phrase/plan.md` and `states-feedback/recovery-phrase.md` wherever they disagree with it (section 12 lists each conflict and how it was settled). It describes the system as multi-Luna Phase 0 lands (`multi-luna/plan.md`). Behaviour the code has today but this document removes is marked **legacy**. Behaviour this document requires but the code does not yet have is marked **gap**, and `REVIEW-flows.md` has the details. Crypto internals live in the crypto review and the protect plan §5; this document only says how keys and phrases behave.

## 1. What a backup is

- A backup is a standing copy of one **folder or whole drive** (the source) to one **destination**: another Luna drive, or Luna Connect (offsite). Single files cannot be backed up.
- A backup belongs to **one object and one destination**, from the day it is made until someone deletes the backup itself. A source that moves or is renamed is followed. A source that disappears leaves the backup in place (section 6, "Source gone"). Nothing ever deletes backup data except an explicit delete, the retention rules in section 5, and, offsite, an explicit "Back up anyway" on a source that looks gone.
- A backup is **not sharing, not sync and not an archive**. It follows the source: what changes or disappears there is reflected in the backup on the next run, with a short history kept (section 5).
- The shield on any folder or drive is the only way to start, inspect or delete a backup. Each object has at most one drive backup per backup drive and at most one offsite backup. If a bigger folder's backup of the same kind and destination already holds the object and its saved access list includes everyone on the object's list, the object shows "Paused" with "Included in the backup of X" and its own backup does not run; it starts again by itself if the bigger one stops or is deleted. If the bigger backup's list leaves someone out, the smaller backup keeps running for them. A **private** item is never covered by a bigger backup.
- Each backup has a **saved access list**: the people who may see it and take files out of it. It is saved with the backup (drive: in `manifest.json`; offsite: in the sealed key copies) and is refreshed only from a healthy source (section 3).

## 2. Destinations

| | Drive backup | Offsite backup |
|---|---|---|
| Where | `.luna-<uuid>-backups/<backup id>/` on the backup drive: `current/` mirrors the source as plain files readable on any computer, `versions/<time>/` holds earlier copies (whole files for small ones, small patches for big ones), `manifest.json` describes the backup | Encrypted packs and signed snapshot records on Luna Connect, under this Luna's offsite identity |
| Runs | Every 30 minutes, and on "Back up now" | Every 6 hours, and on "Back up now". A scheduled run with no content changes makes no snapshot (ARCHIVE_MODEL.md) |
| Needs | Read on the source, Write on the backup drive, a different drive from the source. An encrypted source may only go to an encrypted drive. Both drives connected and unlocked | Read on the source, the starter's own recovery phrase, Luna linked to Luna Connect, a payment card on file. A **shared** backup also needs an Admin with a phrase on its list (section 3) |
| Checked | A run compares size and modification time. Copies are not read back (**gap** against "Luna proves copies are readable"; see REVIEW F-20) | A random sample of packs is downloaded and verified every day, and on request. The Backups card shows "Offsite backups last checked" |
| Restored from | The Backups folder on the backup drive, inside Luna | The Luna Connect website only |

Offsite storage is billed by use ($8 per terabyte per month). Luna Connect also keeps a per-Luna safety cap (2 TB by default). When Connect stops accepting uploads because that Luna's payment is off or overdue, or the cap is reached, backups wait and **nothing old is deleted to make room**. Connect shows each Luna's stored total; Luna shows only per-backup status.

A drive backup lives entirely on the backup drive: if the drive moves to another Luna, the backup travels with it (section 9).

## 3. Who can do what

| Action | Who |
|---|---|
| See a backup, and download from it | People on its saved access list. For a shared backup: users whose Read covers the **source root** (a member grant on the root or an ancestor), plus the standing **Admins** entry. Never: grants only on a sub-path, upload-only (drop-box) grants, form respond links, guest links. For a **private** item's drive backup: its owner plus people the item is shared with (a member grant on the item itself); no Admins entry. For a private item's **offsite** backup: the owner alone |
| Start a backup | Anyone with Read on the folder, for a drive that also has Write on the backup drive. A whole drive: Admin. A private item, or a folder inside one: its owner only, from their own shield ("Only Sam can back up this item") |
| Run now | Anyone who can see it |
| Run anyway / Back up anyway (see section 6) | Whoever may delete it |
| Resume a backup that was rebuilt from a drive | Whoever may delete it. Resuming a shared backup makes the resuming person its keeper; a private one resumes only for its owner |
| Delete | An Admin, or the person who started it while the saved list still gives them Read. A private backup: its owner; an Admin only after the owner's account is gone |
| Restore into the original folder | Write on the original folder. A private item's backup: its owner only, into the private item |
| Download from the Luna Connect site | The household's Connect account only (the Admin's sign-in). Members never sign in. Opening anything also needs a recovery phrase that has sealed copies for it |
| Get files back as a Member | The Admin makes a **share link** for the Luna on Connect and sends it to the person who holds the phrase. They type their own phrase on that page, in their browser. The link lasts 7 days, can be turned off, and is replaced when a new one is made. The link alone opens nothing |
| Change a person's recovery phrase | That person, proving the old phrase or their Luna password |

**Saved list behaviour.** A shared backup's list is saved on each good run, and re-saved when a grant changes while the source is healthy, so removed access never waits for a run that may be failing. A missing or failed source never changes it. Once the source is gone the list is frozen. The Admins entry is a role: whoever is Admin now is on every shared backup, including ones whose source is gone. A grant change re-saves the list and starts the backup's next run.

**Private items.** A private item is never inside a parent's backup and never inherits a parent's backup status. Its owner backs it up from its own shield, to a drive or offsite. A folder inside a private item is a private backup of its own. Admins never open a private offsite backup, and a private drive backup restores only into its own private item.

**Members and the first offsite backup.** The first phrase on a Luna may be anyone's, but a Member's **shared** offsite backup does not upload until an Admin has a phrase, because only an Admin can open key copies in a disaster. The backup shows "Waiting for an Admin to set up the recovery phrase", not a failure. A Member's own private items do not wait for an Admin.

**Deleted user.** Shared backups they started carry on unchanged and show "Started by a deleted user". Their private backups stay listed as "Private items · deleted user"; an Admin can delete them but never open them. Their keys leave every reader list, which removes their future envelopes and turns off the Luna's share link and does not re-encrypt retained snapshots (section 8; ARCHIVE_MODEL.md).

## 4. What is included

- Everything under the source except Luna's own names (`luna_core::marker::extract_prefix` matches the segment, for any drive's UUID: trash, thumbnails, upload parts, other backups, markers, the drive database file) and **private items at any depth**. A user's own `.luna-notes` is included.
- Each form's attachments folder and SQLite answers sidecar travel with the form. A live answers database is copied through a SQLite snapshot, never as a raw open file; its `-journal`/`-wal`/`-shm` files are skipped. Albums are exported as data. Favorites are not backed up.
- Files only. Empty folders are not kept. Symlinks and names that are not valid text are not followed (**gap**: they are skipped without a word; REVIEW F-21).
- Adopted from the code, not from the plans: only folders and whole drives can be backed up, and an encrypted drive's files only go to an encrypted backup drive, checked at creation and on every run.
- A file moved **into** a private item stays in the shared backup's earlier versions until normal retention removes them; from the move on only the private item's own backup covers it. A file moved **out** joins the shared backup on the next run.
- Names a backup drive's filesystem cannot hold (case clashes on exFAT or FAT, characters FAT refuses, files over 4 GiB) are stored under a safe name or kept at their old copy, and the backup lists a note for each. The shield, the Backups folder and the all-backups dialog show those notes.

## 5. Versions

- The **latest** version of every file is always kept, and is never thinned.
- Earlier versions: at most three, the oldest copy that is at most 1 day old, the oldest at most 7 days old, and the oldest at most 31 days old ("about 1 day, 1 week and 1 month"). Only files that changed have any. Age is measured from the moment the older copy was replaced.
- **Drive: deleted files** stay restorable for 30 days after the run that noticed the deletion, then are gone. The 30 days are counted on the backup's own clock, which **stops while the source is missing, unreachable or gone**, so an unplugged drive never ages deleted files out. Offsite does not use this clock. Its history is the staggered snapshots in ARCHIVE_MODEL.md.
- **Drive:** an updated file's old copy is moved (not copied) into `versions/`, except a file of 1 MiB or more: it is updated in place, only the 4 KiB blocks that differ are written, and the old bytes of those blocks are saved as a small reverse patch named like the file plus `.lunapatch`, so a version of a big file costs only what changed. A file that changed in more than half its blocks, or that someone is downloading at that moment, is copied whole instead. A file whose contents did not change, only its date, makes no version. Retention folds patches together so dropping a middle version never breaks an older one. If Luna stops partway through an in-place update, the next run puts the file back from the patch and updates it again. When the backup drive fills up, the oldest versions go first and the run says so in a note; nothing in `current/` is touched. If nothing is left to remove, the backup fails with "<drive> is full".
- **Offsite:** a scheduled run commits a whole-folder snapshot when content changed, and "Back up now" always makes one. Luna keeps staggered versions: the newest of each of the last 7 days, the newest of each of the last 4 ISO weeks, and the newest of each of the last 3 calendar months, plus the newest overall. Manual ones count like any other and take their day's slot. Every run hashes file contents; the size and modification-time shortcut is removed. Chunks are shared between snapshots, so only changed data costs storage. Unused packs wait in Connect's seven-day safety queue before they are deleted (ARCHIVE_MODEL.md).
- When offsite storage is full, uploads pause and no old data is removed.

## 6. Status

A backup's status has two independent parts: its **lifecycle** and, while it is running, its **health**.

**Lifecycle**

| State | Meaning | How it ends |
|---|---|---|
| Active | Runs on schedule | n/a |
| Paused (rebuilt from a drive) | Luna found this backup's `manifest.json` on a drive but has no record of it (database loss, a drive from another Luna, or a drive added later). It does not run until resumed once | Whoever may delete it presses Resume |
| Paused (covered) | A bigger folder's backup of the same kind and destination holds this object and its saved access list includes everyone on this backup's list. Shows "Included in the backup of X" and why it is paused | Starts again by itself if that backup is stopped or deleted |
| Stopped | The source moved somewhere a backup must not follow. Reasons: "now a private item" or "now inside a private item" (shared backup); "now belongs to someone else", "no longer a private item" (private backup); "now in the trash"; "now on the backup drive itself". The backup and its copies stay | Final. Delete it and start a new one |
| Source gone | The folder was deleted, or its drive left Luna for good. The backup and its copies stay, listed as "Original is gone", and it does not run. If the same path becomes a folder again, it starts again by itself (a restore from trash). The deleted-files clock is frozen. Both destinations reach this state, including when the source drive is removed from Luna | Delete it, or it revives |

**Health (active backups)**

| State | Meaning |
|---|---|
| OK | The last run finished, or the backup is new and under a day old |
| No copy yet / first backup in progress | Nothing has finished yet. Shows how much is done (**gap**: REVIEW F-07). A first upload that takes days is expected, not a fault |
| Waiting | A prerequisite is missing and a person has to supply it: the source or backup drive is unplugged or locked, Luna is not linked to Luna Connect, there is no payment card, offsite storage is full, or no Admin has a phrase yet. Shown as "Waiting: <what>", never as "failed". A recorded wait counts as "needs attention" once it has lasted a day |
| Out of date (stale) | No run has finished in over a day |
| Failing | A run failed for another reason, or the same problem lasted past the grace period (an hour for soft problems; at once for problems a person must fix). The message says what to do |
| Held: most of the source is gone | A run would remove or mark as deleted most of the source, so Luna applies nothing and asks. Both destinations use one rule: at least 20 files and more than half. "Run anyway" / "Back up anyway" applies it. The copies of deleted files then follow section 5 |
| Check failed (offsite) | The last sample check found a missing or damaged pack |
| Moving to a new phrase (offsite) | Older packs are being re-sealed after a phrase replacement. Not a problem state |
| Covered | A bigger backup of the same kind and destination holds this one. Shown as Paused with "Included in the backup of X" |

The Backups card, "See all backups" and Needs you read these same records. Problems show as a status, not as toasts. Toasts only announce actions the person just took.

## 7. Restore paths

1. **Drive backup, inside Luna.** Open the Backups folder at the root of the backup drive. It lists each backup on that drive that the person may see: name, where it came from, status, last good copy, size. Inside, browse `current` or pick an earlier version, then:
   - **Download** a file, or a folder as a zip.
   - **Restore to original folder.** Never overwrites. If a name is taken, the copy is named `<name> (restored 16 Oct)`, then `… 2`. Names are also checked against hidden private items. Restore needs Write on the original folder, or on the nearest parent that still exists when the original folder was deleted; missing folders are recreated as plain folders. A private item's backup restores into that private item only, by its owner; if the item itself is gone, the owner makes it again first. A restore is disabled, with the reason, when the original drive is not connected.
   - **Gap:** restoring a deleted folder is refused today (REVIEW F-06).
2. **Offsite backup, Luna Connect only.** An Admin signs in to the household account, types a recovery phrase, and downloads files or folders (a zip for folders) from any version. The phrase opens exactly what it has sealed copies for: the shared backups on that user's saved lists plus that user's private items. A Member gets files through a share backup link (section 3). **There is no restore from offsite inside Luna, with no exceptions** (decided 2026-11-21).
3. **Same name, same place.** Nothing a restore does ever overwrites a file.
4. **From another computer.** A drive backup's `current/` is plain files: plug the backup drive into another computer and copy them. `versions/` is plain files for small and deleted files, but an earlier version of a big file is a small `.lunapatch` file that only Luna can turn back into the file, so restore those from Luna. Offsite copies cannot be read without a phrase.

## 8. Phrase and key lifecycle (behaviour)

- A recovery phrase opens a person's **offsite** backups. Drive backups never need one.
- **Setup.** There is no setup step and nothing asks at sign-up. The phrase is asked for the first time a person turns on an offsite backup or opens Settings -> Offsite backup (shown to everyone; with Connect off it shows the card and a note). It is made in the browser, shown with Print and Download, and confirmed by typing three random positions while still on screen. Luna never sees the phrase or any word of it. An offsite backup cannot be created without one (a 409 `needs_phrase`; the shield opens the phrase dialog first).
- **Check.** Every 90 days Luna asks the person to type the phrase; the browser proves it by signing a challenge. Nothing secret leaves the browser. A check never changes keys.
- **Replace.** Two independent questions: do you still have it (decides the proof: old phrase, or your Luna password), and could someone else have it. Every shared key version the person is on is re-sealed to the new phrase. If nobody else could have it, nothing uploads again. If someone might, fresh envelopes are issued for future access and the Luna's share link is turned off; retained snapshots are not re-encrypted, and background re-encryption is removed (ARCHIVE_MODEL.md). How private history follows a replacement is not settled there. A lost phrase makes archives wrapped only to it inaccessible, and an admin cannot reset it. Replacing the last Admin's phrase is allowed; demoting or removing the last Admin who has a phrase is refused while offsite backups exist.
- **Readers.** A shared backup is sealed to every person on its saved list who has a phrase, Admins included. Removing a person from that group, by removal or deletion, deletes their future envelopes and turns off the Luna's share link. It does not re-encrypt retained snapshots, and a removed reader keeps anything already extracted (ARCHIVE_MODEL.md). Adding a reader, and which history they may open, is not settled by ARCHIVE_MODEL.md and is an open question in the [handoff](HANDOFF.md).- **Private items** are sealed to the owner alone. Not Luna, not an Admin, not us.
- **Identity.** Each Luna has one offsite identity (id plus signing key) minted by Luna at first offsite setup. The id is a row in Luna's system database; the signing seed is a `0600` file named `offsite-signing-seed` in the secrets store beside the database (`secrets.rs`, `3f8b41b5`). It never moves between Lunas or devices and is never copied to a drive. Legacy copies left on old drives are ignored and no longer written (`d4f33955`).
- Retained snapshots stay readable by the readers whose envelopes already exist (ARCHIVE_MODEL.md).

## 9. What happens when…

- **A drive is missing.** A backup whose backup drive is unplugged or locked waits (section 6); nothing is deleted. A missing drive is never read as an empty folder: a run first needs the drive's marker present. If the **source** drive is missing, the deleted-files clock freezes. A run that would delete most of the source is held (section 6).
- **The source is gone.** The backup stays as "Original is gone" and stops running. Only Delete removes data. To get files back from a gone source, restore (section 7) recreates the folder.
- **The source moves.** The backup follows moves and renames, including to another drive. If it lands inside a private item, or on the backup drive itself, the backup stops and says why (section 6).
- **Luna's database is lost.** Accounts are gone, so Luna is set up again with a new Admin. The current daemon mints a new offsite identity. Earlier offsite backups are downloadable only on the Connect website with the phrase. How Connect groups those backups, and whether the original Luna should rediscover drive backups after database loss, are open decisions in the [handoff](HANDOFF.md).
- **Factory reset.** Everything in Luna's database goes, including accounts, user keys and offsite identity; offsite signing seed and backup-key files in the secrets store are removed with it. Files on drives stay. Drive backup copies stay on the backup drive and come back paused when that drive is added again, with the source-id caveat under "A drive moves to another Luna". Offsite copies stay on Connect while payment is on. Resetting does not unlink this Luna from Luna Connect; unlinking happens only on the Luna Connect website, where you can download offsite backups with your recovery phrase.
- **Unbind from Luna Connect.** Offsite backups stop running and say why. Luna keeps its rows and identity; linking the same device again continues them. Linking a different device (a different Connect Luna entry) starts a new identity and leaves the old copies under their entry. Paid copies stay while payment is on.
- **A drive moves to another Luna.** The drive carries its backups' manifests. User ids in them match nobody on the new Luna, so shared backups are Admin-only (the Admins entry) and private ones are ownerless until an Admin gives the private item to a person. They come back paused. Resuming a shared one makes the resumer its keeper; a private one resumes only for its owner. **Gap:** a drive adopted by another Luna (or added again after a reset) gets a new id, so a rebuilt backup still points at its old source id and waits for a drive that never returns.
- **Luna replacement or migration: out of scope for now** (decided 2026-11-21). The old Luna's offsite backups stay downloadable on Connect; a new Luna starts empty. The multi-Luna plan's replacement flow and Bring back files are deferred, not built. Removing drive identity rebuild (multi-Luna Phase 0) still stands.
- **A target drive is full.** Drive: oldest versions go first, with a note. Offsite: uploads pause.
- **Delete a backup.** Drive: the row goes at once; the copies are removed now or the next time the drive is connected (a leftover store is never mistaken for a live backup). Offsite: the copies and key records are removed from Connect first; if Connect cannot be reached, nothing is removed and the person retries. Packs follow Connect's seven-day safety queue (ARCHIVE_MODEL.md). "Delete" says what goes: every saved copy and every earlier version; the original files stay.

## 10. Schedules and limits

Drive backups run every 30 minutes; offsite backups every 6 hours; offsite checks daily on a small random sample; the phrase check is due every 90 days. Runs of one backup never overlap, and a run, restore, delete or key move holds the backup while it works. A first copy that takes hours or days must not stop other backups (**gap**: REVIEW F-07).

## 11. Not supported, by design

- Restoring an offsite backup **inside Luna**, in any form. Offsite copies come back only on the Luna Connect website.
- Moving or replacing a Luna, including carrying offsite backups or their history to another Luna (deferred, section 9).
- **Members signing in to Connect.** They get files from an Admin's share backup link.
- **History beyond** the latest plus about one day, one week and one month of earlier versions, and deleted files beyond 30 days on drives. Offsite keeps the staggered set of snapshots (ARCHIVE_MODEL.md).
- A private item **inheriting** a parent's backup, being inside a parent's backup, or showing a parent's backup status.
- **Admins opening** a private offsite backup, or restoring a private drive backup.
- **Moving an offsite identity between Lunas or devices.** Data is copied, never the identity.
- **Overwriting** an existing file on restore.
- Backing up **single files**.
- **Deleting old offsite data to make room** when storage is full.
- **Nudges** to back up an item that has no backup. The shield and the Backups card only talk about backups that exist.
- Backing up **favorites**.
- Backing up an encrypted drive to a plain one.
- A backup on the **same drive** as its source.
- Per-person offsite usage, or showing an Admin anything about a private backup beyond one combined status.
- Verifying a drive backup beyond size and time (not a promise).

## 12. Conflicts between documents, and how they were settled

The user's fixed decisions are: private items never inherit and are never inside a parent's backup; offsite restore only on Connect; Members never sign in to Connect; the version rule; and offsite backups belonging to one Luna with identity never moving.

1. **Database-loss recovery.** Protect plan §5 ("Luna loses its database", signing key copies on drives, "binding again … reattaches the backups") against multi-Luna §3.3. **Multi-Luna wins.** Database loss gives a new identity; the restore cards are legacy.
2. **Luna restore card** (Protect plan §6, STATUS phase 3) against "restore only on Connect". **The fixed decision wins**; the restore cards and APIs are legacy.
3. **Bring back files** (multi-Luna §7) against "no restore from offsite inside Luna". **Settled by the owner 2026-11-21: website only; replacement and migration are out of scope for now.**
4. **Private restore when the item is gone.** Protect plan §4 recreates it with `private::create`; the code makes the owner recreate the item. **The code's stricter rule is adopted**: no private item is made up on a restore.
5. **Admin deleting a private backup.** Protect plan §2 says an Admin can delete one; §7 and the code allow it only once the owner is gone. **The code is adopted.**
6. **Source gone.** Protect plan says it stops running; the code retries each run and revives if the path comes back. **The code is adopted.**
7. **Dedup key on a reader change.** Protect §5 says re-wrap; the 2026-10-17 decision says a fresh key; recovery-phrase §4 keeps it for an exposed phrase replacement. Superseded for reader removal and phrase replacement by ARCHIVE_MODEL.md: both issue fresh envelopes without re-encrypting retained snapshots, and background re-encryption is removed. Adding a reader is not settled there.
8. **Removed person's copies.** Protect §5 deletes their sealed copies and turns off the Luna's share link; the later recovery-phrase decision and the code keep copies of the versions they were on. **Later decision adopted.**
9. **Last Admin and phrase replacement.** Protect §5 step 7 blocks it; recovery-phrase decision 1 allows it. **Allowed**, demote and remove stay guarded.
10. **Phrase timing.** Protect §5 and the first recovery-phrase doc make it a setup step; 2 Nov 2026 removed it. **Asked at the first offsite backup.**
11. **Where the phrase card lives.** `luna/AGENTS.md` (External services), the recovery-phrase plan §2, and states-feedback differ. **The code is adopted:** Settings -> Offsite backup for everyone, Luna Connect separately.
12. **Offsite checks.** Protect plan says weekly; the code checks daily. **Daily is adopted.**
13. **Backup problems on Home.** Protect plan §8 keeps them out of Needs you; the code lists them there too. **The code is adopted**; the UX is settled.
14. **Factory reset and drive key copies.** Protect plan says the copies go with the marker; multi-Luna §1 says they stay. Moot after Phase 0, which removes the copies.
15. **Offsite deleted files.** Protect plan §3 promises 30 days for both destinations; the code now keeps them for 30 days on both (section 5). **Superseded by ARCHIVE_MODEL.md:** offsite keeps the staggered snapshots and has no 30-day deleted-file clock.
16. **Offsite usage.** Protect plan §5 says Admins see total usage in Luna. **Connect shows it; Luna does not** (section 2).
17. **Quota wording.** Protect plan says "free space or a bigger plan". There are no plans (metered), so the copy never offers one.
18. **Offsite lifecycle.** ARCHIVE_MODEL.md supersedes offsite schedule, retention, reader-change, and deletion rules where they differ. Items 7 and 15 and section 13 are updated to say so.

## 13. Decisions recorded 2026-11-21 (owner)
- Offsite restore: website only, no exceptions. Luna replacement and migration are out of scope for now.
- **A folder that contains private items cannot be deleted** while they are inside. For anyone but an Admin, the refusal names nothing: "This folder can't be deleted because it holds items you can't see. An Admin can help." An Admin is told whose private items are inside, each owner in an `InlinePill`, and is still refused. This removes the "restore a private item whose parent folder was deleted" case.
- **Offsite deletions:** superseded by ARCHIVE_MODEL.md. Offsite keeps the staggered set (newest per day for 7 days, per ISO week for 4 weeks, per month for 3 months, plus the newest overall) and has no 30-day deleted-file clock. A vanished source becomes "Original is gone" for both destinations, with one name and one mechanism. "Back up anyway" never commits a near-empty snapshot over a vanished source.
- Short version history stays. A per-backup setting is welcome only if it is done well; it is not required.
- Share links survive the deletion of the account that made them.
