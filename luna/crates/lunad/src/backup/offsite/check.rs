//! Offsite backup check: confirms a protection's offsite backup is still complete and readable.
//!
//! Each snapshot record is verified against Luna's signing key, and its tree pack is
//! downloaded and opened. Sampled packs are downloaded and opened (hash and decrypt).
//! Store calls never run while the database lock is held.

use std::collections::{BTreeSet, HashMap, HashSet};

use anyhow::{Result, anyhow};
use rand_core::{OsRng, RngCore};
use rusqlite::{Connection, params};

use super::crypto::{SealPublic, SigPublic};
use super::format::{self, ChunkRef, OpenedPack, SignedRecord, SnapshotRecord};
use super::identity;
use super::keys::{self, Recipients};
use super::run;
use super::store::{OffsiteStore, StoreError};
use crate::db::{self, BackupKey, SnapshotInsert};

/// What a check found. An empty list means nothing was found wrong with that kind of piece.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct CheckReport {
    pub snapshots_checked: u32,
    pub packs_checked: u32,
    /// Packs the store does not have, or packs a snapshot needs that it does not list.
    pub missing_packs: Vec<String>,
    /// Packs the store has, but that fail the hash check or cannot be decrypted.
    pub damaged_packs: Vec<String>,
    /// Snapshot records that are missing, fail the signature check, or do not match the database.
    pub bad_records: Vec<String>,
    /// One plain sentence summarising the most serious finding, or `None` when all good.
    pub problem: Option<String>,
}

/// Which packs to download and open.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Sample {
    All,
    /// This many packs, picked at random.
    Random(u32),
}

/// What the check needs from the database, read in one short lock.
struct Plan {
    public: SigPublic,
    keys: Vec<BackupKey>,
    snapshots: Vec<SnapshotInsert>,
    /// Snapshot id -> the pack ids listed for it.
    listed: HashMap<String, HashSet<String>>,
    /// The Luna id this identity signs records for.
    luna_id: String,
    /// The identity itself, for republishing key copies and recipient lists.
    identity: identity::Identity,
    /// Each backup version with the reader list saved for it.
    readers: Vec<(BackupKey, Recipients)>,
    /// Sealing public keys of every user with a phrase, by user id.
    seal_publics: HashMap<String, SealPublic>,
    /// Each user's self-sealed signing key copy, by user id.
    self_records: Vec<(String, Vec<u8>)>,
}

pub fn check(
    db: &crate::Db,
    protection_id: &str,
    store: &dyn OffsiteStore,
    sample: Sample,
    now: i64,
) -> Result<CheckReport> {
    let plan = {
        let conn = db.lock().unwrap_or_else(|p| p.into_inner());
        read_plan(&conn, protection_id)?
    };

    let mut report = CheckReport::default();
    let mut examined: HashSet<String> = HashSet::new();
    let unwrap = unwrap_with(&plan.keys);

    // Key copies, recipient lists and self records must be in Connect, or the browser cannot unlock.
    reconcile_envelopes(&plan, store, protection_id)?;

    // Every snapshot: verify its record, then open its tree pack.
    for snap in &plan.snapshots {
        let Some(record) = load_record(store, snap, protection_id, &plan.public, &plan.luna_id)?
        else {
            report.bad_records.push(snap.id.clone());
            continue;
        };
        report.snapshots_checked += 1;
        let Some(listed) = plan.listed.get(&snap.id) else {
            report.bad_records.push(snap.id.clone());
            continue;
        };
        if !listed.contains(&snap.tree_pack_id) {
            report.bad_records.push(snap.id.clone());
            continue;
        }
        let Some(key) = plan
            .keys
            .iter()
            .find(|k| k.version == i64::from(record.key_version))
        else {
            return Err(anyhow!(
                "The backup key for this offsite backup is missing from this Luna's database."
            ));
        };
        let key: [u8; 32] = key
            .key
            .as_slice()
            .try_into()
            .map_err(|_| anyhow!("The backup key for this offsite backup is damaged."))?;
        if examine_pack(
            store,
            &snap.tree_pack_id,
            &unwrap,
            &mut report,
            &mut examined,
        )?
        .is_none()
        {
            continue;
        }
        // The tree chunk is found by the record's `tree_hash`, so no pack chunk listing is needed.
        let Ok(tree) = run::read_tree(store, &record, &key) else {
            report.bad_records.push(snap.id.clone());
            continue;
        };
        let tree_chunks: Vec<ChunkRef> = tree
            .entries
            .iter()
            .flat_map(|e| e.chunks.iter().cloned())
            .collect();
        for pack in unlisted_packs(&tree_chunks, listed) {
            if !report.missing_packs.contains(&pack) {
                report.missing_packs.push(pack);
            }
        }
    }

    // The other packs of this protection: sample them and open each one.
    let rest: BTreeSet<String> = plan
        .listed
        .values()
        .flatten()
        .filter(|p| !examined.contains(*p))
        .cloned()
        .collect();
    for pack_id in sample_packs(rest.into_iter().collect(), sample) {
        examine_pack(store, &pack_id, &unwrap, &mut report, &mut examined)?;
    }

    report.problem = summarise(&report);
    {
        let conn = db.lock().unwrap_or_else(|p| p.into_inner());
        db::set_meta(
            &conn,
            &format!("offsite_checked:{protection_id}"),
            &now.to_string(),
        )?;
    }
    Ok(report)
}

