# Deleting one backup from Luna Connect

Investigation for issue 1 of the Luna Connect simplification review: can the web UI delete a
single backup, and what would that take?

Decision (owner, 2026-11-28): not building per-backup delete for now. Whole-identity delete stays, and
the Backups page tells people to download what they need before ending payment. This document is the
reference if that changes.

Status: phase 1 only. Nothing was built and no tests were run. This document records what the
code actually does today, answers the four questions, proposes a design, and recommends stopping
before any delete code is written. Section 5 lists every file read.

The owner's decision that started this (issue 1, plan step 3b): the web UI is a management UI, and
an individual backup must be deletable there, not only a whole Luna identity. Only
`POST /api/v1/cloud/lunas/{lunaID}/delete` exists today (`connect/internal/api/handlers/cloud_delete.go:33`
`DeleteLuna`), and it deletes every object of one identity. The plan said to investigate first and
stop for the owner's call if a protocol change is needed. It is needed.

Terminology used below:

- **Identity**: one `luna_ids` row, one cloud signing key, one Connect storage slot. The UI calls
  this group `Current`, `Earlier setup` or `Unlinked`.
- **Backup**: one protection inside an identity (a folder or drive the person chose to back up).
  The UI shows it as a `BackupRow` with a version picker.
- **Snapshot (version)**: one finished run of a backup: one signed snapshot record, one tree pack,
  and the data packs it references.
- **Pack**: an encrypted, content-addressed blob, at most 64 MB
  (`connect/internal/api/handlers/storage.go:29`).
- **Record**: a small named blob, at most 1 MB (`storage.go:30`), at `records/<kind>/<name>`.

## 1. The storage model on both sides

### 1.1 Connect stores objects, not backups

Connect has no domain concept of a backup. It holds two flat object tables plus bookkeeping
(`connect/internal/database/schema.go`, SQLite at 151-213 and the Postgres copy at 377-439):

| Table | Columns | Meaning |
|---|---|---|
| `storage_packs` | `account_id, luna_id, id, scope, size, created_at, storage_backend` | One uploaded pack. `id` is the SHA-256 of the sealed bytes, checked before the store is touched (`storage.go:393-411`). `scope` is the opaque tag Luna sent in `X-Luna-Scope` (`storage.go:357-360`, `506-512`). |
| `storage_records` | `account_id, luna_id, kind, name, bytes, updated_at, storage_backend` | One named record. Nothing here links a record to a pack. |
| `storage_pending_deletes` | `account_id, luna_id, path, storage_backend, size, delete_after` | The 7-day byte-removal queue (`storage.go:285-297`). The hourly worker rechecks liveness, then deletes (`accounts/storage_purge.go:532-621`, loop at `653-664`). |
| `storage_record_versions` | `account_id, luna_id, version` | One generation counter per identity, bumped on every record write and delete so a paged listing cannot straddle a change (`storage.go:649-651`, `798-801`, `1030-1037`). |
| `luna_ids` | `account_id, luna_id, device_id, signing_public, name, purge_after, created_at, unlinked_at` | One row per identity: the backup group, the pinned signing key, the name kept after unlinking. |
| `share_links` | `id, account_id, luna_id, token_hash, scope_kind, scope_value, ...` | Share links per identity, scoped to one backup (`backup`/protection id) or one person (`user`/record part). |

Sizes are computed, not stored per backup: `ListLunas` sums `storage_packs.size`,
`storage_records.bytes` and `storage_pending_deletes.size` per identity
(`connect/internal/api/handlers/cloud_read.go:87-95`), and billing counts stored rows plus queued
bytes (`api/handlers/account.go:318`). The account total is a month-to-date average of hourly
samples, so deleting rows does not lower the current month's bill
(`cloud_delete.go:30-32`).

The account-owner read path (`cloud_read.go:174-199`, `423-587`) can list one record kind and
stream one pack. `browserKinds` (`cloud_read.go:35`) is exactly
`snapshots, keys, recipients, self, pscopes, psnapshots`.

### 1.2 What is opaque and what Connect can parse

**Packs are opaque.** A pack is a version byte, the wrapped pack key, a sealed index and a sealed
body (`crates/lunad/src/backup/cloud/format.rs:88-113`). The pack key is generated fresh for every
pack (`format.rs:90-92`) and wrapped under the backup key or the private scope key, so Connect can
neither open one nor recognise two packs with the same plain content. Its only check is
`sha256(body) == id` on upload.

