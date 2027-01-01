//! One offsite backup run for a protection: copy changed chunks into packs,
//! upload them, then commit a signed snapshot in a single transaction.
//!
//! Only one run per protection is allowed at a time. The database lock is
//! held briefly for each read or write and never while copying or uploading.

use std::collections::{HashMap, HashSet};
#[cfg(test)]
use std::fs::File;
#[cfg(test)]
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex, MutexGuard};

use anyhow::{Result, anyhow};
use rand_core::{OsRng, RngCore};
use rusqlite::Connection;

use super::crypto::{self, Signer};
use super::format::{self, BackupMeta, ChunkRef, PackBuilder, SnapshotRecord, Tree, TreeEntry};
use super::identity;
use super::keys::{self, Recipients};
use super::source::{self, CHECK_FAILED, Folder, Walk};
use super::store::OffsiteStore;
use crate::backup::access_list;
use crate::db::{self, BackupKey};

/// Wraps each pack's random key under the backup key.
pub(super) const PACK_KEY_WRAP_AAD: &[u8] = b"luna-pack-key-wrap-v1";
/// Domain for deriving the opaque scope id that stands in for a protection.
pub(crate) const SCOPE_DOMAIN: &[u8] = b"luna-scope-v1";
/// A pack is uploaded once its plain bytes reach this size.
const PACK_FLUSH_BYTES: usize = 8 << 20;

#[cfg(test)]
thread_local! {
    /// Lets a test make small data span several packs instead of writing
    /// megabytes of it. Per thread, so tests that don't set it keep the real size.
    pub(super) static PACK_FLUSH_OVERRIDE: std::cell::Cell<Option<usize>> =
        const { std::cell::Cell::new(None) };
}

/// The size at which a pack is uploaded: `PACK_FLUSH_BYTES`, except in a test
/// that asked for less.
fn pack_flush_bytes() -> usize {
    #[cfg(test)]
    if let Some(bytes) = PACK_FLUSH_OVERRIDE.with(|c| c.get()) {
        return bytes;
    }
    PACK_FLUSH_BYTES
}

/// Shown when a run is held because its source drive or folder is gone.
const NO_ADMIN_PHRASE: &str = "Waiting for an Admin to set up the recovery phrase.";
/// What one run did. `problem` is set, and no snapshot is committed, when the run failed.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct OffsiteOutcome {
    pub uploaded_bytes: u64,
    pub files: u64,
    pub reused_chunks: u64,
    pub snapshot_id: Option<String>,
    pub problem: Option<String>,
    /// True when the backup's lock was taken by another run, a key move or a re-seal. This is not
    /// a failure: nothing is recorded, and the next scheduled run tries again.
    pub busy: bool,
}

#[cfg(test)]
pub(crate) fn run_with_root(
    db: &crate::Db,
    protection_id: &str,
    root: &Path,
    store: &dyn OffsiteStore,
    manual: bool,
    now: i64,
) -> Result<OffsiteOutcome> {
    let folder = match Folder::at(root) {
        Ok(folder) => folder,
        Err(unavailable) => return unavailable.record(db, protection_id),
    };
    run_from_folder(db, protection_id, folder, store, manual, now)
}

/// `manual` is true for a run a person asked for ("Back up now"), which always makes a snapshot.
/// A scheduled run (`manual` false) makes none when the content has not changed.
pub(super) fn run_from_folder(
    db: &crate::Db,
    protection_id: &str,
    folder: Folder,
    store: &dyn OffsiteStore,
    manual: bool,
    now: i64,
) -> Result<OffsiteOutcome> {
    let Some(_slot) = RunSlot::take(db, protection_id) else {
        return Ok(busy_outcome());
    };

    // Send any snapshot record an earlier run committed but could not publish, before this run
    // can clean up packs. A failure only leaves that record queued for the next attempt.
    if let Err(err) = publish_outbox(db, store) {
        tracing::warn!(error = %err, "could not publish an earlier offsite snapshot; it will be retried");
    }

    // Finish any re-seal owed after a phrase change. Best effort: a failure never holds this backup.
    for result in keys::reseal_pending_holding(db, store, Some(protection_id)) {
        match result {
            Ok(report) if report.done => {}
            Ok(report) => tracing::warn!(
                user = %report.user_id,
                missing = report.missing.len(),
                "an offsite re-seal is waiting for older key copies; it will be retried on the next run"
            ),
            Err(err) => tracing::warn!(
                error = %err,
                "could not finish re-sealing offsite backup keys to a new phrase; it will be retried on the next run"
            ),
        }
    }

    let walk = match folder.walk() {
        Ok(walk) => walk,
        Err(unavailable) => return unavailable.record(db, protection_id),
    };
    source::revive(db, protection_id)?;
    let prev = match previous_tree(db, protection_id, store) {
        Ok(prev) => prev,
        Err(err) => {
            tracing::warn!(error = %err, protection_id, "could not check the source against the last copy");
            return Ok(problem_outcome(CHECK_FAILED));
        }
    };

    // Failing here means no run row was opened, so there is nothing to close.
    let (ctx, publish) = match prepare(db, protection_id, now, store) {
        Ok(prepared) => prepared,
        Err(e) => return Ok(problem_outcome(&e.to_string())),
    };

    let result = publish_and_copy(db, &ctx, publish, walk, store, now, prev.as_ref(), manual);
    // The run is over whether or not it committed, so always close it.
    if let Err(e) = db::end_run(&lock(db), &ctx.run_id, now) {
        return Ok(problem_outcome(&e.to_string()));
    }

    Ok(match result {
        Ok(outcome) => outcome,
        Err(e) => problem_outcome(&e.to_string()),
    })
}

/// Load the latest snapshot's file list, so a scheduled run can tell whether anything changed.
fn previous_tree(
    db: &crate::Db,
    protection_id: &str,
    store: &dyn OffsiteStore,
) -> Result<Option<Tree>> {
    let (record, tree_key) = {
        let conn = lock(db);
        let Some(last) = db::list_offsite_snapshots(&conn, protection_id)?
            .into_iter()
            .next()
        else {
            return Ok(None);
        };
        let Some(identity) = identity::load(&conn)? else {
            return Err(anyhow!("Luna's offsite identity is missing."));
        };
        let record = format::SignedRecord::from_bytes(&last.record)?.verify(&identity.public())?;
        // The last copy was sealed with the key version it names, which may be older than the newest.
        let Some(key) = db::list_backup_keys(&conn, protection_id)?
            .into_iter()
            .find(|k| k.version == last.key_version)
        else {
            return Err(anyhow!("The key for the last copy is missing."));
        };
        let tree_key: [u8; 32] = key
            .key
            .as_slice()
            .try_into()
            .map_err(|_| anyhow!("This backup's key is damaged."))?;
        (record, tree_key)
    };
    Ok(Some(read_tree(store, &record, &tree_key)?))
}

/// How one kind of backup seals what a run writes. Shared backups use the backup key;
/// private items seal to their owner (`private_run.rs`).
pub(crate) trait Sealer: Send + Sync {
    /// The wrapped pack key stored in a pack's header.
    fn wrap_pack_key(&self, pack_key: &[u8; 32]) -> Vec<u8>;
    /// The tree as stored in its tree pack. Its SHA-256 is the record's tree_hash.
    fn seal_tree(&self, tree: &Tree) -> Result<Vec<u8>>;
    /// Sign the record; returns (record kind, record name, bytes) for `put_record`.
    fn finish_record(
        &self,
        record: SnapshotRecord,
        signer: &Signer,
    ) -> (&'static str, String, Vec<u8>);
    /// Commit the snapshot locally, in one transaction.
    fn commit(
        &self,
        tx: &rusqlite::Transaction,
        snap: &db::SnapshotInsert,
        pack_ids: &[String],
        tree: &Tree,
    ) -> Result<()>;
}

/// Seals a shared backup with its backup key, exactly as runs always have.
pub(crate) struct SharedSealer {
    pub key_bytes: [u8; 32],
}

impl Sealer for SharedSealer {
    fn wrap_pack_key(&self, pack_key: &[u8; 32]) -> Vec<u8> {
        crypto::encrypt(&self.key_bytes, PACK_KEY_WRAP_AAD, pack_key)
    }

    fn seal_tree(&self, tree: &Tree) -> Result<Vec<u8>> {
        Ok(format::encrypt_tree(tree, &self.key_bytes))
    }