fn read_plan(conn: &Connection, protection_id: &str) -> Result<Plan> {
    let identity =
        identity::load(conn)?.ok_or_else(|| anyhow!("Luna's offsite identity is missing."))?;
    let snapshots = db::list_offsite_snapshots(conn, protection_id)?;
    let keys = db::list_backup_keys(conn, protection_id)?;

    let mut listed: HashMap<String, HashSet<String>> = HashMap::new();
    let mut stmt = conn.prepare(
        "SELECT p.snapshot_id, p.pack_id FROM offsite_snapshot_packs p
         JOIN offsite_snapshots s ON s.id = p.snapshot_id
         WHERE s.protection_id = ?1",
    )?;
    let rows = stmt.query_map(params![protection_id], |r| {
        Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
    })?;
    for row in rows {
        let (snap, pack) = row?;
        listed.entry(snap).or_default().insert(pack);
    }

    let mut readers = Vec::new();
    for key in &keys {
        if let Some(saved) = keys::expected_readers(conn, protection_id, key.version)? {
            readers.push((key.clone(), saved));
        }
    }
    let mut seal_publics = HashMap::new();
    let mut self_records = Vec::new();
    for user in db::list_user_keys(conn)? {
        if let Ok(public) = SealPublic::try_from(user.seal_public.as_slice()) {
            seal_publics.insert(user.user_id.clone(), public);
        }
        self_records.push((user.user_id, user.self_sealed));
    }

    Ok(Plan {
        public: identity.public(),
        keys,
        snapshots,
        listed,
        luna_id: identity.luna_id().to_string(),
        identity,
        readers,
        seal_publics,
        self_records,
    })
}

/// Make sure Connect holds what a browser needs to unlock this backup: a signed recipient list
/// and a Luna-signed key copy for every reader of each version, and each user's self record.
/// Anything missing or not matching is republished from this Luna's database.
/// A record Connect does not have comes back as `None`, not as an error.
fn fetch(store: &dyn OffsiteStore, kind: &str, name: &str) -> Result<Option<Vec<u8>>> {
    match store.get_record(kind, name) {
        Ok(found) => Ok(found),
        Err(StoreError::NotFound) => Ok(None),
        Err(e) => Err(anyhow!("{e}")),
    }
}

fn reconcile_envelopes(plan: &Plan, store: &dyn OffsiteStore, protection_id: &str) -> Result<()> {
    let signer = plan.identity.signer();
    for (key, readers) in &plan.readers {
        let version = key.version;
        let listed_ok = match fetch(
            store,
            "recipients",
            &keys::recipients_record_name(protection_id, version),
        )? {
            Some(bytes) => {
                keys::verify_recipients(&bytes, &plan.public, &plan.luna_id, protection_id, version)
                    .is_some_and(|users| Recipients::new(users) == *readers)
            }
            None => false,
        };
        let mut copies_ok = true;
        for user in &readers.users {
            let name = keys::key_record_name(protection_id, version, user);
            let signed = fetch(store, "keys", &name)?.is_some_and(|bytes| {
                keys::key_copy_signed(
                    &bytes,
                    &plan.public,
                    &plan.luna_id,
                    protection_id,
                    version,
                    user,
                )
            });
            copies_ok &= signed;
        }
        if !listed_ok || !copies_ok {
            keys::publish_key(
                store,
                signer,
                &plan.luna_id,
                protection_id,
                key,
                readers,
                |user| plan.seal_publics.get(user).copied(),
            )?;
        }
    }
    for (user, self_sealed) in &plan.self_records {
        let name = keys::user_record_part(user);
        if fetch(store, "self", &name)?.as_deref() != Some(self_sealed.as_slice()) {
            store.put_record("self", &name, self_sealed)?;
        }
    }
    Ok(())
}