**Records are small and partly readable.** A snapshot record is a JSON envelope
`{record: {...}, signature}` whose fields are `luna_id, protection_id, snapshot_id, created_at,
key_version, tree_pack_id, tree_hash, meta`; only `meta` (the backup name, source and starter) is
encrypted (`format.rs:350-364`). Everything else is clear text under a hybrid Ed25519 + ML-DSA
signature (`format.rs:366-395`).

**Connect parses exactly two fields, and stores neither**: `protection_id` and `tree_pack_id`
(`cloud_read.go:42-48`). It uses them only at read time, to filter share scopes
(`cloud_read.go:279-293`) and to translate a snapshot's tree pack into a pack scope so a share
link can be served the right packs (`cloud_read.go:382-412`). It never persists a
snapshot-to-protection or snapshot-to-pack relation, and it cannot read the tree, which is sealed
under the backup key (`run.rs:218-220`, `825-850`).

Connect can verify a Luna signature: `lunaVerify` checks both halves over
`luna-sig-v2\0 + domain + \0 + message` (`api/handlers/private_open.go:58-81`), and it is used
today only on `pscopes` records (`private_open.go:122-155`). The signing key is pinned on the
identity (`storage.go:244-280`, `641-646`, registered at `POST /storage/luna-ids/{id}/signing-public`
in `api/server.go:164`).

Record names are trusted for shape only: `snapshots/<snapshot id>`, or
`psnapshots/<scope>.<snapshot id>`. Luna writes those names (`run.rs:222-229`,
`backup/cloud/private.rs:164-176`); Connect checks the alphabet and rejects dot segments
(`storage.go:145-149`).

### 1.3 Luna's index

Luna is the only side with a backup index (`crates/lunad/src/db.rs:188-262`):

| Table | Meaning |
|---|---|
| `cloud_packs(id, scope, state, run_id, size, marked_at, created_at)` | Every uploaded pack. `state` is `pending`, `live`, `marked` or `deleting`. |
| `cloud_chunks(scope, chunk_id, pack_id, offset, len)`, PK `(scope, chunk_id)` | The dedup map: within one scope a chunk lives in exactly one pack. |
| `cloud_snapshots(id, protection_id, created_at, key_version, tree_pack_id, record)` | One row per committed version, with the signed record bytes. |
| `cloud_snapshot_packs(snapshot_id, pack_id)` | **The reference map Connect does not have.** |
| `cloud_publish_outbox(snapshot_id, protection_id, scope, kind, name, bytes, created_at)` | A record committed locally but not yet acknowledged by Connect. |
| `cloud_runs(id, protection_id, scope, started_at, ended_at)` | One run, and the scope it used; `scopes_of` reads this to find every scope a backup has touched (`backup/cloud/ops.rs:839-848`). |
| `cloud_private_scopes(...)`, `cloud_private_kept(...)`, `cloud_private_trees(snapshot_id, scope, tree)` | Private scopes, kept old-phrase secrets, and the plain private trees cached locally. |

One run (`backup/cloud/run.rs:85-148`, `555-743`):

1. Publish any earlier queued record, then repair key copies (`run.rs:97-117`).
2. Walk the source, dedup each chunk against `cloud_chunks` for this scope, flush packs at 8 MiB
   (`run.rs:32`, `467-527`).
3. Build the tree, seal it, upload it as its own pack (`run.rs:651-680`).
4. In one transaction, insert the snapshot row, link every pack in `cloud_snapshot_packs`, mark
   those packs `live`, and queue the signed record in the outbox (`run.rs:698-728`,
   `db.rs:2022-2055`, `2100-2116`).
5. `PUT` the record, then clear the outbox row (`run.rs:730-733`). A crash between 4 and 5 is
   repaired by the next run (`run.rs:763-785`).

Record kinds and names:

| Kind | Name | Scope of the object |
|---|---|---|
| `snapshots` | `<snapshot id>` (32 hex) | One snapshot |
| `psnapshots` | `<scope>.<snapshot id>` | One private snapshot |
| `keys` | `<protection>.<version>.<user part>` | One key version for one reader (`keys.rs:70-73`) |
| `recipients` | `<protection>.<version>` | One key version's reader list (`keys.rs:75-78`) |
| `self` | `<user part>` | One person on one identity (`ops.rs:434-446`) |
| `pscopes` | `<scope>` | One private scope (`private.rs:18`, `258-290`) |

Scope tags matter for deletion. A scope is the first 16 bytes of
`chunk_id(dedup_key, "luna-scope-v1")` (`run.rs:330-332`, `private.rs:54-59`). For a shared backup
the dedup key belongs to the backup (a random 32 bytes per protection, `keys.rs:331-338`), so one
protection owns its scopes, and it gets a **new** scope whenever the reader set changes in a way
that starts a fresh dedup epoch (`keys.rs:335-338`). For a private backup the scope belongs to
`(Luna, owner)` (`private.rs:258-267` finds the owner's one active scope), so **one private scope
can hold several backups**.

Finally, pack ids are effectively unique per upload: every pack carries a fresh random key, so the
sealed bytes, and therefore the id, differ even for identical plain content (`format.rs:88-113`).
Tree packs are consequently one per snapshot in practice, while data packs are shared through the
chunk dedup map.

## 2. Answers

### 2.1 (a) Can the account delete one snapshot without a live Luna?

**A record-only hide: yes, buildable with today's primitives. A real deletion: no.**

A hide would mean: after a password step-up like `DeleteLuna` (`cloud_delete.go:40-56`), remove the
snapshot's `storage_records` row and enqueue its bytes, exactly as `StorageHandler.DeleteRecord`
does (`storage.go:766-812`), under the account storage lock. Connect can name the record because
the name is the snapshot id for `snapshots` and `<scope>.<id>` for `psnapshots`, and the id is also
inside the clear part of the envelope. That is all it needs. The browser then stops listing the
version.

It is not a deletion, and the UI could not honestly call it one:

- **No bytes are freed.** Only the record's own bytes leave the size sum (`cloud_read.go:87-95`).
  Every pack the snapshot used stays, and Connect cannot tell which packs those are.
- **The tree pack leaks forever.** It is exclusive to that snapshot, but Connect cannot prove that
  and has no record of the relation once the record row is gone.
- **A live Luna reports a problem it cannot fix.** `check` fetches every snapshot record its index
  names and marks a missing one as a bad record (`backup/cloud/check.rs:83-88`), which the person
  sees as "A record of this cloud backup is missing or damaged" (`check.rs:362-367`); private
  backups have their own message (`private_check.rs:53-72`).
- **The outbox resurrects it.** A record committed locally but not acknowledged is republished by
  `publish_outbox` at the start of the next run and every sweep (`run.rs:97-101`, `763-785`;
  `ops.rs:529-534`).

A real deletion needs three things Connect does not have: which packs belong to the snapshot (the
tree is sealed), which of those packs other snapshots still use (no reference counts), and a way to
tell Luna to drop its local rows (no tombstone channel). Without the third, a live or later
re-linked Luna keeps `cloud_chunks` rows for packs that no longer exist, and its next run can
reuse a chunk whose pack is gone, producing a snapshot that cannot be restored.

### 2.2 (b) Which objects belong to one backup, and which are shared?

| Object | Owner | Shared with |
|---|---|---|
| Snapshot record (`snapshots/<id>`, `psnapshots/<scope>.<id>`) | One snapshot | Nothing |
| Tree pack | One snapshot (fresh random pack key each time) | Nothing in practice |
| Data pack | A set of chunks in one scope | Every snapshot in the same scope that references those chunks |
| Chunk index | Luna only (`cloud_chunks`, keyed `(scope, chunk_id)`) | Within the scope |
| `keys` record | One backup, one key version, one reader | Every snapshot whose `key_version` matches |
| `recipients` record | One backup, one key version | Same |
| `self` record | One person on one identity | Every backup on that identity that person can read |
| `pscopes` record | One private scope | Every private backup of that owner on that Luna |
| Share link | One identity, scoped to one backup or one person | The snapshot set that exists at read time |

Consequences:

- **Data packs are shared through dedup.** Within a scope a chunk lives in exactly one pack
  (`db.rs:198-205`), and a later snapshot reuses the chunk wherever it appears (`run.rs:467-493`).
  Deleting a data pack because one snapshot named it would corrupt every other snapshot in that
  scope that still needs those chunks.
- **A shared backup's scope belongs to that backup alone**, so in principle a whole-backup delete
  could target packs by scope. But Connect cannot verify that rule, because the scope id is derived
  from a secret dedup key; it can only observe that the tree packs of all currently listed
  snapshots with that protection carry that scope. A scope left behind after its snapshots were
  thinned has no record pointing at it at all.
- **A private scope is not one backup.** The owner's private backups share one scope, one dedup
  key and one pscope record (`private.rs:258-290`), so a scope-level deletion would destroy several
  backups at once.
- **Key and recipient records are not per snapshot.** They are per backup and key version, and
  Connect can recognise them by the `<protection>.` name prefix (`ops.rs:919-927` uses exactly
  that).

So the mapping Connect would need for a safe single-version delete is: snapshot -> pack set ->
reference count per pack within the identity (or better, within the scope). It has none of it.

### 2.3 (c) What must change in the protocol

**1. A Luna-published per-snapshot pack manifest, at record publication time (required).**

Luna already knows the pack set at commit: the `copy.pack_ids` list (which already includes the
tree pack, pushed at `run.rs:680`) is passed to `commit_snapshot_in` (`run.rs:701-728`), and it is
the same list that lands in `cloud_snapshot_packs`. Publishing it alongside the record is a small
change:

```
{ "record": { "luna_id": "...", "protection_id": "...", "snapshot_id": "...",
              "created_at": 0, "key_version": 1, "scope": "...",
              "packs": ["<64 hex>", ...] },
  "signature": "<hex>" }
```

Design points:

- Sign it with its own domain (for example `snapshot-manifest`), so a snapshot record's signature
  can never be replayed as a manifest. Connect verifies it with the pinned
  `luna_ids.signing_public` (`private_open.go:69-81`).
- Publish the manifest **before** the record. Then a record visible in the browser always has a
  manifest, and an identity can never look complete when it is not.
- `cloud_publish_outbox` is keyed by `snapshot_id` alone (`db.rs:224-232`), so carrying two records
  per snapshot needs either a `(snapshot_id, kind)` key or a second write that tolerates the
  existing primary key. This is the only schema change on the Luna side.
- The 1 MB record cap (`storage.go:30`) allows roughly 14,000 pack ids. A first backup of 100 GB at
  8 MiB per pack is about 12,800 packs, which fits but has little headroom; a larger first backup
  does not. Either raise the cap for this kind, page the manifest, or store a compact binary. This
  is a decision, not an implementation detail.

A server-side index derived from anything else is not an option: the pack set is inside the sealed
tree, so the only source of truth is Luna.

**2. A Connect-side index with reference counts (required).**

Store the verified manifest and its pack list:

```
snapshot_manifests(account_id, luna_id, snapshot_id, protection_id, scope,
                   created_at, key_version, published_at)
snapshot_manifest_packs(account_id, luna_id, snapshot_id, pack_id)
```

Then a pack is exclusive to a snapshot when no other manifest in the same identity (or, for private
scopes, in the same scope) names it, and when **every** snapshot whose tree pack carries that scope
has a manifest. That completeness check is the safety rule: counts are only meaningful over a
complete set. The index also lets `ListLunas` report, per identity, whether a single version can be
deleted at all.

Luna publishes pack IDs, not counts. Only Connect sees every snapshot of an identity, so a count
Luna sent would be stale the moment another snapshot was published, and a stale count is exactly
what deletes a shared pack. Computing the count on the Connect side from all manifests is the only
version that can be correct.

**3. A durable deletion tombstone and a Luna sync path (required).**

Connect writes, in the same transaction that removes the record rows:

```
cloud_deletions(id, account_id, luna_id, snapshot_id, protection_id, scope,
                kind, name, packs_deleted, deleted_at, acked_at)
```

Luna needs `GET /storage/deletions` (device-authenticated, `X-Luna-Id`) and
`POST /storage/deletions/{id}/ack`. For each tombstone Luna must:

- delete the `cloud_publish_outbox` row for that snapshot (`db.rs:2138-2145`), so a queued record
  cannot come back;
- delete `cloud_snapshot_packs` rows and the `cloud_snapshots` row, plus any
  `cloud_private_trees` row: `db::delete_cloud_snapshot` already does all three
  (`db.rs:1958-1973`);
- delete the `cloud_packs` row and its `cloud_chunks` rows for every pack Connect removed
  (`db.rs:1862-1863` does both), but only when no remaining `cloud_snapshot_packs` row names that
  pack. This is what prevents a later run from reusing a chunk whose pack is gone;
- leave the protection row, `backup_keys`, `self` and `pscopes` records alone. Deleting one version
  does not end a backup.

Connect must also refuse `PUT /storage/records/snapshots/<id>` (and the private form) for a
tombstoned snapshot with a 409/410, and Luna must treat that answer as "drop the outbox row". This
closes the window where a run committed the record locally just before the account deleted it.

The pack bytes themselves can keep the existing queue: rows disappear immediately (the version is
gone from every read path), bytes follow after `deleteGraceSeconds` (7 days,
`storage.go:285-297`), which is longer than Luna's own 24-hour pack wait (`retention.rs:14`). The
tombstone records which pack rows were removed so Luna can reconcile exactly, rather than guessing.

**4. An authorization model Luna accepts (required, small).**

The account cannot produce a Luna signature without a live Luna, so a "pre-signed by Luna"
tombstone cannot satisfy the requirement. The authority already sits with the account: turning
payment off deletes every backup after 30 days (`api/handlers/retention.go:16`, `142-186`), and
`DeleteLuna` deletes a whole identity after a password step-up (`cloud_delete.go:33-67`). A
per-version delete introduces no new authority, only a narrower scope.

Recommended: Connect writes the tombstone after the same account-password step-up, and Luna accepts
it because it arrives on the device-authenticated channel, names its own `luna_id` and
`snapshot_id`, and is idempotent (an unknown snapshot is a no-op). A separate Connect signing key
would add ceremony without adding a property, unless Luna is going to pin and verify it, which is
optional hardening. What must be explicit in the code and the module guide is the trust boundary:
Connect is authoritative for deletion, and Luna reconciles its index to Connect.

**What Connect can verify today, and what it cannot.**

Can: that a pack's bytes match its id (`storage.go:393-411`); record name shape and size
(`storage.go:145-149`, `596-621`); a Luna hybrid signature over a canonical message, given the
pinned key (`private_open.go:69-81`); that a pack id or record exists for the identity.

Cannot: open a tree or a pack; know which packs a snapshot uses; know that a manifest is complete
or truthful; know whether a pack is shared; know that a record is the newest version; know that a
record's JSON matches anything the person intended. Every safety property in the design above rests
on Luna telling the truth about its own pack set, which is acceptable because the same box can
already destroy its own data, but it must be written down.

### 2.4 (d) Live-Luna retention and the ordering races

Luna's own retention, per scope (`retention.rs:80-155`):

1. Delete the snapshot records the staggered windows drop (7 days, 4 weeks, 3 months,
   `retention.rs:13-21`), through the store first, so a failed remote delete leaves the row and the
   next pass retries (`retention.rs:106-118`). Connect turns that into a row delete plus a 7-day
   pending delete (`storage.go:766-812`).
2. Delete the local snapshot row and its pack links (`db.rs:1958-1973`).
3. Mark every `live` pack in the scope that no snapshot and no outbox-pending snapshot uses
   (`db.rs:2057-2085`), stamped `marked_at`.
4. After 24 hours, and only when no run in the scope started before the mark is still open, claim
   the pack (`deleting`) and delete it through the store (`retention.rs:126-153`,
   `db.rs:2176-2193`), then drop the row and its chunk rows. Connect queues the bytes for 7 days and
   removes them if the path is still dead (`accounts/storage_purge.go:583-619`).

`ops.rs:529-554` fixes the order for a sweep: publish the outbox first, then retire old-phrase
scopes, then thin every scope. That order is deliberate: a record that has not reached Connect must
not have its packs cleaned up.

Now the account-initiated delete, and where it can race:

- **Race 1, a queued record.** A run can commit a snapshot locally (`run.rs:698-728`) and be
  killed before the record reaches Connect. The account deletes the snapshot; the next run's
  `publish_outbox` (`run.rs:97-101`) or the sweep (`ops.rs:529-534`) puts the record back. The
  fix is both-sided: Luna applies tombstones before publishing, and Connect refuses a record for a
  tombstoned snapshot.
- **Race 2, a record in flight.** The window between "packs uploaded, local commit done" and
  "record PUT" is where a delete can land between a live Luna and Connect. Connect's account
  storage lock serialises the delete with uploads (`storage.go:100-121`,
  `storage_purge.go:91-93`), but not with Luna's local timing. The same 409/410 refusal is the only
  reliable answer; Luna must treat it as a completed delete of its own commit.
- **Race 3, a stale pack index.** If Connect deletes pack rows and Luna has not applied the
  tombstone, `cloud_chunks` still points at them. The next run reuses those chunks, records the new
  snapshot, and the snapshot references missing packs, so a restore fails for that version, and
  `check` reports missing packs (`check.rs:112-137`, `368-375`). Deleting the pack and chunk rows
  in the tombstone path, before `prepare` reads keys and before any reuse, is what prevents this.
  Doing it at the top of `run_from_folder` and again at the top of `sweep` covers both entry
  points.
- **Race 4, purge versus a returning Luna.** `PurgeLunaStorageNow` deletes rows, packs, pending
  deletes, share links and finally the `luna_ids` row (`storage_purge.go:297-318`). A later upload
  re-creates the identity row through `bindLuna` (`storage.go:151-172`), but writes are refused
  while payment is off (`storage.go:348-352`, `628-631`), so a purged identity only comes back if
  payment is turned on again and the Luna uploads. A per-version delete does not change this, but
  the UI must not imply that deleted versions survive a payment lapse: after 30 days the account
  purge takes everything left.
- **Race 5, billing and the size figure.** `ListLunas` counts packs, so a hide barely moves the
  group's stored size, while a real delete does not lower the current month's average. Both are
  reasons the UI must not tie a delete to a lower bill.

## 3. Proposed design

Required means "cannot be safe without it"; optional means "useful, can wait".

### 3.1 Luna: publish a manifest per snapshot (required)

Add a `SnapshotManifest` record with the fields in 2.3, signed under
`snapshot-manifest`, written into the outbox in the same transaction as the snapshot, published
before the record, and cleared only when Connect acknowledges it. The pack list is exactly
`cloud_snapshot_packs` for that snapshot, which the run already computes. No new local table is
needed, and the outbox needs the key change described above.

### 3.2 Connect: verify, index, count (required)

On `PUT /storage/records/manifests/<snapshot id>`: check the envelope, verify the signature against
`luna_ids.signing_public`, check that every named pack exists for that identity, then write
`snapshot_manifests` and `snapshot_manifest_packs` in the same transaction as the record row. A
manifest for a snapshot that does not exist yet is acceptable if the record follows; a manifest
whose packs are not uploaded is a 409, so Luna retries.

Completeness is a query, not a flag: an identity (or a private scope) is complete when every
snapshot record whose tree pack carries that scope has a manifest. `ListLunas` gains one field per
identity, for example `versions_deletable: bool` plus a manifest count, so the UI can decide
without a second request.

### 3.3 Connect: the delete request and the tombstone (required)

`POST /api/v1/cloud/lunas/{lunaID}/records/{kind}/{name}/delete` (or a snapshot-id route), after the
same password step-up as `DeleteLuna`. In one transaction under the account storage lock:

1. Recheck completeness for the snapshot's scope.
2. Delete the record row, bump `storage_record_versions`, enqueue its bytes.
3. Delete the manifest rows (keeping the tombstone's pack list).
4. Insert `cloud_deletions` with the snapshot, the kind and name, and the packs whose reference
   count fell to zero.
5. For those packs only: delete the `storage_packs` rows and enqueue their bytes.

Refuse a snapshot whose scope is incomplete (409), a snapshot with no manifest, and, if the owner
decides live deletes are too sharp for v1, a snapshot of a backup whose Luna is still linked (see
3.5). For a whole-backup delete, revoke `share_links` with `scope_kind = 'backup'` and
`scope_value = protection_id` in the same transaction; a per-version delete should leave links
alone, because the link's reads are already filtered by the snapshots that exist
(`cloud_read.go:382-412`).

### 3.4 Luna: apply tombstones (required)

`GET /storage/deletions` and `POST /storage/deletions/{id}/ack`, applied at the top of
`run_from_folder` before `publish_outbox`, and at the top of `sweep` before the same call. Cleanup is
the four steps in 2.3. A record `PUT` refused because of a tombstone clears the outbox row and is
otherwise treated as success, so a retry cannot loop. The tombstone stays until acknowledged, so an
offline Luna applies it on return.

### 3.5 UI: show the action only where the index supports it (required, small)

- Server-driven: the delete action for a version appears only when the identity reports
  `versions_deletable` true. No client-side guessing from a record count.
- The action belongs beside the version picker (`connect/web/src/components/cloud/CloudBrowser.jsx:127-147`),
  which already knows the protection and the snapshot, and uses the same password step-up pattern
  as `BackupIdentityGroup` (`connect/web/src/components/BackupIdentityGroup.jsx:92-105`).
- A whole-backup delete (all versions of one protection) can be offered next to the backup row
  once every scope that backup has touched is complete. It must also remove the backup's key and
  recipient records by prefix, which are identifiable today.
- Keep the existing group delete on a non-current identity unchanged
  (`BackupIdentityGroup.jsx:63-64`, `cloud_delete.go:80-122`).
- Decide explicitly whether a **linked** identity may delete one old version. With the tombstone
  applied before a run reuses packs, it is safe; it is also the case the owner most likely wants,
  because old versions are exactly what a person would prune. Leading with non-current identities
  only is the more cautious first step.

### 3.6 Old identities with no manifest (required fallback)

Any identity whose snapshots predate the manifest has an incomplete index, so:

- no per-version delete, no per-backup delete inside the group;
- whole-group delete stays available, exactly as today;
- the group can still be listed, opened, downloaded and shared;
- once a Luna runs again, each new snapshot publishes a manifest, but the old snapshots never gain
  one. An identity therefore stays incomplete until its old snapshots age out through retention or
  the group is deleted. That is acceptable and must be visible: the UI should show the group as
  manageable but not offer per-backup delete. Do not backfill manifests from the browser at read
  time; that would make deletion depend on a phrase being typed.

### 3.7 Optional additions

- **Connect-signed tombstone.** Sign `cloud_deletions` rows with a Connect key Luna pins. Same
  trust as the device channel, more machinery. Skip unless the module guide wants the proof.
- **Pack-level tombstones.** The design already lists removed packs in the tombstone; splitting
  them into their own rows only helps if pack removal can happen long after the snapshot row is
  gone (for example when a later manifest arrives and lowers a count). Keep it as one row for v1.
- **Per-protection manifest.** One manifest per backup, refreshed on every run, would halve the
  record count but makes private scopes harder (several backups, overlapping packs). Per-snapshot
  is uniform and matches Luna's existing reference table.
- **A "hide this version" action.** Honest only if it is named as a hide, saves no space, and does
  not touch packs. It has little value against the owner's requirement and still needs the
  tombstone so a live Luna does not report a missing record. Not recommended.

## 4. Recommendation

**Do not build per-backup delete until the protocol change in section 3 ships. Whole-identity
delete stays as it is.**

Reasons, in order of weight:

1. Connect cannot know which packs belong to a snapshot, and data packs are shared through dedup
   inside a scope. A naive delete corrupts other versions. There is no read-time workaround,
   because the tree is sealed.
2. Private scopes hold several backups, so scope-level reasoning is wrong exactly where the data
   is most sensitive.
3. Even a correct server-side delete leaves Luna's index stale. A live Luna reports a broken
   backup, and a Luna that is unlinked and later re-linked can reuse chunks whose packs are gone.
   Only a tombstone and a sync path fix that.
4. The account already has deletion authority (payment off, whole-group delete), so the missing
   piece is not permission; it is the pack map and the reconciliation path.

**Smallest shippable version**, in this order, each step independently reviewable:

1. Manifest record plus Connect verification and the index tables (no delete yet). This alone makes
   `ListLunas` able to say whether an identity is deletable, and costs one record per snapshot.
2. Tombstone table, delete route with password step-up, and Luna's `GET`/`ack` plus local cleanup.
   Ship it with the delete route disabled, or enabled only for non-current identities whose index
   is complete, so the reconciliation path is exercised before anyone relies on it.
3. Per-version delete in `CloudBrowser` for complete identities of non-current Lunas.
4. Per-backup delete (all versions plus key and recipient records) and, if wanted, per-version
   delete on a linked identity.

**Risks of that smallest version:**

- **A lying or buggy manifest** can name too few packs (space leaks) or too many (Connect deletes a
  pack another snapshot needs). The second is the dangerous one. Mitigate with the
  completeness-per-scope gate, with deleting a pack only when its count is zero across all
  manifests of the scope, and with a test that a manifest naming a shared pack never removes it.
- **Manifest size** can exceed the 1 MB record cap on a large first backup (about 14,000 packs).
  Decide the shape before step 1, because changing it later means old manifests are unreadable.
- **The outbox key change** on the Luna side touches the crash-recovery path, which is currently
  simple (`db.rs:224-232`, `run.rs:763-785`). Get it wrong and a crashed run either re-uploads a
  deleted record or loses a live one.
- **A long-offline Luna** applies its tombstones on return, but any snapshot it commits before the
  first successful tombstone fetch can reference deleted packs. Fetching tombstones first, and
  refusing to start a run when the fetch fails, closes it; a run that cannot reach Connect fails
  later anyway.
- **UI truthfulness.** A delete must not promise a lower bill (the total is a month-to-date
  average) and must not imply that undeleted versions survive payment off (30-day purge,
  `retention.go:16`, `142-186`). Whole-backup and per-version copy need the same care as the group
  dialog (`BackupIdentityGroup.jsx:176-178`).
- **No manifests for existing data.** Every identity that exists today stays list-only for
  per-backup delete until its old versions age out. Say so, and do not attempt a backfill.

If the owner wants something smaller than step 1, the only honest option is a version *hide* that
frees no space, keeps the packs, and still triggers the missing-record problem on a live Luna. That
does not meet the requirement, so it should not ship as "delete".

## 5. What I checked

Connect (Go):

- `luna/connect/internal/database/schema.go` (storage tables at 151-213 SQLite, 377-439 Postgres)
- `luna/connect/internal/api/handlers/cloud_read.go`
- `luna/connect/internal/api/handlers/storage.go`
- `luna/connect/internal/api/handlers/cloud_delete.go`
- `luna/connect/internal/api/handlers/retention.go`
- `luna/connect/internal/api/handlers/private_open.go` (signature verification at 47-155)
- `luna/connect/internal/accounts/storage_purge.go`
- `luna/connect/internal/api/server.go` (routes at 96-97, 128-133, 156-165)
- `luna/connect/internal/store/storage_keys.go` (slot, pack and record paths)
- `luna/connect/web/src/pages/BackupsPage.jsx`
- `luna/connect/web/src/components/BackupIdentityGroup.jsx`
- `luna/connect/web/src/components/cloud/CloudBrowser.jsx`
- `luna/connect/web/src/lib/cloudUnlock.js` and `luna/connect/web/src/lib/cloudSource.js` (read paths only)

Luna (`lunad`):

- `luna/crates/lunad/src/backup/cloud/run.rs`
- `luna/crates/lunad/src/backup/cloud/private_run.rs`
- `luna/crates/lunad/src/backup/cloud/private.rs`
- `luna/crates/lunad/src/backup/cloud/keys.rs`
- `luna/crates/lunad/src/backup/cloud/check.rs`
- `luna/crates/lunad/src/backup/cloud/private_check.rs` (record and pack failure messages)
- `luna/crates/lunad/src/backup/cloud/retention.rs`
- `luna/crates/lunad/src/backup/cloud/ops.rs`
- `luna/crates/lunad/src/backup/cloud/store.rs` (trait, HTTP record and pack calls)
- `luna/crates/lunad/src/backup/cloud/format.rs` (pack layout, snapshot record, signing)
- `luna/crates/lunad/src/backup/cloud/identity.rs` (signing-key registration)
- `luna/crates/lunad/src/db.rs` (cloud tables 188-262, snapshot and pack helpers 1900-2193,
  private scope helpers 2395-2491)

Context documents:

- `AGENTS.md`, `luna/AGENTS.md`
- `/tmp/luna-connect-simplification-plan.md`, `/tmp/luna-connect-simplification-issues.md`

No code was changed, no tests were run, and no git writes were made while preparing this document.