    fn finish_record(
        &self,
        record: SnapshotRecord,
        signer: &Signer,
    ) -> (&'static str, String, Vec<u8>) {
        let name = record.snapshot_id.clone();
        ("snapshots", name, record.sign(signer).to_bytes())
    }

    fn commit(
        &self,
        tx: &rusqlite::Transaction,
        snap: &db::SnapshotInsert,
        pack_ids: &[String],
        _tree: &Tree,
    ) -> Result<()> {
        db::commit_snapshot_in(tx, snap, pack_ids)
    }
}

/// Versions awaiting acknowledgement and the sealing keys used to publish them.
struct Publish {
    current: Option<(BackupKey, Recipients)>,
    older: Vec<(BackupKey, Recipients)>,
    user_pub: HashMap<String, crypto::SealPublic>,
}

/// Everything a run needs that does not change while it copies.
pub(crate) struct RunContext {
    pub(crate) run_id: String,
    pub(crate) protection_id: String,
    pub(crate) scope: String,
    pub(crate) scope_id: [u8; 32],
    pub(crate) dedup_key: [u8; 32],
    pub(crate) key_version: u32,
    pub(crate) luna_id: String,
    pub(crate) signer: Signer,
    /// The backup's name and source, encrypted under the backup key, for recovery.
    pub(crate) meta: Vec<u8>,
    pub(crate) sealer: Box<dyn Sealer>,
}

/// Reads the key and recipients and opens the run row. Nothing after `start_run` can fail.
/// The Connect device an ack must match. A store that cannot name its device publishes nothing.
fn store_device(store: &dyn OffsiteStore) -> Result<String> {
    store
        .device_binding()
        .ok_or_else(|| anyhow!("Luna could not confirm which device it is linked to. Try again."))
}

fn prepare(
    db: &crate::Db,
    protection_id: &str,
    now: i64,
    store: &dyn OffsiteStore,
) -> Result<(RunContext, Publish)> {
    let device = store_device(store)?;
    let conn = lock(db);
    let row = db::get_protection(&conn, protection_id)?
        .ok_or_else(|| anyhow!("This backup no longer exists."))?;
    // A run never mints an identity: a Luna without one has never been set up for offsite backup.
    let identity = identity::load(&conn)?
        .ok_or_else(|| anyhow!("Luna's offsite identity is missing. Try again."))?;
    let seed = db::get_offsite_identity(&conn)?
        .ok_or_else(|| anyhow!("Luna's offsite identity is missing."))?
        .signing_seed;
    let seed: [u8; 32] = seed
        .try_into()
        .map_err(|_| anyhow!("Luna's offsite identity is damaged."))?;
    let access = access_list::for_row(&conn, &row)?;

    let user_pub: HashMap<String, crypto::SealPublic> = db::list_user_keys(&conn)?
        .into_iter()
        .filter_map(|k| Some((k.user_id, k.seal_public.as_slice().try_into().ok()?)))
        .collect();
    let users = db::list_users(&conn)?;
    let mut ids = Vec::new();
    for user in &users {
        let is_admin = user.role == "admin";
        if access.allows(&user.id, is_admin) && user_pub.contains_key(&user.id) {
            ids.push(user.id.clone());
        }
    }
    // Only an Admin can open a key copy in a disaster, so nothing uploads until one can.
    let admin_ready = users
        .iter()
        .any(|u| u.role == "admin" && ids.contains(&u.id));
    if !admin_ready {
        return Err(anyhow!(NO_ADMIN_PHRASE));
    }
    let recipients = Recipients::new(ids);
    let key = keys::ensure_key(&conn, protection_id, &recipients, now)?;
    let needs_publish = !keys::is_published(&conn, &key, &identity.luna_id, &device)?;
    let older = pending_older_versions(&conn, &key, &recipients, &identity.luna_id, &device)
        .unwrap_or_else(|error| {
            tracing::warn!(%error, protection_id, "could not plan repair of older offsite backup keys");
            Vec::new()
        });

    let key_bytes: [u8; 32] = key
        .key
        .as_slice()
        .try_into()
        .map_err(|_| anyhow!("This backup's key is damaged."))?;
    let dedup_key: [u8; 32] = key
        .dedup_key
        .as_slice()
        .try_into()
        .map_err(|_| anyhow!("This backup's key is damaged."))?;
    let scope_id = crypto::chunk_id(&dedup_key, SCOPE_DOMAIN);
    let scope = hex(&scope_id[..16]);
    let run_id = random_id();

    // The name is the last folder of the source. Protections have no name column, so this is the choice.
    let name = row
        .source_path
        .trim_end_matches('/')
        .rsplit('/')
        .next()
        .filter(|s| !s.is_empty())
        .unwrap_or(&row.source_drive)
        .to_string();
    // The person who set the backup up, not whoever triggered this run. Their name goes in the
    // encrypted metadata so the Connect page can group by person without seeing names.
    let started_by_name = db::get_user(&conn, &row.created_by)?
        .map(|user| {
            if user.display_name.is_empty() {
                user.username
            } else {
                user.display_name
            }
        })
        .unwrap_or_default();
    let meta = format::encrypt_meta(
        &BackupMeta {
            name,
            source_drive: row.source_drive.clone(),
            source_path: row.source_path.clone(),
            started_by: row.created_by.clone(),
            started_by_name,
        },
        &key_bytes,
    );

    let key_version = key.version as u32;
    db::start_run(&conn, &run_id, protection_id, &scope, now)?;
    let publish = Publish {
        current: needs_publish.then_some((key, recipients)),
        older,
        user_pub,
    };
    let ctx = RunContext {
        run_id,
        meta,
        protection_id: protection_id.to_string(),
        scope,
        scope_id,
        key_version,
        dedup_key,
        luna_id: identity.luna_id.clone(),
        signer: Signer::from_seed(seed),
        sealer: Box::new(SharedSealer { key_bytes }),
    };
    Ok((ctx, publish))
}

fn pending_older_versions(
    conn: &Connection,
    current: &BackupKey,
    eligible: &Recipients,
    luna_id: &str,
    device: &str,
) -> Result<Vec<(BackupKey, Recipients)>> {
    let mut older = Vec::new();
    for key in db::list_backup_keys(conn, &current.protection_id)? {
        if key.version < current.version
            && !keys::is_published(conn, &key, luna_id, device)?
            && let Some(recipients) = keys::recoverable_readers(conn, &key, eligible)?
        {
            older.push((key, recipients));
        }
    }
    Ok(older)
}

/// Publishes and acknowledges the current version before copying. Historical repairs are
/// best effort so a problem with an old key cannot block a new snapshot.
#[allow(clippy::too_many_arguments)]
fn publish_and_copy(
    db: &crate::Db,
    ctx: &RunContext,
    publish: Publish,
    walk: Walk,
    store: &dyn OffsiteStore,
    now: i64,
    prev: Option<&Tree>,
    manual: bool,
) -> Result<OffsiteOutcome> {
    let publish_version = |key: &BackupKey, recipients: &Recipients| -> Result<()> {
        keys::publish_key(
            store,
            &ctx.signer,
            &ctx.luna_id,
            &ctx.protection_id,
            key,
            recipients,
            |user| publish.user_pub.get(user).copied(),
        )?;
        keys::acknowledge_publication(&lock(db), key, &ctx.luna_id, &store_device(store)?)
    };
    if let Some((key, recipients)) = &publish.current {
        publish_version(key, recipients)?;
    }
    let outcome = copy_and_commit(db, ctx, walk, store, now, prev, manual);
    for (key, recipients) in &publish.older {
        if let Err(error) = publish_version(key, recipients) {
            tracing::warn!(%error, protection_id = %ctx.protection_id, version = key.version,
                "could not repair an older offsite backup key");
        }
    }
    outcome
}

/// Mutable state for walking the source and filling packs.
struct CopyState<'a> {
    db: &'a crate::Db,
    ctx: &'a RunContext,
    store: &'a dyn OffsiteStore,
    now: i64,
    builder: Option<PackBuilder>,
    /// Chunks in the pack being built, with where each sits in it.
    pending: Vec<([u8; 32], u64, u32)>,
    /// Chunks already placed in this run, so a repeat in the same run is not stored twice.
    placed: HashSet<[u8; 32]>,
    /// Where each chunk this run references is stored: pack id bytes, offset, length.
    located: HashMap<[u8; 32], ([u8; 32], u64, u32)>,
    /// Pack ids this run references, for the commit.
    pack_ids: Vec<String>,
    /// The same ids as `pack_ids`, for a constant-time "already listed" check per chunk.
    pack_set: HashSet<String>,
    uploaded_bytes: u64,
    reused_chunks: u64,
}