/// Fetch a snapshot record and verify it. `None` means the record is missing, fails the
/// signature check, or does not match what the database says about the snapshot.
fn load_record(
    store: &dyn OffsiteStore,
    snap: &SnapshotInsert,
    protection_id: &str,
    public: &SigPublic,
    luna_id: &str,
) -> Result<Option<SnapshotRecord>> {
    let bytes = match store.get_record("snapshots", &snap.id) {
        Ok(Some(bytes)) => bytes,
        Ok(None) | Err(StoreError::NotFound) => return Ok(None),
        Err(e) => return Err(anyhow!("{e}")),
    };
    let Ok(signed) = SignedRecord::from_bytes(&bytes) else {
        return Ok(None);
    };
    let Ok(record) = signed.verify(public) else {
        return Ok(None);
    };
    let matches_db = record.snapshot_id == snap.id
        && record.protection_id == protection_id
        && record.luna_id == luna_id
        && i64::from(record.key_version) == snap.key_version
        && hex(&record.tree_pack_id) == snap.tree_pack_id;
    Ok(matches_db.then_some(record))
}

/// Download and open one pack, recording the outcome. `None` when the pack was not usable.
fn examine_pack(
    store: &dyn OffsiteStore,
    pack_id: &str,
    unwrap: &dyn Fn(&[u8]) -> Result<[u8; 32]>,
    report: &mut CheckReport,
    examined: &mut HashSet<String>,
) -> Result<Option<OpenedPack>> {
    examined.insert(pack_id.to_string());
    report.packs_checked += 1;
    let Some(id) = parse_id(pack_id) else {
        report.damaged_packs.push(pack_id.to_string());
        return Ok(None);
    };
    match store.get_pack(&id) {
        Err(StoreError::NotFound) => {
            report.missing_packs.push(pack_id.to_string());
            Ok(None)
        }
        Err(e) => Err(anyhow!("{e}")),
        Ok(bytes) => match format::open_pack(&bytes, &id, unwrap) {
            Ok(pack) => Ok(Some(pack)),
            Err(_) => {
                report.damaged_packs.push(pack_id.to_string());
                Ok(None)
            }
        },
    }
}

/// Unwrap a pack's key with any of the protection's backup keys, newest version first.
fn unwrap_with(keys: &[BackupKey]) -> impl Fn(&[u8]) -> Result<[u8; 32]> + '_ {
    run::unwrap_newest_first(keys)
}

/// The packs a tree names for its chunks that the snapshot does not list.
fn unlisted_packs(chunks: &[ChunkRef], listed: &HashSet<String>) -> BTreeSet<String> {
    chunks
        .iter()
        .map(|c| hex(&c.pack))
        .filter(|pack| !listed.contains(pack))
        .collect()
}

fn sample_packs(mut ids: Vec<String>, sample: Sample) -> Vec<String> {
    match sample {
        Sample::All => ids,
        Sample::Random(n) => {
            // Fisher-Yates shuffle with the OS random number generator, then keep the first n.
            for i in (1..ids.len()).rev() {
                let j = (OsRng.next_u64() % (i as u64 + 1)) as usize;
                ids.swap(i, j);
            }
            ids.truncate(n as usize);
            ids
        }
    }
}

fn summarise(r: &CheckReport) -> Option<String> {
    if !r.bad_records.is_empty() {
        return Some(
            "A record of this offsite backup is missing or damaged. Contact your Admin.".into(),
        );
    }
    if !r.missing_packs.is_empty() {
        let n = r.missing_packs.len();
        let verb = if n == 1 { "is" } else { "are" };
        return Some(format!(
            "{} of this offsite backup {verb} missing from Luna Connect.",
            pieces(n)
        ));
    }
    if !r.damaged_packs.is_empty() {
        let n = r.damaged_packs.len();
        let verb = if n == 1 { "is" } else { "are" };
        return Some(format!(
            "{} of this offsite backup {verb} damaged. Contact your Admin.",
            pieces(n)
        ));
    }
    None
}