impl CopyState<'_> {
    fn chunk(&mut self, plain: &[u8]) -> Result<[u8; 32]> {
        let id = crypto::chunk_id(&self.ctx.dedup_key, plain);
        if self.placed.contains(&id) {
            return Ok(id);
        }
        let known = {
            let conn = lock(self.db);
            db::find_chunk(&conn, &self.ctx.scope, &id)?
        };
        if let Some((pack_id, offset, len)) = known {
            self.reused_chunks += 1;
            let pack = unhex(&pack_id)?;
            self.located.insert(id, (pack, offset as u64, len as u32));
            self.add_pack(pack_id);
            return Ok(id);
        }
        let builder = self
            .builder
            .get_or_insert_with(|| PackBuilder::new(self.ctx.scope_id));
        let (offset, len) = builder.add(id, plain);
        self.pending.push((id, offset, len));
        self.placed.insert(id);
        if builder.len() >= pack_flush_bytes() {
            self.flush()?;
        }
        Ok(id)
    }

    /// Seals the pending pack, uploads it, and records its chunks.
    fn flush(&mut self) -> Result<()> {
        let Some(builder) = self.builder.take() else {
            return Ok(());
        };
        let sealed = builder.finish(|pack_key| self.ctx.sealer.wrap_pack_key(pack_key));
        let pack_id = hex(&sealed.id);
        {
            let conn = lock(self.db);
            db::insert_pending_pack(&conn, &pack_id, &self.ctx.scope, &self.ctx.run_id, self.now)?;
            db::record_pack_size(&conn, &pack_id, sealed.bytes.len() as i64)?;
        }
        self.store
            .put_pack(&sealed.id, Some(&self.ctx.scope), &sealed.bytes)
            .map_err(|e| anyhow!("{e}"))?;
        {
            let conn = lock(self.db);
            for (chunk_id, offset, len) in self.pending.drain(..) {
                db::insert_chunk(
                    &conn,
                    &self.ctx.scope,
                    &chunk_id,
                    &pack_id,
                    offset as i64,
                    i64::from(len),
                )?;
                self.located.insert(chunk_id, (sealed.id, offset, len));
            }
        }
        self.uploaded_bytes += sealed.bytes.len() as u64;
        self.add_pack(pack_id);
        Ok(())
    }

    fn add_pack(&mut self, pack_id: String) {
        if self.pack_set.insert(pack_id.clone()) {
            self.pack_ids.push(pack_id);
        }
    }

    /// The pack and place of a chunk this run has already stored or reused.
    /// Call only after the final `flush`, so every pending chunk has a place.
    fn locate(&self, id: &[u8; 32]) -> Result<ChunkRef> {
        let (pack, offset, len) = self
            .located
            .get(id)
            .ok_or_else(|| anyhow!("A file's data was not stored. Try the backup again."))?;
        Ok(ChunkRef {
            id: *id,
            pack: *pack,
            offset: *offset,
            len: *len,
        })
    }
}

/// Reads and hashes every file under the walk, uploads only the chunks that are new, and commits a
/// snapshot. Every file is read on every run, so an edit that keeps size and mtime is still seen.
///
/// Without `manual`, a run whose files match `prev` (same paths, same chunks) commits no snapshot.
pub(crate) fn copy_and_commit(
    db: &crate::Db,
    ctx: &RunContext,
    walk: Walk,
    store: &dyn OffsiteStore,
    now: i64,
    prev: Option<&Tree>,
    manual: bool,
) -> Result<OffsiteOutcome> {
    let _copying = CopyPhase::begin(db, &ctx.protection_id);
    let mut copy = CopyState {
        db,
        ctx,
        store,
        now,
        builder: None,
        pending: Vec::new(),
        placed: HashSet::new(),
        located: HashMap::new(),
        pack_ids: Vec::new(),
        pack_set: HashSet::new(),
        uploaded_bytes: 0,
        reused_chunks: 0,
    };

    let mut bytes_read = 0u64;

    // Chunk ids per file; they become `ChunkRef`s once the last pack is flushed.
    let mut drafts: Vec<(String, u64, i64, Vec<[u8; 32]>)> = Vec::new();
    // Files that kept changing while they were read. They are left out of this run's tree.
    let mut unstable: Vec<String> = Vec::new();
    let files = &walk.files;
    for entry in files {
        let read = walk.read_file(&entry.rel, |file| {
            let mut chunk_ids = Vec::new();
            format::chunks(file, |plain| {
                bytes_read += plain.len() as u64;
                chunk_ids.push(copy.chunk(plain)?);
                Ok(())
            })?;
            Ok(chunk_ids)
        });
        let (chunk_ids, stamp) = match read {
            Ok(Some(done)) => done,
            Ok(None) => {
                tracing::warn!(path = %entry.rel, "an offsite backup source file kept changing while it was read; skipped it this run");
                unstable.push(entry.rel.clone());
                continue;
            }
            Err(err) if err.is::<fastcdc::v2020::Error>() || err.is::<std::io::Error>() => {
                tracing::warn!(error = %err, path = %entry.rel, "could not read an offsite backup source file");
                return walk.read_error(db, &ctx.protection_id);
            }
            Err(err) => return Err(err),
        };
        drafts.push((entry.rel.clone(), stamp.size, stamp.mtime, chunk_ids));
    }
    // Plain debug line, not a perf timer: ops.rs already times the whole D7 run.
    tracing::debug!(
        files = files.len(),
        bytes_read,
        "offsite backup read the source"
    );
    copy.flush()?;

    let entries = drafts
        .into_iter()
        .map(|(path, size, mtime, ids)| {
            let chunks = ids
                .iter()
                .map(|id| copy.locate(id))
                .collect::<Result<Vec<_>>>()?;
            Ok(TreeEntry {
                path,
                size,
                mtime,
                chunks,
            })
        })
        .collect::<Result<Vec<_>>>()?;

    // A scheduled run whose files point at exactly the same stored chunks as the last snapshot
    // commits nothing. Comparing where each chunk is stored, not just its id, means a chunk whose
    // stored copy was lost is written again and gets a snapshot.
    if !manual && prev.is_some_and(|prev| same_content(&prev.entries, &entries)) {
        if let Err(unavailable) = walk.verify() {
            return unavailable.record(db, &ctx.protection_id);
        }
        return Ok(OffsiteOutcome {
            uploaded_bytes: copy.uploaded_bytes,
            files: files.len() as u64,
            reused_chunks: copy.reused_chunks,
            ..Default::default()
        });
    }

    // The tree goes into a pack of its own, so restores can find it from the snapshot.
    let tree = Tree { entries };
    let tree_bytes = ctx.sealer.seal_tree(&tree)?;
    // The tree's chunk id is its hash, so the snapshot record alone says where the tree is.
    let tree_hash = format::sha256(&tree_bytes);
    let mut tree_builder = PackBuilder::new(ctx.scope_id);
    let (tree_offset, tree_len) = tree_builder.add(tree_hash, &tree_bytes);
    let tree_pack = tree_builder.finish(|pack_key| ctx.sealer.wrap_pack_key(pack_key));
    let tree_pack_id = hex(&tree_pack.id);
    {
        let conn = lock(db);
        db::insert_pending_pack(&conn, &tree_pack_id, &ctx.scope, &ctx.run_id, now)?;
        db::record_pack_size(&conn, &tree_pack_id, tree_pack.bytes.len() as i64)?;
    }
    store
        .put_pack(&tree_pack.id, Some(&ctx.scope), &tree_pack.bytes)
        .map_err(|e| anyhow!("{e}"))?;
    {
        let conn = lock(db);
        db::insert_chunk(
            &conn,
            &ctx.scope,
            &tree_hash,
            &tree_pack_id,
            tree_offset as i64,
            i64::from(tree_len),
        )?;
    }
    copy.uploaded_bytes += tree_pack.bytes.len() as u64;
    copy.pack_ids.push(tree_pack_id.clone());

    let snapshot_id = random_id();
    let record = SnapshotRecord {
        luna_id: ctx.luna_id.clone(),
        protection_id: ctx.protection_id.clone(),
        snapshot_id: snapshot_id.clone(),
        created_at: now,
        key_version: ctx.key_version,
        tree_pack_id: tree_pack.id,
        tree_hash,
        meta: ctx.meta.clone(),
    };
    let (kind, name, signed_bytes) = ctx.sealer.finish_record(record, &ctx.signer);
    if let Err(unavailable) = walk.verify() {
        return unavailable.record(db, &ctx.protection_id);
    }

    // Commit the snapshot and queue its record in one transaction, before anything is published.
    // A crash after this point leaves the record in the outbox, so the next run publishes it
    // and its packs stay referenced until then.
    {
        let mut conn = lock(db);
        let tx = conn.transaction()?;
        ctx.sealer.commit(
            &tx,
            &db::SnapshotInsert {
                id: snapshot_id.clone(),
                protection_id: ctx.protection_id.clone(),
                created_at: now,
                key_version: i64::from(ctx.key_version),
                tree_pack_id: tree_pack_id.clone(),
                record: signed_bytes.clone(),
            },
            &copy.pack_ids,
            &tree,
        )?;
        db::insert_outbox_in(
            &tx,
            &snapshot_id,
            &ctx.protection_id,
            &ctx.scope,
            kind,
            &name,
            &signed_bytes,
            now,
        )?;
        tx.commit()?;
    }

    store
        .put_record(kind, &name, &signed_bytes)
        .map_err(|e| anyhow!("{e}"))?;
    db::clear_outbox(&lock(db), &snapshot_id)?;

    Ok(OffsiteOutcome {
        uploaded_bytes: copy.uploaded_bytes,
        files: files.len() as u64,
        reused_chunks: copy.reused_chunks,
        snapshot_id: Some(snapshot_id),
        problem: unstable_problem(&unstable),
        busy: false,
    })
}

/// The message for files skipped because they kept changing during the read. Those files are
/// not in this snapshot; the next scheduled run tries them again.
fn unstable_problem(names: &[String]) -> Option<String> {
    match names {
        [] => None,
        [one] => Some(format!(
            "Luna skipped \"{one}\" because it was changing while it was copied. It will be copied on the next run."
        )),
        many => Some(format!(
            "Luna skipped {} files because they were changing while they were copied. They will be copied on the next run.",
            many.len()
        )),
    }
}

/// Sends every snapshot record that was committed locally but not yet acknowledged by offsite.
/// Records are re-sent as stored, so sending one twice (after a lost acknowledgement) is harmless.
/// Callers run this before any pack clean-up.
pub(crate) fn publish_outbox(db: &crate::Db, store: &dyn OffsiteStore) -> Result<usize> {
    let rows = {
        let conn = lock(db);
        db::pending_outbox(&conn)?
    };
    let mut sent = 0;
    let mut first_error = None;
    for row in &rows {
        match store.put_record(&row.kind, &row.name, &row.bytes) {
            Ok(()) => {
                db::clear_outbox(&lock(db), &row.snapshot_id)?;
                sent += 1;
            }
            Err(error) => {
                first_error.get_or_insert_with(|| anyhow!("{error}"));
            }
        }
    }
    match first_error {
        Some(error) => Err(error),
        None => Ok(sent),
    }
}

/// Whether the files are the same as the previous snapshot's: the same paths, each with the same
/// stored chunks in the same order. Modification times do not count, only what the files contain.
fn same_content(previous: &[TreeEntry], current: &[TreeEntry]) -> bool {
    let now: HashMap<&str, &[ChunkRef]> = current
        .iter()
        .map(|entry| (entry.path.as_str(), entry.chunks.as_slice()))
        .collect();
    previous.len() == now.len()
        && previous.iter().all(|old| {
            now.get(old.path.as_str())
                .is_some_and(|chunks| *chunks == old.chunks.as_slice())
        })
}

/// Unwraps a pack's key with any of the backup keys a protection holds, newest version first.
/// A pack opens with whichever version sealed it, so packs from older versions still open after a
/// rotation. A wrong key fails the AEAD check and the next key is tried. If none opens it, the
/// error says so, and no key bytes are included.
pub(super) fn unwrap_newest_first(keys: &[BackupKey]) -> impl Fn(&[u8]) -> Result<[u8; 32]> + '_ {
    let mut newest: Vec<&BackupKey> = keys.iter().collect();
    newest.sort_by_key(|k| std::cmp::Reverse(k.version));
    move |wrapped: &[u8]| {
        for k in &newest {
            let Ok(key) = <[u8; 32]>::try_from(k.key.as_slice()) else {
                continue;
            };
            if let Ok(plain) = crypto::decrypt(&key, PACK_KEY_WRAP_AAD, wrapped)
                && let Ok(pack_key) = <[u8; 32]>::try_from(plain.as_slice())
            {
                return Ok(pack_key);
            }
        }
        Err(anyhow!(
            "A backup file could not be opened with this Luna's keys."
        ))
    }
}

/// Read a snapshot's tree: fetch its tree pack, open it with `tree_key`, and decrypt the tree.
/// The tree chunk id is the record's `tree_hash`, so the record and the backup key are enough.
pub fn read_tree(
    store: &dyn OffsiteStore,
    record: &SnapshotRecord,
    tree_key: &[u8; 32],
) -> Result<Tree> {
    let bytes = store
        .get_pack(&record.tree_pack_id)
        .map_err(|e| anyhow!("{e}"))?;
    let unwrap = |wrapped: &[u8]| -> Result<[u8; 32]> {
        let plain = crypto::decrypt(tree_key, PACK_KEY_WRAP_AAD, wrapped)?;
        <[u8; 32]>::try_from(plain.as_slice())
            .map_err(|_| anyhow!("This backup file's key could not be read."))
    };
    let pack = format::open_pack(&bytes, &record.tree_pack_id, unwrap)?;
    let sealed = pack
        .chunk(&record.tree_hash)
        .ok_or_else(|| anyhow!("This backup's file list is missing from its backup file."))?;
    if format::sha256(sealed) != record.tree_hash {
        return Err(anyhow!(
            "This backup's file list does not match its fingerprint. It may be damaged."
        ));
    }
    format::decrypt_tree(sealed, tree_key)
}

/// The outcome of a run that found the backup's lock taken. Never recorded as a protection error.
pub(crate) fn busy_outcome() -> OffsiteOutcome {
    OffsiteOutcome {
        problem: Some("This backup is busy right now. Try again in a few minutes.".to_string()),
        busy: true,
        ..Default::default()
    }
}

pub(crate) fn problem_outcome(message: &str) -> OffsiteOutcome {
    OffsiteOutcome {
        problem: Some(message.to_string()),
        ..Default::default()
    }
}

/// Holds a protection's place in [`RUNNING`] until it is dropped.
pub(crate) struct RunSlot(String);

/// Keyed by the database's address as well as the protection id, so two databases
/// (for example two tests) that share an id never block each other. The address is
/// stable while a run holds its slot because the run borrows the `Db`.
// The value tracks the copy phase while the slot is held.
static RUNNING: LazyLock<Mutex<HashMap<String, bool>>> = LazyLock::new(Default::default);

fn run_slot_key(db: &crate::Db, id: &str) -> String {
    format!("{:x}:{id}", std::ptr::from_ref(db) as usize)
}

impl RunSlot {
    pub(crate) fn take(db: &crate::Db, id: &str) -> Option<Self> {
        let key = run_slot_key(db, id);
        let mut running = RUNNING.lock().unwrap_or_else(|p| p.into_inner());
        if let std::collections::hash_map::Entry::Vacant(entry) = running.entry(key.clone()) {
            entry.insert(false);
            Some(Self(key))
        } else {
            None
        }
    }
}

impl Drop for RunSlot {
    fn drop(&mut self) {
        RUNNING
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .remove(&self.0);
    }
}

/// Whether this active backup's first upload is copying or committing a snapshot.
pub(crate) fn first_upload_in_progress(db: &crate::Db, row: &db::ProtectionRow) -> bool {
    row.kind == db::PROTECTION_OFFSITE
        && row.state == db::PROTECTION_ACTIVE
        && !row.first_done
        && row.last_ok_at == 0
        && RUNNING
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .get(&run_slot_key(db, &row.id))
            == Some(&true)
}

/// Status readers without a current drive-lock result must check it before overriding a warning.
pub(crate) fn unlocked_first_upload_in_progress(
    db: &crate::Db,
    conn: &Connection,
    row: &db::ProtectionRow,
) -> bool {
    first_upload_in_progress(db, row)
        && !db::get_drive(conn, &row.source_drive)
            .ok()
            .flatten()
            .is_some_and(|drive| drive.state == "missing" || drive.mount_point.is_empty())
}