fn pieces(n: usize) -> String {
    if n == 1 {
        "1 piece".into()
    } else {
        format!("{n} pieces")
    }
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn parse_id(s: &str) -> Option<[u8; 32]> {
    if s.len() != 64 {
        return None;
    }
    let mut out = [0u8; 32];
    for (i, byte) in out.iter_mut().enumerate() {
        *byte = u8::from_str_radix(s.get(i * 2..i * 2 + 2)?, 16).ok()?;
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::backup::offsite::crypto::{self, Signer};
    use crate::backup::offsite::format::{PackBuilder, Tree, TreeEntry};
    use crate::backup::offsite::identity;
    use crate::backup::offsite::store::MemoryStore;

    const AAD: &[u8] = b"luna-pack-key-wrap-v1";

    /// A store that flips one byte of one pack on the way out.
    struct CorruptStore {
        inner: MemoryStore,
        target: [u8; 32],
    }

    impl OffsiteStore for CorruptStore {
        fn device_binding(&self) -> Option<String> {
            Some("memory".into())
        }
        fn put_pack(
            &self,
            id: &[u8; 32],
            scope: Option<&str>,
            bytes: &[u8],
        ) -> Result<(), StoreError> {
            self.inner.put_pack(id, scope, bytes)
        }
        fn get_pack(&self, id: &[u8; 32]) -> Result<Vec<u8>, StoreError> {
            let mut bytes = self.inner.get_pack(id)?;
            if *id == self.target {
                bytes[10] ^= 1;
            }
            Ok(bytes)
        }
        fn delete_pack(&self, id: &[u8; 32]) -> Result<(), StoreError> {
            self.inner.delete_pack(id)
        }
        fn put_record(&self, kind: &str, name: &str, bytes: &[u8]) -> Result<(), StoreError> {
            self.inner.put_record(kind, name, bytes)
        }
        fn get_record(&self, kind: &str, name: &str) -> Result<Option<Vec<u8>>, StoreError> {
            self.inner.get_record(kind, name)
        }
        fn delete_record(&self, kind: &str, name: &str) -> Result<(), StoreError> {
            self.inner.delete_record(kind, name)
        }
        fn list_records(&self, kind: &str) -> Result<Vec<String>, StoreError> {
            self.inner.list_records(kind)
        }
        fn list_record_page(
            &self,
            kind: &str,
            after: Option<&str>,
            limit: usize,
        ) -> Result<crate::backup::offsite::store::RecordPage, StoreError> {
            self.inner.list_record_page(kind, after, limit)
        }
        fn usage(&self) -> Result<crate::backup::offsite::store::Usage, StoreError> {
            self.inner.usage()
        }
    }

    fn setup(dir: &std::path::Path, now: i64) -> crate::Db {
        let conn = db::open(&dir.join("luna.db")).unwrap();
        db::insert_user(&conn, "owner", "owner", "Owner", "x", "admin").unwrap();
        db::insert_protection(
            &conn,
            &db::NewProtection {
                id: "p1",
                kind: "folder",
                source_drive: "drive-src",
                source_path: "p1",
                target_drive: "drive-dst",
                private_owner: "",
                created_by: "owner",
                created_at: 1,
            },
        )
        .unwrap();
        identity::load_or_create(&conn, now).unwrap();
        db::insert_backup_key(
            &conn,
            &BackupKey {
                protection_id: "p1".into(),
                version: 1,
                key: vec![9; 32],
                dedup_key: vec![5; 32],
                created_at: 1,
            },
        )
        .unwrap();
        crate::Db::new(conn)
    }

    /// Write one snapshot with no extra chunks.
    fn backup(db: &crate::Db, store: &MemoryStore, now: i64) -> ([u8; 32], [u8; 32]) {
        backup_with_extra(db, store, now, &[])
    }

    /// Write one snapshot (a data pack, a tree pack, a signed record) into the store and database.
    /// The tree also names the `extra` chunks, each in the pack it gives (the caller may not store that pack).
    /// Returns the data pack id and the tree pack id.
    fn backup_with_extra(
        db: &crate::Db,
        store: &MemoryStore,
        now: i64,
        extra: &[ChunkRef],
    ) -> ([u8; 32], [u8; 32]) {
        let mut conn = db.lock().unwrap_or_else(|p| p.into_inner());
        let luna_id = identity::load(&conn)
            .unwrap()
            .unwrap()
            .luna_id()
            .to_string();
        let seed: [u8; 32] = db::get_offsite_identity(&conn)
            .unwrap()
            .unwrap()
            .signing_seed
            .try_into()
            .unwrap();
        let signer = Signer::from_seed(seed);
        let key = [9u8; 32];
        let dedup = [5u8; 32];
        let scope_id = crypto::chunk_id(&dedup, b"luna-scope-v1");
        let scope = hex(&scope_id[..16]);

        let chunk = vec![1u8; 5000];
        let cid = crypto::chunk_id(&dedup, &chunk);
        let mut builder = PackBuilder::new(scope_id);
        let (offset, len) = builder.add(cid, &chunk);
        let data = builder.finish(|pk| crypto::encrypt(&key, AAD, pk));

        let mut chunks = vec![ChunkRef {
            id: cid,
            pack: data.id,
            offset,
            len,
        }];
        chunks.extend_from_slice(extra);
        let tree = Tree {
            entries: vec![TreeEntry {
                path: "a.bin".into(),
                size: 5000,
                mtime: 1,
                chunks,
            }],
        };
        let tree_bytes = format::encrypt_tree(&tree, &key);
        let tree_hash = format::sha256(&tree_bytes);
        let mut tree_builder = PackBuilder::new(scope_id);
        let (tree_offset, tree_len) = tree_builder.add(tree_hash, &tree_bytes);
        let tree_pack = tree_builder.finish(|pk| crypto::encrypt(&key, AAD, pk));

        for sealed in [&data, &tree_pack] {
            store
                .put_pack(&sealed.id, Some(&scope), &sealed.bytes)
                .unwrap();
            db::insert_pending_pack(&conn, &hex(&sealed.id), &scope, "run-1", now).unwrap();
        }
        db::insert_chunk(
            &conn,
            &scope,
            &cid,
            &hex(&data.id),
            offset as i64,
            len as i64,
        )
        .unwrap();
        db::insert_chunk(
            &conn,
            &scope,
            &tree_hash,
            &hex(&tree_pack.id),
            tree_offset as i64,
            tree_len as i64,
        )
        .unwrap();

        let record = SnapshotRecord {
            luna_id,
            protection_id: "p1".into(),
            snapshot_id: "snap-1".into(),
            created_at: now,
            key_version: 1,
            tree_pack_id: tree_pack.id,
            tree_hash,
            meta: Vec::new(),
        };
        let signed = record.sign(&signer).to_bytes();
        store.put_record("snapshots", "snap-1", &signed).unwrap();
        let snap = SnapshotInsert {
            id: "snap-1".into(),
            protection_id: "p1".into(),
            created_at: now,
            key_version: 1,
            tree_pack_id: hex(&tree_pack.id),
            record: signed,
        };
        db::commit_snapshot_tx(&mut conn, &snap, &[hex(&data.id), hex(&tree_pack.id)]).unwrap();
        (data.id, tree_pack.id)
    }

    #[test]
    fn tree_naming_an_unlisted_pack_reports_it() {
        let dir = tempfile::tempdir().unwrap();
        let db = setup(dir.path(), 100);
        let store = MemoryStore::new();
        let elsewhere = ChunkRef {
            id: crypto::chunk_id(&[5u8; 32], b"stored in a pack nobody lists"),
            pack: [7u8; 32],
            offset: 0,
            len: 10,
        };
        backup_with_extra(&db, &store, 100, &[elsewhere]);

        let report = check(&db, "p1", &store, Sample::All, 200).unwrap();
        assert_eq!(report.missing_packs, vec![hex(&[7u8; 32])]);
        assert!(report.problem.is_some());
    }

    #[test]
    fn all_good_has_no_problem() {
        let dir = tempfile::tempdir().unwrap();
        let db = setup(dir.path(), 100);
        let store = MemoryStore::new();
        backup(&db, &store, 100);

        let report = check(&db, "p1", &store, Sample::All, 200).unwrap();
        assert_eq!(report.problem, None);
        assert_eq!(report.snapshots_checked, 1);
        assert_eq!(report.packs_checked, 2);
        assert!(report.missing_packs.is_empty());
        assert!(report.damaged_packs.is_empty());
        assert!(report.bad_records.is_empty());

        let conn = db.lock().unwrap_or_else(|p| p.into_inner());
        assert_eq!(
            db::get_meta(&conn, "offsite_checked:p1").unwrap(),
            Some("200".into())
        );
    }

    #[test]
    fn deleted_pack_is_missing() {
        let dir = tempfile::tempdir().unwrap();
        let db = setup(dir.path(), 100);
        let store = MemoryStore::new();
        let (data_id, _) = backup(&db, &store, 100);
        store.delete_pack(&data_id).unwrap();

        let report = check(&db, "p1", &store, Sample::All, 200).unwrap();
        assert_eq!(report.missing_packs, vec![hex(&data_id)]);
        assert!(
            report
                .problem
                .unwrap()
                .contains("missing from Luna Connect")
        );
    }

    #[test]
    fn flipped_byte_is_damaged() {
        let dir = tempfile::tempdir().unwrap();
        let db = setup(dir.path(), 100);
        let inner = MemoryStore::new();
        let (data_id, _) = backup(&db, &inner, 100);
        let store = CorruptStore {
            inner,
            target: data_id,
        };

        let report = check(&db, "p1", &store, Sample::All, 200).unwrap();
        assert_eq!(report.damaged_packs, vec![hex(&data_id)]);
        assert!(report.missing_packs.is_empty());
        assert!(report.problem.is_some());
    }

    #[test]
    fn tampered_record_is_bad() {
        let dir = tempfile::tempdir().unwrap();
        let db = setup(dir.path(), 100);
        let store = MemoryStore::new();
        backup(&db, &store, 100);
        let bytes = store.get_record("snapshots", "snap-1").unwrap().unwrap();
        let mut signed = SignedRecord::from_bytes(&bytes).unwrap();
        signed.record.created_at += 1;
        store
            .put_record("snapshots", "snap-1", &signed.to_bytes())
            .unwrap();

        let report = check(&db, "p1", &store, Sample::All, 200).unwrap();
        assert_eq!(report.bad_records, vec!["snap-1".to_string()]);
        assert_eq!(report.snapshots_checked, 0);
        assert!(report.problem.unwrap().contains("missing or damaged"));
    }

    #[test]
    fn random_sample_checks_only_that_many_packs() {
        let dir = tempfile::tempdir().unwrap();
        let db = setup(dir.path(), 100);
        let store = MemoryStore::new();
        backup(&db, &store, 100);

        // The tree pack is always examined; one more pack is sampled from the rest.
        let report = check(&db, "p1", &store, Sample::Random(1), 200).unwrap();
        assert_eq!(report.packs_checked, 2);
        assert_eq!(report.problem, None);
    }

    #[test]
    fn chunks_outside_listed_packs_are_reported() {
        let chunk = |pack: u8| ChunkRef {
            id: [pack; 32],
            pack: [pack; 32],
            offset: 0,
            len: 1,
        };
        let chunks = [chunk(0xaa), chunk(0xbb), chunk(0xaa)];
        let listed: HashSet<String> = [hex(&[0xaa; 32])].into();
        assert_eq!(
            unlisted_packs(&chunks, &listed),
            BTreeSet::from([hex(&[0xbb; 32])])
        );
    }

    /// Re-sign the stored record for `snap-1` after `edit`, as this Luna's identity would.
    fn resign_record(db: &crate::Db, store: &MemoryStore, edit: impl FnOnce(&mut SnapshotRecord)) {
        let conn = db.lock().unwrap_or_else(|p| p.into_inner());
        let seed: [u8; 32] = db::get_offsite_identity(&conn)
            .unwrap()
            .unwrap()
            .signing_seed
            .try_into()
            .unwrap();
        let signer = Signer::from_seed(seed);
        let public = identity::load(&conn).unwrap().unwrap().public();
        let bytes = store.get_record("snapshots", "snap-1").unwrap().unwrap();
        let mut record = SignedRecord::from_bytes(&bytes)
            .unwrap()
            .verify(&public)
            .unwrap();
        edit(&mut record);
        store
            .put_record("snapshots", "snap-1", &record.sign(&signer).to_bytes())
            .unwrap();
    }

    #[test]
    fn record_naming_another_luna_is_bad() {
        let dir = tempfile::tempdir().unwrap();
        let db = setup(dir.path(), 100);
        let store = MemoryStore::new();
        backup(&db, &store, 100);
        resign_record(&db, &store, |r| r.luna_id = "someone-else".into());

        let report = check(&db, "p1", &store, Sample::All, 200).unwrap();
        assert_eq!(report.bad_records, vec!["snap-1".to_string()]);
    }

    #[test]
    fn record_with_another_key_version_is_bad() {
        let dir = tempfile::tempdir().unwrap();
        let db = setup(dir.path(), 100);
        let store = MemoryStore::new();
        backup(&db, &store, 100);
        resign_record(&db, &store, |r| r.key_version = 2);

        let report = check(&db, "p1", &store, Sample::All, 200).unwrap();
        assert_eq!(report.bad_records, vec!["snap-1".to_string()]);
    }
}