struct CopyPhase(String);

impl CopyPhase {
    fn begin(db: &crate::Db, id: &str) -> Self {
        let phase = Self(run_slot_key(db, id));
        phase.set(true);
        phase
    }

    fn set(&self, copying: bool) {
        if let Some(value) = RUNNING
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .get_mut(&self.0)
        {
            *value = copying;
        }
    }
}

impl Drop for CopyPhase {
    fn drop(&mut self) {
        self.set(false);
    }
}

pub(crate) fn lock(db: &crate::Db) -> MutexGuard<'_, Connection> {
    db.lock().unwrap_or_else(|p| p.into_inner())
}

fn random_bytes<const N: usize>() -> [u8; N] {
    let mut out = [0u8; N];
    OsRng.fill_bytes(&mut out);
    out
}

pub(crate) fn random_id() -> String {
    hex(&random_bytes::<16>())
}

pub(crate) fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// Lowercase hex (as the database stores pack ids) back to the 32-byte id.
pub(crate) fn unhex(text: &str) -> Result<[u8; 32]> {
    if text.len() != 64 || !text.is_ascii() {
        return Err(anyhow!("Backup pack id {text} is not valid."));
    }
    let mut out = [0u8; 32];
    for (i, pair) in text.as_bytes().chunks(2).enumerate() {
        let digits = std::str::from_utf8(pair)?;
        out[i] = u8::from_str_radix(digits, 16)
            .map_err(|_| anyhow!("Backup pack id {text} is not valid."))?;
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::backup::offsite::store::MemoryStore;

    /// A database with one admin who has keys, and a protection for each id the tests use.
    fn setup(dir: &Path) -> crate::Db {
        let conn = db::open(&dir.join("luna.db")).unwrap();
        db::insert_user(&conn, "owner", "owner", "Owner", "x", "admin").unwrap();
        identity::load_or_create(&conn, 1).unwrap();
        let keys = crypto::derive(&[7u8; 32], "luna-test");
        db::set_user_keys(
            &conn,
            &db::UserKeys {
                user_id: "owner".into(),
                seal_public: keys.seal_public.to_vec(),
                auth_public: keys.auth_public.to_vec(),
                self_sealed: vec![3; 48],
                phrase_set_at: 1,
                last_checked_at: 0,
                phrase_words: 0,
            },
        )
        .unwrap();
        for id in ["p1", "p2", "p3", "p4", "p5", "p6", "p7", "p8", "p9"] {
            db::insert_protection(
                &conn,
                &db::NewProtection {
                    id,
                    kind: "folder",
                    source_drive: "drive-src",
                    source_path: id,
                    target_drive: "drive-dst",
                    private_owner: "",
                    created_by: "owner",
                    created_at: 1,
                },
            )
            .unwrap();
        }
        crate::Db::new(conn)
    }

    fn random_vec(len: usize) -> Vec<u8> {
        let mut v = vec![0u8; len];
        OsRng.fill_bytes(&mut v);
        v
    }

    /// Writes two random files, each several chunks long.
    fn source(dir: &Path) -> PathBuf {
        let src = dir.join("src");
        std::fs::create_dir_all(&src).unwrap();
        std::fs::write(src.join("a.bin"), random_vec(3 << 20)).unwrap();
        std::fs::write(src.join("b.bin"), random_vec(2 << 20)).unwrap();
        src
    }

    #[test]
    fn retries_shared_key_publication_after_only_the_sealed_copy_was_written() {
        let dir = tempfile::tempdir().unwrap();
        let db = setup(dir.path());
        let root = dir.path().join("src");
        std::fs::create_dir(&root).unwrap();
        std::fs::write(root.join("file"), "backup data").unwrap();

        // Measure one sealed copy so the quota allows the first put but rejects the signed list.
        let sample = MemoryStore::new();
        let result = run_with_root(&db, "p2", &root, &sample, true, 100).unwrap();
        assert_eq!(result.problem, None);
        let sample_name = keys::key_record_name("p2", 1, "owner");
        let copy_size = sample
            .get_record("keys", &sample_name)
            .unwrap()
            .unwrap()
            .len();
        let constrained = MemoryStore::with_quota(copy_size as u64);
        let failed = run_with_root(&db, "p1", &root, &constrained, true, 100).unwrap();
        assert!(failed.problem.is_some());
        assert!(failed.snapshot_id.is_none());
        let key = db::latest_backup_key(&lock(&db), "p1").unwrap().unwrap();
        let identity = identity::load(&lock(&db)).unwrap().unwrap();
        assert!(!keys::is_published(&lock(&db), &key, identity.luna_id(), "memory").unwrap());
        let copy_name = keys::key_record_name("p1", key.version, "owner");
        let list_name = keys::recipients_record_name("p1", key.version);
        let copy = constrained.get_record("keys", &copy_name).unwrap().unwrap();
        assert_eq!(
            constrained.get_record("recipients", &list_name).unwrap(),
            None
        );

        // Reopen the local database and carry over the partial remote state with quota restored.
        drop(db);
        let db = crate::Db::new(db::open(&dir.path().join("luna.db")).unwrap());
        let recovered = MemoryStore::new();
        recovered.put_record("keys", &copy_name, &copy).unwrap();
        let result = run_with_root(&db, "p1", &root, &recovered, true, 200).unwrap();
        assert_eq!(result.problem, None);
        assert!(result.snapshot_id.is_some());
        let conn = lock(&db);
        assert_eq!(
            db::latest_backup_key(&conn, "p1").unwrap(),
            Some(key.clone())
        );
        let identity = identity::load(&conn).unwrap().unwrap();
        assert!(keys::is_published(&conn, &key, identity.luna_id(), "memory").unwrap());
        assert!(
            recovered
                .get_record("recipients", &list_name)
                .unwrap()
                .is_some()
        );
    }

    #[test]
    fn a_marked_backup_starts_the_next_version_and_its_packs_still_open() {
        use crate::backup::offsite::check::{self, Sample};

        let dir = tempfile::tempdir().unwrap();
        let db = setup(dir.path());
        let src = source(dir.path());
        let store = MemoryStore::new();
        run_with_root(&db, "p2", &src, &store, true, 100).unwrap();
        let v1 = db::latest_backup_key(&lock(&db), "p2").unwrap().unwrap();
        keys::mark_rotate(&lock(&db), "p2").unwrap();

        // The next run starts version 2 with version 1's dedup key, publishes it, and clears the mark.
        let rotated = run_with_root(&db, "p2", &src, &store, true, 200).unwrap();
        assert_eq!(rotated.problem, None);
        let v2 = db::latest_backup_key(&lock(&db), "p2").unwrap().unwrap();
        assert_eq!(v2.version, 2);
        assert_eq!(v2.dedup_key, v1.dedup_key);
        assert_ne!(v2.key, v1.key);
        assert!(
            store
                .get_record("keys", &keys::key_record_name("p2", 2, "owner"))
                .unwrap()
                .is_some()
        );
        assert!(
            db::get_meta(&lock(&db), "offsite_rotate:p2")
                .unwrap()
                .is_none()
        );
        // Unchanged chunks stay in version 1's packs, so the new snapshot reuses them.
        assert!(rotated.reused_chunks > 0);

        // A changed file adds a version 2 pack. Both versions' packs open for the check.
        let mut data = std::fs::read(src.join("a.bin")).unwrap();
        data[100] ^= 0xff;
        std::fs::write(src.join("a.bin"), data).unwrap();
        let changed = run_with_root(&db, "p2", &src, &store, true, 300).unwrap();
        assert_eq!(changed.problem, None);
        let report = check::check(&db, "p2", &store, Sample::All, 400).unwrap();
        assert_eq!(report.problem, None);

        // With the mark gone, the next run keeps version 2.
        run_with_root(&db, "p2", &src, &store, true, 500).unwrap();
        assert_eq!(
            db::latest_backup_key(&lock(&db), "p2")
                .unwrap()
                .unwrap()
                .version,
            2
        );
    }

    #[test]
    fn packs_from_two_versions_open_for_a_newer_snapshot_and_wrong_keys_fail_cleanly() {
        let scope = [5u8; 32];
        let (v1, v2, wrong) = ([1u8; 32], [2u8; 32], [9u8; 32]);
        let pack_sealed_with = |key: &[u8; 32]| {
            let mut builder = PackBuilder::new(scope);
            builder.add([7u8; 32], b"a chunk");
            builder.finish(|pack_key| crypto::encrypt(key, PACK_KEY_WRAP_AAD, pack_key))
        };
        let old = pack_sealed_with(&v1);
        let new = pack_sealed_with(&v2);
        let row = |version: i64, key: [u8; 32]| BackupKey {
            protection_id: "p1".into(),
            version,
            key: key.to_vec(),
            dedup_key: vec![0; 32],
            created_at: 0,
        };

        // Both versions held: each pack opens, whichever version sealed it.
        let held = [row(1, v1), row(2, v2)];
        let unwrap = unwrap_newest_first(&held);
        assert!(format::open_pack(&old.bytes, &old.id, &unwrap).is_ok());
        assert!(format::open_pack(&new.bytes, &new.id, &unwrap).is_ok());

        // Only the newer version held: the older pack is refused with a clean error, not a panic.
        let newest_only = [row(2, v2)];
        let unwrap = unwrap_newest_first(&newest_only);
        assert!(format::open_pack(&old.bytes, &old.id, &unwrap).is_err());
        assert!(format::open_pack(&new.bytes, &new.id, &unwrap).is_ok());

        // Wrong keys and no keys all fail cleanly.
        let wrong_keys = [row(1, wrong), row(2, wrong)];
        let unwrap = unwrap_newest_first(&wrong_keys);
        assert!(format::open_pack(&old.bytes, &old.id, &unwrap).is_err());
        assert!(format::open_pack(&new.bytes, &new.id, &unwrap).is_err());
        let none: [BackupKey; 0] = [];
        let unwrap = unwrap_newest_first(&none);
        let Err(err) = format::open_pack(&old.bytes, &old.id, &unwrap) else {
            panic!("a pack opened with no matching key");
        };
        assert!(err.to_string().contains("could not be opened"));
    }

    #[test]
    fn most_source_files_gone_still_makes_a_snapshot() {
        let dir = tempfile::tempdir().unwrap();
        let db = setup(dir.path());
        let src = source(dir.path());
        let store = MemoryStore::new();
        for i in 0..18 {
            std::fs::write(src.join(format!("extra-{i}")), b"x").unwrap();
        }
        let first = run_with_root(&db, "p6", &src, &store, true, 100).unwrap();
        assert_eq!(first.problem, None);

        std::fs::remove_file(src.join("a.bin")).unwrap();
        std::fs::remove_file(src.join("b.bin")).unwrap();
        for i in 0..18 {
            std::fs::remove_file(src.join(format!("extra-{i}"))).unwrap();
        }
        let out = run_with_root(&db, "p6", &src, &store, false, 200).unwrap();
        assert_eq!(out.problem, None);
        assert!(out.snapshot_id.is_some());
        assert_eq!(store.list_records("snapshots").unwrap().len(), 2);
        let open_runs: i64 = lock(&db)
            .query_row(
                "SELECT COUNT(*) FROM offsite_runs WHERE ended_at = 0",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(open_runs, 0);
    }

    #[test]
    fn a_missing_folder_leaves_existing_snapshots_untouched() {
        let dir = tempfile::tempdir().unwrap();
        let db = setup(dir.path());
        let src = source(dir.path());
        let store = MemoryStore::new();
        let first = run_with_root(&db, "p8", &src, &store, true, 100).unwrap();
        let first = first.snapshot_id.unwrap();

        let missing = src.with_extension("missing");
        std::fs::rename(&src, &missing).unwrap();
        let held = run_with_root(&db, "p8", &src, &store, false, 300).unwrap();
        assert!(held.problem.is_some());
        assert_eq!(held.snapshot_id, None);
        assert_eq!(
            db::get_protection(&lock(&db), "p8").unwrap().unwrap().state,
            db::PROTECTION_SOURCE_GONE
        );
        assert!(store.get_record("snapshots", &first).unwrap().is_some());

        std::fs::rename(&missing, &src).unwrap();
        let resumed = run_with_root(&db, "p8", &src, &store, false, 400).unwrap();
        assert_eq!(resumed.problem, None);
        assert_eq!(
            db::get_protection(&lock(&db), "p8").unwrap().unwrap().state,
            db::PROTECTION_ACTIVE
        );
        assert!(store.get_record("snapshots", &first).unwrap().is_some());
    }

    #[test]
    fn an_unreadable_last_copy_holds_the_run() {
        let dir = tempfile::tempdir().unwrap();
        let db = setup(dir.path());
        let src = source(dir.path());
        let store = MemoryStore::new();
        run_with_root(&db, "p7", &src, &store, true, 100).unwrap();

        lock(&db)
            .execute(
                "UPDATE offsite_snapshots SET record = x'00' WHERE protection_id = 'p7'",
                [],
            )
            .unwrap();
        let held = run_with_root(&db, "p7", &src, &store, true, 200).unwrap();
        assert_eq!(held.problem.as_deref(), Some(CHECK_FAILED));
        assert_eq!(held.snapshot_id, None);
    }

    #[test]
    fn a_run_without_an_identity_refuses_and_mints_none() {
        let dir = tempfile::tempdir().unwrap();
        let db = setup(dir.path());
        let src = source(dir.path());
        let store = MemoryStore::new();
        lock(&db).execute("DELETE FROM offsite_identity", []).unwrap();

        let out = run_with_root(&db, "p1", &src, &store, true, 100).unwrap();
        assert_eq!(
            out.problem.as_deref(),
            Some("Luna's offsite identity is missing. Try again.")
        );
        assert_eq!(out.snapshot_id, None);
        assert!(identity::load(&lock(&db)).unwrap().is_none());
        assert!(store.list_records("snapshots").unwrap().is_empty());
    }

    #[test]
    fn run_waits_until_an_admin_has_a_recovery_phrase() {
        let dir = tempfile::tempdir().unwrap();
        let db = setup(dir.path());
        let src = source(dir.path());
        let store = MemoryStore::new();
        db::delete_user_keys(&lock(&db), "owner").unwrap();

        let held = run_with_root(&db, "p8", &src, &store, true, 100).unwrap();
        assert_eq!(held.problem.as_deref(), Some(NO_ADMIN_PHRASE));
        assert_eq!(held.snapshot_id, None);
        assert!(store.list_records("snapshots").unwrap().is_empty());
        assert!(store.list_records("keys").unwrap().is_empty());

        let keys = crypto::derive(&[8u8; 32], "luna-test");
        db::set_user_keys(
            &lock(&db),
            &db::UserKeys {
                user_id: "owner".into(),
                seal_public: keys.seal_public.to_vec(),
                auth_public: keys.auth_public.to_vec(),
                self_sealed: vec![3; 48],
                phrase_set_at: 2,
                last_checked_at: 0,
                phrase_words: 0,
            },
        )
        .unwrap();
        let done = run_with_root(&db, "p8", &src, &store, true, 200).unwrap();
        assert_eq!(done.problem, None);
        assert!(done.snapshot_id.is_some());
    }

    #[test]
    fn first_run_uploads_everything_then_second_run_reuses_chunks() {
        let dir = tempfile::tempdir().unwrap();
        let db = setup(dir.path());
        let src = source(dir.path());
        let store = MemoryStore::new();

        let first = run_with_root(&db, "p1", &src, &store, true, 100).unwrap();
        assert_eq!(first.problem, None);
        assert!(first.snapshot_id.is_some());
        assert_eq!(first.files, 2);
        assert!(first.uploaded_bytes >= 5 << 20);

        let second = run_with_root(&db, "p1", &src, &store, true, 200).unwrap();
        assert_eq!(second.problem, None);
        assert!(second.reused_chunks > 0);
        assert!(second.uploaded_bytes < first.uploaded_bytes / 10);
    }

    /// Puts a committed snapshot's record back in the outbox, as a crash before publishing leaves it.
    fn queue_again(db: &crate::Db, snapshot_id: &str, record: &[u8]) {
        let mut conn = lock(db);
        let tx = conn.transaction().unwrap();
        db::insert_outbox_in(
            &tx,
            snapshot_id,
            "p9",
            "",
            "snapshots",
            snapshot_id,
            record,
            100,
        )
        .unwrap();
        tx.commit().unwrap();
    }

    #[test]
    fn a_crash_before_publishing_is_repaired_by_the_next_publish() {
        let dir = tempfile::tempdir().unwrap();
        let db = setup(dir.path());
        let src = source(dir.path());
        let store = MemoryStore::new();
        let done = run_with_root(&db, "p9", &src, &store, true, 100).unwrap();
        let snapshot_id = done.snapshot_id.clone().unwrap();
        assert!(db::pending_outbox(&lock(&db)).unwrap().is_empty());

        // The crash happened after the local commit: offsite never got the record.
        let record = store
            .get_record("snapshots", &snapshot_id)
            .unwrap()
            .unwrap();
        store.delete_record("snapshots", &snapshot_id).unwrap();
        queue_again(&db, &snapshot_id, &record);
        assert_eq!(db::pending_outbox(&lock(&db)).unwrap().len(), 1);
        assert_eq!(store.get_record("snapshots", &snapshot_id).unwrap(), None);

        assert_eq!(publish_outbox(&db, &store).unwrap(), 1);
        assert_eq!(
            store.get_record("snapshots", &snapshot_id).unwrap(),
            Some(record)
        );
        assert!(db::pending_outbox(&lock(&db)).unwrap().is_empty());
        assert_eq!(publish_outbox(&db, &store).unwrap(), 0);
    }

    #[test]
    fn a_lost_acknowledgement_resends_the_same_record_harmlessly() {
        let dir = tempfile::tempdir().unwrap();
        let db = setup(dir.path());
        let src = source(dir.path());
        let store = MemoryStore::new();
        let done = run_with_root(&db, "p9", &src, &store, true, 100).unwrap();
        let snapshot_id = done.snapshot_id.clone().unwrap();
        let record = store
            .get_record("snapshots", &snapshot_id)
            .unwrap()
            .unwrap();

        // The record reached offsite, but the clear after the acknowledgement never ran.
        queue_again(&db, &snapshot_id, &record);
        assert_eq!(publish_outbox(&db, &store).unwrap(), 1);
        assert!(db::pending_outbox(&lock(&db)).unwrap().is_empty());
        assert_eq!(
            store.get_record("snapshots", &snapshot_id).unwrap(),
            Some(record)
        );
        assert_eq!(store.list_records("snapshots").unwrap().len(), 1);
    }

    /// The tree a run committed, read back from the store.
    fn committed_tree(db: &crate::Db, store: &MemoryStore, pid: &str, snapshot_id: &str) -> Tree {
        let conn = lock(db);
        let identity = identity::load(&conn).unwrap().unwrap();
        let bytes = store.get_record("snapshots", snapshot_id).unwrap().unwrap();
        let record = format::SignedRecord::from_bytes(&bytes)
            .unwrap()
            .verify(&identity.public())
            .unwrap();
        let key = db::list_backup_keys(&conn, pid)
            .unwrap()
            .into_iter()
            .find(|k| k.version as u32 == record.key_version)
            .unwrap();
        let tree_key: [u8; 32] = key.key.as_slice().try_into().unwrap();
        read_tree(store, &record, &tree_key).unwrap()
    }

    fn chunks_of(tree: &Tree, path: &str) -> Vec<ChunkRef> {
        tree.entries
            .iter()
            .find(|e| e.path == path)
            .unwrap()
            .chunks
            .clone()
    }

    /// Same size and mtime, different bytes: only reading the file would notice.
    fn rewrite_keeping_size_and_mtime(path: &Path) {
        let mtime = std::fs::metadata(path).unwrap().modified().unwrap();
        let len = std::fs::metadata(path).unwrap().len() as usize;
        std::fs::write(path, random_vec(len)).unwrap();
        File::options()
            .write(true)
            .open(path)
            .unwrap()
            .set_modified(mtime)
            .unwrap();
    }

    #[test]
    fn a_scheduled_run_with_no_changes_makes_no_snapshot() {
        let dir = tempfile::tempdir().unwrap();
        let db = setup(dir.path());
        let src = source(dir.path());
        let store = MemoryStore::new();
        let first = run_with_root(&db, "p6", &src, &store, true, 100).unwrap();
        assert!(first.snapshot_id.is_some());

        let second = run_with_root(&db, "p6", &src, &store, false, 200).unwrap();
        assert_eq!(second.problem, None);
        assert_eq!(second.snapshot_id, None);
        assert_eq!(second.uploaded_bytes, 0);
        assert_eq!(second.files, 2);
        assert_eq!(store.list_records("snapshots").unwrap().len(), 1);
        let open_runs: i64 = lock(&db)
            .query_row(
                "SELECT COUNT(*) FROM offsite_runs WHERE ended_at = 0",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(open_runs, 0);
    }

    #[test]
    fn a_scheduled_run_writes_again_a_chunk_whose_stored_copy_is_gone() {
        let dir = tempfile::tempdir().unwrap();
        let db = setup(dir.path());
        let src = source(dir.path());
        let store = MemoryStore::new();
        let first = run_with_root(&db, "p6", &src, &store, true, 100).unwrap();
        let t1 = committed_tree(&db, &store, "p6", first.snapshot_id.as_deref().unwrap());
        let lost = chunks_of(&t1, "a.bin")[0].id;
        lock(&db)
            .execute("DELETE FROM offsite_chunks WHERE chunk_id = ?1", [&lost[..]])
            .unwrap();

        let second = run_with_root(&db, "p6", &src, &store, false, 200).unwrap();
        assert_eq!(second.problem, None);
        assert!(second.snapshot_id.is_some());
    }

    #[test]
    fn a_manual_run_with_no_changes_still_makes_a_snapshot() {
        let dir = tempfile::tempdir().unwrap();
        let db = setup(dir.path());
        let src = source(dir.path());
        let store = MemoryStore::new();
        let first = run_with_root(&db, "p6", &src, &store, true, 100).unwrap();

        let second = run_with_root(&db, "p6", &src, &store, true, 200).unwrap();
        assert_eq!(second.problem, None);
        assert!(second.snapshot_id.is_some());
        assert_eq!(store.list_records("snapshots").unwrap().len(), 2);
        // Only the new snapshot's tree was uploaded: every file chunk was already stored.
        assert!(second.reused_chunks > 0);
        assert!(second.uploaded_bytes < first.uploaded_bytes / 10);
    }

    #[test]
    fn a_scheduled_run_ignores_a_touched_file_whose_content_is_the_same() {
        let dir = tempfile::tempdir().unwrap();
        let db = setup(dir.path());
        let src = source(dir.path());
        let store = MemoryStore::new();
        run_with_root(&db, "p6", &src, &store, true, 100).unwrap();
        let later = std::time::SystemTime::now() + std::time::Duration::from_secs(3600);
        File::options()
            .write(true)
            .open(src.join("a.bin"))
            .unwrap()
            .set_modified(later)
            .unwrap();

        let second = run_with_root(&db, "p6", &src, &store, false, 200).unwrap();
        assert_eq!(second.snapshot_id, None);
    }

    #[test]
    fn a_rewrite_keeping_size_and_mtime_is_read_and_snapshotted() {
        let dir = tempfile::tempdir().unwrap();
        let db = setup(dir.path());
        let src = source(dir.path());
        let store = MemoryStore::new();
        let first = run_with_root(&db, "p6", &src, &store, true, 100).unwrap();
        rewrite_keeping_size_and_mtime(&src.join("a.bin"));

        let second = run_with_root(&db, "p6", &src, &store, false, 200).unwrap();
        assert_eq!(second.problem, None);
        let second_id = second.snapshot_id.expect("a changed file makes a snapshot");
        let t1 = committed_tree(&db, &store, "p6", first.snapshot_id.as_deref().unwrap());
        let t2 = committed_tree(&db, &store, "p6", &second_id);
        assert_ne!(chunks_of(&t1, "a.bin"), chunks_of(&t2, "a.bin"));
        assert_eq!(chunks_of(&t1, "b.bin"), chunks_of(&t2, "b.bin"));
    }

    #[test]
    fn stored_pack_sizes_are_recorded() {
        let dir = tempfile::tempdir().unwrap();
        let db = setup(dir.path());
        let src = source(dir.path());
        let store = MemoryStore::new();
        let first = run_with_root(&db, "p3", &src, &store, true, 100).unwrap();
        assert_eq!(first.problem, None);

        let conn = lock(&db);
        let zero_sized: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM offsite_packs WHERE state = 'live' AND size = 0",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(zero_sized, 0, "every live pack records its byte size");
        assert!(crate::backup::offsite::ops::size(&conn, "p3") >= 5 << 20);
    }

    #[test]
    fn modified_file_uploads_only_changed_chunks() {
        let dir = tempfile::tempdir().unwrap();
        let db = setup(dir.path());
        let src = source(dir.path());
        let store = MemoryStore::new();
        let first = run_with_root(&db, "p2", &src, &store, true, 100).unwrap();

        let mut data = std::fs::read(src.join("a.bin")).unwrap();
        data[100] ^= 0xff;
        std::fs::write(src.join("a.bin"), data).unwrap();
        let second = run_with_root(&db, "p2", &src, &store, true, 200).unwrap();

        assert_eq!(second.problem, None);
        assert!(second.reused_chunks > 0);
        assert!(second.uploaded_bytes < first.uploaded_bytes);
    }

    #[test]
    fn full_store_sets_problem_and_commits_no_snapshot() {
        let dir = tempfile::tempdir().unwrap();
        let db = setup(dir.path());
        let src = source(dir.path());
        let store = MemoryStore::with_quota(1024);

        let out = run_with_root(&db, "p7", &src, &store, true, 100).unwrap();
        assert_eq!(
            out.problem.as_deref(),
            Some(
                "Offsite storage is full. Delete an offsite backup you no longer need or ask Luna Connect support to raise the limit."
            )
        );
        assert_eq!(out.snapshot_id, None);
        assert!(store.list_records("snapshots").unwrap().is_empty());
    }

    #[test]
    fn tree_reads_back_from_the_record_alone() {
        let dir = tempfile::tempdir().unwrap();
        let db = setup(dir.path());
        let src = source(dir.path());
        let store = MemoryStore::new();
        let out = run_with_root(&db, "p5", &src, &store, true, 100).unwrap();
        assert_eq!(out.problem, None);
        let snapshot_id = out.snapshot_id.unwrap();

        let conn = lock(&db);
        let identity = identity::load(&conn).unwrap().unwrap();
        let bytes = store
            .get_record("snapshots", &snapshot_id)
            .unwrap()
            .unwrap();
        let record = format::SignedRecord::from_bytes(&bytes)
            .unwrap()
            .verify(&identity.public())
            .unwrap();
        let backup_key = db::latest_backup_key(&conn, "p5").unwrap().unwrap();
        let tree_key: [u8; 32] = backup_key.key.as_slice().try_into().unwrap();

        let tree = read_tree(&store, &record, &tree_key).unwrap();
        let mut paths: Vec<&str> = tree.entries.iter().map(|e| e.path.as_str()).collect();
        paths.sort();
        assert_eq!(paths, ["a.bin", "b.bin"]);
        let recorded: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM offsite_chunks WHERE chunk_id = ?1",
                [&record.tree_hash[..]],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(recorded, 1);
    }

    #[test]
    fn tree_records_where_each_chunk_is_stored() {
        let dir = tempfile::tempdir().unwrap();
        let db = setup(dir.path());
        let src = source(dir.path());
        let store = MemoryStore::new();
        let out = run_with_root(&db, "p8", &src, &store, true, 100).unwrap();
        let snapshot_id = out.snapshot_id.unwrap();

        let conn = lock(&db);
        let identity = identity::load(&conn).unwrap().unwrap();
        let bytes = store
            .get_record("snapshots", &snapshot_id)
            .unwrap()
            .unwrap();
        let record = format::SignedRecord::from_bytes(&bytes)
            .unwrap()
            .verify(&identity.public())
            .unwrap();
        let backup_key = db::latest_backup_key(&conn, "p8").unwrap().unwrap();
        let tree_key: [u8; 32] = backup_key.key.as_slice().try_into().unwrap();
        let tree = read_tree(&store, &record, &tree_key).unwrap();

        let mut checked = 0;
        for entry in &tree.entries {
            assert!(!entry.chunks.is_empty());
            for chunk in &entry.chunks {
                let (pack_id, offset, len): (String, i64, i64) = conn
                    .query_row(
                        "SELECT pack_id, offset, len FROM offsite_chunks WHERE chunk_id = ?1",
                        [&chunk.id[..]],
                        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                    )
                    .unwrap();
                assert_eq!(hex(&chunk.pack), pack_id);
                assert_eq!(chunk.offset as i64, offset);
                assert_eq!(i64::from(chunk.len), len);
                checked += 1;
            }
        }
        assert!(checked > 0);
    }

    #[test]
    fn snapshot_meta_names_the_backup_and_who_started_it() {
        let dir = tempfile::tempdir().unwrap();
        let db = setup(dir.path());
        let src = source(dir.path());
        let store = MemoryStore::new();
        let out = run_with_root(&db, "p8", &src, &store, true, 100).unwrap();
        assert_eq!(out.problem, None);
        let snapshot_id = out.snapshot_id.unwrap();

        let conn = lock(&db);
        let bytes = store
            .get_record("snapshots", &snapshot_id)
            .unwrap()
            .unwrap();
        let record = format::SignedRecord::from_bytes(&bytes).unwrap();
        let identity = identity::load(&conn).unwrap().unwrap();
        let record = record.verify(&identity.public()).unwrap();
        let key = db::latest_backup_key(&conn, "p8").unwrap().unwrap();
        let key_bytes: [u8; 32] = key.key.as_slice().try_into().unwrap();
        let meta = format::decrypt_meta(&record.meta, &key_bytes).unwrap();
        let row = db::get_protection(&conn, "p8").unwrap().unwrap();
        // The protection was created by "owner" (see `setup`), not by the run's trigger "user-7".
        assert_eq!(meta.started_by, "owner");
        assert_eq!(meta.started_by_name, "Owner");
        assert_eq!(meta.source_drive, row.source_drive);
        assert_eq!(meta.source_path, row.source_path);
        assert_eq!(meta.name, row.source_path.rsplit('/').next().unwrap());
    }

    #[test]
    fn snapshot_record_verifies_and_chunk_ids_stay_out_of_packs() {
        let dir = tempfile::tempdir().unwrap();
        let db = setup(dir.path());
        let src = source(dir.path());
        let store = MemoryStore::new();
        let out = run_with_root(&db, "p4", &src, &store, true, 100).unwrap();
        let snapshot_id = out.snapshot_id.unwrap();

        let conn = lock(&db);
        let identity = identity::load(&conn).unwrap().unwrap();
        let bytes = store
            .get_record("snapshots", &snapshot_id)
            .unwrap()
            .unwrap();
        let record = format::SignedRecord::from_bytes(&bytes).unwrap();
        assert!(record.verify(&identity.public()).is_ok());

        let key = db::latest_backup_key(&conn, "p4").unwrap().unwrap();
        let dedup: [u8; 32] = key.dedup_key.as_slice().try_into().unwrap();
        let mut chunk_ids = Vec::new();
        let mut file = File::open(src.join("b.bin")).unwrap();
        format::chunks(&mut file, |plain| {
            chunk_ids.push(crypto::chunk_id(&dedup, plain));
            Ok(())
        })
        .unwrap();
        assert!(!chunk_ids.is_empty());

        let mut stmt = conn.prepare("SELECT id FROM offsite_packs").unwrap();
        let pack_ids: Vec<String> = stmt
            .query_map([], |r| r.get(0))
            .unwrap()
            .map(|r| r.unwrap())
            .collect();
        assert!(!pack_ids.is_empty());
        for pack_id in pack_ids {
            let id: [u8; 32] = (0..32)
                .map(|i| u8::from_str_radix(&pack_id[2 * i..2 * i + 2], 16).unwrap())
                .collect::<Vec<u8>>()
                .try_into()
                .unwrap();
            let pack = store.get_pack(&id).unwrap();
            for chunk_id in &chunk_ids {
                assert!(!pack.windows(32).any(|w| w == chunk_id));
            }
        }
    }

    #[test]
    fn shared_sealer_names_snapshots_records() {
        let sealer = SharedSealer {
            key_bytes: [7u8; 32],
        };
        let record = SnapshotRecord {
            luna_id: "luna-1".into(),
            protection_id: "p1".into(),
            snapshot_id: "snap-1".into(),
            created_at: 1,
            key_version: 1,
            tree_pack_id: [1u8; 32],
            tree_hash: [2u8; 32],
            meta: Vec::new(),
        };
        let (kind, name, bytes) = sealer.finish_record(record, &Signer::from_seed([3u8; 32]));
        assert_eq!(kind, "snapshots");
        assert_eq!(name, "snap-1");
        assert!(!bytes.is_empty());
    }
}
