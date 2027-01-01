//! People in photos: face storage, grouping and corrections.
//!
//! Embeddings, boxes, anonymous/named local groups and rejections live in
//! each drive's microdb. Names, cross-drive group links and per-user hides
//! live in `luna.db`; no biometric vector ever enters the house database.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};

use anyhow::Context;
use rusqlite::{Connection, OptionalExtension, params};
use serde::Serialize;

use crate::files::container;

/// Bump when the face model, preprocessing, scan input size or scan recipe
/// changes. Rows from an older version are rescanned.
pub const FACE_VERSION: i64 = 1;
/// Cosine similarity at or above which a face is silently assigned to a
/// group or named person. Conservative default: a wrong merge is worse than
/// two groups of one person.
pub const ASSIGN_MIN: f32 = 0.45;
/// Cosine similarity at or above which an unnamed group is suggested as the
/// same person as another group while naming/merging.
pub const SUGGEST_MIN: f32 = 0.32;
/// Longest side of the image sent to the face worker.
pub const FACE_INPUT_MAX: u32 = 640;
/// Smallest usable face box side at `FACE_INPUT_MAX`, in scan-input pixels.
pub const MIN_FACE_PX: f32 = 24.0;
/// Hard cap on faces stored for one photo.
pub const MAX_FACES: usize = 32;
/// `meta` key in `luna.db`; true unless an Admin turned people scanning off.
pub const ENABLED_META_KEY: &str = "people_enabled";
/// Below this total RAM (512 MB boxes) face scanning stays deferred.
pub const MIN_SCAN_MEMORY_BYTES: u64 = 900 * 1024 * 1024;
/// Minimum box overlap to treat a rescan detection as the same face when
/// preserving a pinned group or a user rejection.
const FACE_MATCH_IOU: f32 = 0.35;

static RUNTIME_ENABLED: AtomicBool = AtomicBool::new(true);
static CACHE_GENERATION: AtomicU64 = AtomicU64::new(0);

/// Process-global switch mirroring `people_enabled` so the content indexer
/// can ask without holding a database handle. Defaults to on.
pub fn set_runtime_enabled(enabled: bool) {
    RUNTIME_ENABLED.store(enabled, Ordering::SeqCst);
}

/// Whether face scanning is currently allowed by the house setting.
pub fn runtime_enabled() -> bool {
    RUNTIME_ENABLED.load(Ordering::SeqCst)
}

/// Whether this box has enough memory for face scanning (1 GB and up; a
/// 512 MB box defers scanning and keeps the rest of Luna working).
pub fn memory_supports_scan() -> bool {
    crate::budget::meminfo().total_bytes >= MIN_SCAN_MEMORY_BYTES
}

/// Create the house-database tables this module owns, if they do not exist.
pub fn ensure_house_schema(conn: &Connection) -> anyhow::Result<()> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS meta (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
         );
         CREATE TABLE IF NOT EXISTS people (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
         );
         CREATE TABLE IF NOT EXISTS person_links (
            person_id TEXT NOT NULL,
            drive_id TEXT NOT NULL,
            group_id TEXT NOT NULL,
            PRIMARY KEY (person_id, drive_id, group_id)
         );
         CREATE INDEX IF NOT EXISTS person_links_group
            ON person_links(drive_id, group_id);
         CREATE TABLE IF NOT EXISTS person_hidden (
            user_id TEXT NOT NULL,
            person_id TEXT NOT NULL,
            PRIMARY KEY (user_id, person_id)
         );
         CREATE TABLE IF NOT EXISTS person_wipe_pending (
            drive_id TEXT PRIMARY KEY,
            requested_at INTEGER NOT NULL
         );",
    )?;
    Ok(())
}

/// `people_enabled` in `luna.db`, default true.
pub fn enabled_in_db(conn: &Connection) -> bool {
    match crate::db::get_meta(conn, ENABLED_META_KEY) {
        Ok(Some(value)) => !matches!(
            value.trim().to_ascii_lowercase().as_str(),
            "false" | "0" | "off" | "no"
        ),
        _ => true,
    }
}

/// Persist the house-wide people setting and mirror it into the runtime
/// switch the indexer reads.
pub fn set_enabled_in_db(conn: &Connection, enabled: bool) -> anyhow::Result<()> {
    ensure_house_schema(conn)?;
    crate::db::set_meta(
        conn,
        ENABLED_META_KEY,
        if enabled { "true" } else { "false" },
    )?;
    set_runtime_enabled(enabled);
    Ok(())
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScanPhoto {
    pub path: String,
    pub size: i64,
    pub mtime: i64,
}

/// One detected face in an oriented image; the box is normalised 0..1.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct DetectedFace {
    pub x1: f32,
    pub y1: f32,
    pub x2: f32,
    pub y2: f32,
    pub score: f32,
    pub embedding: Vec<f32>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct GroupRow {
    pub id: String,
    pub drive_id: String,
    pub pinned: bool,
    pub created_at: i64,
    pub updated_at: i64,
    pub cover_path: String,
    pub cover_uid: String,
    pub face_count: u64,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct FaceRow {
    pub path: String,
    pub face_uid: String,
    pub idx: i64,
    pub size: i64,
    pub mtime: i64,
    pub version: i64,
    pub x1: f32,
    pub y1: f32,
    pub x2: f32,
    pub y2: f32,
    pub score: f32,
    pub group_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct PersonRow {
    pub id: String,
    pub name: String,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq, Hash)]
pub struct PersonLink {
    pub person_id: String,
    pub drive_id: String,
    pub group_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct FaceRef {
    pub drive_id: String,
    pub path: String,
    pub face_uid: String,
}

fn is_internal_path(rel: &str) -> bool {
    rel.split('/')
        .any(|part| part.starts_with(".luna-") || crate::photos::skip_photos_dir(part))
}

fn is_mailbak_path(rel: &str) -> bool {
    container::split_ref(rel).is_some()
}

const PENDING_WHERE: &str = "p.kind = 'image'
    AND p.path NOT LIKE '%.lunamailbak/%'
    AND p.path NOT LIKE '.luna-%'
    AND p.path NOT LIKE '%/.luna-%'
    AND (
        s.path IS NULL
        OR s.size != p.size
        OR s.mtime != p.mtime
        OR s.version != ?1
        OR (s.count IS NULL AND s.retry_at <= ?2)
    )";

/// Images waiting for a face scan: no current scan row, or a failed row
/// whose backoff has elapsed. Oldest first; mail backups and Luna's own
/// folders are skipped.
pub fn list_pending(conn: &Connection, limit: usize) -> anyhow::Result<Vec<ScanPhoto>> {
    let now = crate::db::now_unix();
    let sql = format!(
        "SELECT p.path, p.size, p.mtime
         FROM photos p
         LEFT JOIN face_scans s ON s.path = p.path
         WHERE {PENDING_WHERE}
         ORDER BY COALESCE(NULLIF(p.taken_at, 0), p.mtime) ASC, p.path ASC
         LIMIT ?3"
    );
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map(params![FACE_VERSION, now, limit as i64], |r| {
        Ok(ScanPhoto {
            path: r.get(0)?,
            size: r.get(1)?,
            mtime: r.get(2)?,
        })
    })?;
    let mut out = Vec::new();
    for row in rows {
        let photo = row?;
        if is_internal_path(&photo.path) || is_mailbak_path(&photo.path) {
            continue;
        }
        out.push(photo);
        if out.len() >= limit {
            break;
        }
    }
    Ok(out)
}

/// Count of images still waiting for a face scan.
pub fn pending_count(conn: &Connection) -> anyhow::Result<u64> {
    let now = crate::db::now_unix();
    let sql = format!(
        "SELECT COUNT(*)
         FROM photos p
         LEFT JOIN face_scans s ON s.path = p.path
         WHERE {PENDING_WHERE}"
    );
    let n: i64 = conn.query_row(&sql, params![FACE_VERSION, now], |r| r.get(0))?;
    Ok(n.max(0) as u64)
}

fn failure_backoff(attempts: i64) -> i64 {
    let shift = attempts.saturating_sub(1).clamp(0, 8) as u32;
    (30i64.saturating_mul(1i64 << shift)).min(15 * 60)
}

/// Record a failed face scan with durable exponential backoff (capped at
/// 15 minutes). A changed photo starts its retry count over. Runs in the
/// caller's transaction when one is open.
pub fn record_failure(conn: &Connection, photo: &ScanPhoto, error: &str) -> anyhow::Result<()> {
    record_failure_tx(conn, photo, error)
}

fn record_failure_tx(conn: &Connection, photo: &ScanPhoto, error: &str) -> anyhow::Result<()> {
    let now = crate::db::now_unix();
    let previous: Option<(i64, i64, i64, i64)> = conn
        .query_row(
            "SELECT size, mtime, version, attempts FROM face_scans WHERE path = ?1",
            params![photo.path],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .optional()?;
    let prev_attempts = match previous {
        Some((size, mtime, version, attempts))
            if size == photo.size && mtime == photo.mtime && version == FACE_VERSION =>
        {
            attempts.max(0)
        }
        _ => 0,
    };
    let attempts = prev_attempts.saturating_add(1);
    let retry_at = now.saturating_add(failure_backoff(attempts));
    let error: String = error.chars().take(500).collect();
    conn.execute(
        "INSERT INTO face_scans (path, size, mtime, version, count, error, attempts, retry_at)
         VALUES (?1, ?2, ?3, ?4, NULL, ?5, ?6, ?7)
         ON CONFLICT(path) DO UPDATE SET
            size = excluded.size, mtime = excluded.mtime, version = excluded.version,
            count = NULL, error = excluded.error, attempts = excluded.attempts,
            retry_at = excluded.retry_at",
        params![
            photo.path,
            photo.size,
            photo.mtime,
            FACE_VERSION,
            error,
            attempts,
            retry_at
        ],
    )?;
    Ok(())
}

fn normalize_vec(mut v: Vec<f32>) -> Vec<f32> {
    for x in &mut v {
        if !x.is_finite() {
            *x = 0.0;
        }
    }
    let norm = v.iter().map(|x| x * x).sum::<f32>().sqrt();
    if norm.is_finite() && norm > 1e-12 {
        for x in &mut v {
            *x /= norm;
        }
    }
    v
}

fn cosine(a: &[f32], b: &[f32]) -> f32 {
    if a.is_empty() || a.len() != b.len() {
        return 0.0;
    }
    let dot: f32 = a.iter().zip(b).map(|(x, y)| x * y).sum();
    let na = a.iter().map(|x| x * x).sum::<f32>().sqrt();
    let nb = b.iter().map(|x| x * x).sum::<f32>().sqrt();
    if na <= 1e-12 || nb <= 1e-12 {
        0.0
    } else {
        dot / (na * nb)
    }
}

fn encode_embedding(v: &[f32]) -> Vec<u8> {
    let mut out = Vec::with_capacity(v.len() * 4);
    for x in v {
        out.extend_from_slice(&x.to_le_bytes());
    }
    out
}

fn decode_embedding(blob: &[u8], scale: f32) -> Vec<f32> {
    let scale = if scale.is_finite() && scale != 0.0 {
        scale
    } else {
        1.0
    };
    blob.chunks_exact(4)
        .map(|c| f32::from_le_bytes([c[0], c[1], c[2], c[3]]) * scale)
        .collect()
}

fn bbox_iou(a: (f32, f32, f32, f32), b: (f32, f32, f32, f32)) -> f32 {
    let ix1 = a.0.max(b.0);
    let iy1 = a.1.max(b.1);
    let ix2 = a.2.min(b.2);
    let iy2 = a.3.min(b.3);
    let iw = (ix2 - ix1).max(0.0);
    let ih = (iy2 - iy1).max(0.0);
    let inter = iw * ih;
    if inter <= 0.0 {
        return 0.0;
    }
    let area_a = (a.2 - a.0).max(0.0) * (a.3 - a.1).max(0.0);
    let area_b = (b.2 - b.0).max(0.0) * (b.3 - b.1).max(0.0);
    let union = area_a + area_b - inter;
    if union <= 0.0 { 0.0 } else { inter / union }
}

#[derive(Debug, Clone)]
struct GroupEntry {
    group_id: String,
    pinned: bool,
    /// Sum of the group's unit-length member embeddings.
    sum: Vec<f32>,
    count: usize,
}

impl GroupEntry {
    fn centroid(&self) -> Vec<f32> {
        normalize_vec(self.sum.clone())
    }
}

#[derive(Debug, Clone)]
struct CentroidCache {
    key: String,
    groups: HashMap<(String, String), GroupEntry>,
    links: Vec<PersonLink>,
    owners: HashMap<(String, String), String>,
}

impl CentroidCache {
    fn owner(&self, drive_id: &str, group_id: &str) -> Option<&str> {
        self.owners
            .get(&(drive_id.to_string(), group_id.to_string()))
            .map(String::as_str)
    }

    fn person_similarity(&self, person_id: &str, vector: &[f32]) -> Option<f32> {
        let mut sum: Vec<f32> = Vec::new();
        let mut any = false;
        for link in &self.links {
            if link.person_id.as_str() != person_id {
                continue;
            }
            let Some(entry) = self
                .groups
                .get(&(link.drive_id.clone(), link.group_id.clone()))
            else {
                continue;
            };
            if entry.count == 0 || entry.sum.len() != vector.len() {
                continue;
            }
            if sum.is_empty() {
                sum = vec![0.0; vector.len()];
            }
            for (a, b) in sum.iter_mut().zip(&entry.sum) {
                *a += *b;
            }
            any = true;
        }
        any.then(|| cosine(vector, &sum))
    }
}

fn centroid_cache() -> &'static Mutex<Option<CentroidCache>> {
    static CACHE: OnceLock<Mutex<Option<CentroidCache>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(None))
}

/// Drop the in-memory group centroid cache after a mutation or correction.
pub fn invalidate_centroid_cache() {
    CACHE_GENERATION.fetch_add(1, Ordering::SeqCst);
    let mut guard = centroid_cache().lock().unwrap_or_else(|e| e.into_inner());
    *guard = None;
}

fn cache_generation() -> u64 {
    CACHE_GENERATION.load(Ordering::SeqCst)
}

fn store_cache_if_current(generation: u64, cache: CentroidCache) {
    let mut guard = centroid_cache().lock().unwrap_or_else(|e| e.into_inner());
    if CACHE_GENERATION.load(Ordering::SeqCst) == generation {
        *guard = Some(cache);
    }
}

fn cache_key(
    conn: &Connection,
    house: Option<&Connection>,
    mounts: &[(String, PathBuf)],
    drive_id: &str,
    root: &Path,
) -> String {
    let mut key = String::new();
    key.push_str("drive=");
    key.push_str(drive_id);
    key.push_str(";db=");
    key.push_str(conn.path().unwrap_or(""));
    key.push_str(";root=");
    key.push_str(&root.to_string_lossy());
    key.push_str(";house=");
    match house {
        Some(house) => key.push_str(house.path().unwrap_or("")),
        None => key.push('-'),
    }
    let mut mounts_sig: Vec<String> = mounts
        .iter()
        .map(|(id, root)| format!("{id}@{}", root.to_string_lossy()))
        .collect();
    mounts_sig.sort();
    key.push_str(";mounts=");
    key.push_str(&mounts_sig.join(","));
    key
}

fn load_drive_groups(
    groups: &mut HashMap<(String, String), GroupEntry>,
    drive_id: &str,
    conn: &Connection,
) -> anyhow::Result<()> {
    {
        let mut stmt = conn.prepare("SELECT id, pinned FROM face_groups")?;
        let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)))?;
        for row in rows {
            let (id, pinned) = row?;
            groups.insert(
                (drive_id.to_string(), id.clone()),
                GroupEntry {
                    group_id: id,
                    pinned: pinned != 0,
                    sum: Vec::new(),
                    count: 0,
                },
            );
        }
    }
    let mut stmt = conn.prepare(
        "SELECT group_id, embedding, embedding_scale
         FROM faces WHERE group_id IS NOT NULL",
    )?;
    let mut rows = stmt.query([])?;
    while let Some(row) = rows.next()? {
        let group_id: String = row.get(0)?;
        let blob = row.get_ref(1)?.as_blob()?;
        let scale: f64 = row.get(2)?;
        let vector = decode_embedding(blob, scale as f32);
        if let Some(entry) = groups.get_mut(&(drive_id.to_string(), group_id)) {
            if entry.sum.is_empty() {
                entry.sum = vec![0.0; vector.len()];
            }
            if entry.sum.len() == vector.len() {
                for (a, b) in entry.sum.iter_mut().zip(vector) {
                    *a += b;
                }
                entry.count += 1;
            }
        }
    }
    Ok(())
}

fn build_centroid_cache(
    key: &str,
    current_conn: &Connection,
    house: Option<&Connection>,
    mounts: &[(String, PathBuf)],
    current_drive: &str,
) -> anyhow::Result<CentroidCache> {
    let mut groups: HashMap<(String, String), GroupEntry> = HashMap::new();
    load_drive_groups(&mut groups, current_drive, current_conn)?;
    for (drive_id, root) in mounts {
        if drive_id.as_str() == current_drive {
            continue;
        }
        match crate::photos::open_drive_db(root) {
            Ok(conn) => {
                if let Err(err) = load_drive_groups(&mut groups, drive_id, &conn) {
                    tracing::debug!(drive_id, error = %err, "face groups skipped for mount");
                }
            }
            Err(err) => {
                tracing::debug!(drive_id, error = %err, "face groups skipped for mount");
            }
        }
    }
    let mut links = Vec::new();
    if let Some(house) = house {
        ensure_house_schema(house)?;
        let mut stmt = house.prepare("SELECT person_id, drive_id, group_id FROM person_links")?;
        let rows = stmt.query_map([], |r| {
            Ok(PersonLink {
                person_id: r.get(0)?,
                drive_id: r.get(1)?,
                group_id: r.get(2)?,
            })
        })?;
        for row in rows {
            links.push(row?);
        }
    }
    let mut owners = HashMap::new();
    for link in &links {
        owners
            .entry((link.drive_id.clone(), link.group_id.clone()))
            .or_insert_with(|| link.person_id.clone());
    }
    Ok(CentroidCache {
        key: key.to_string(),
        groups,
        links,
        owners,
    })
}

fn add_vector_to_group(cache: &mut CentroidCache, drive_id: &str, group_id: &str, vector: &[f32]) {
    let Some(entry) = cache
        .groups
        .get_mut(&(drive_id.to_string(), group_id.to_string()))
    else {
        return;
    };
    if entry.sum.is_empty() {
        entry.sum = vector.to_vec();
        entry.count = entry.count.saturating_add(1);
    } else if entry.sum.len() == vector.len() {
        for (a, b) in entry.sum.iter_mut().zip(vector) {
            *a += *b;
        }
        entry.count = entry.count.saturating_add(1);
    }
}

fn create_group(
    tx: &Connection,
    cache: &mut CentroidCache,
    drive_id: &str,
    pinned: bool,
    now: i64,
    owner: Option<&str>,
    pending_links: &mut Vec<PersonLink>,
) -> anyhow::Result<String> {
    let id = uuid::Uuid::new_v4().to_string();
    tx.execute(
        "INSERT INTO face_groups (id, pinned, created_at, updated_at, cover_path, cover_uid)
         VALUES (?1, ?2, ?3, ?3, '', '')",
        params![id, if pinned { 1i64 } else { 0i64 }, now],
    )?;
    cache.groups.insert(
        (drive_id.to_string(), id.clone()),
        GroupEntry {
            group_id: id.clone(),
            pinned,
            sum: Vec::new(),
            count: 0,
        },
    );
    if let Some(person_id) = owner {
        let link = PersonLink {
            person_id: person_id.to_string(),
            drive_id: drive_id.to_string(),
            group_id: id.clone(),
        };
        if !cache.links.contains(&link) {
            cache.links.push(link.clone());
        }
        cache
            .owners
            .insert((drive_id.to_string(), id.clone()), person_id.to_string());
        pending_links.push(link);
    }
    Ok(id)
}

fn assign_face_to_group(
    tx: &Connection,
    cache: &mut CentroidCache,
    drive_id: &str,
    vector: &[f32],
    rejected: &HashSet<String>,
    now: i64,
    pending_links: &mut Vec<PersonLink>,
) -> anyhow::Result<String> {
    let mut local_best: Option<(f32, String)> = None;
    for ((drive, group_id), entry) in &cache.groups {
        if drive.as_str() != drive_id || entry.count == 0 {
            continue;
        }
        if let Some(owner) = cache.owner(drive, group_id)
            && rejected.contains(owner)
        {
            continue;
        }
        let sim = cosine(vector, &entry.centroid());
        if sim >= ASSIGN_MIN {
            let replace = match &local_best {
                None => true,
                Some((best_sim, best_id)) => {
                    sim > *best_sim || (sim == *best_sim && group_id < best_id)
                }
            };
            if replace {
                local_best = Some((sim, group_id.clone()));
            }
        }
    }

    let mut person_ids: Vec<String> = cache
        .links
        .iter()
        .map(|link| link.person_id.clone())
        .collect();
    person_ids.sort();
    person_ids.dedup();
    let mut person_best: Option<(f32, String)> = None;
    for person_id in &person_ids {
        if rejected.contains(person_id) {
            continue;
        }
        let Some(sim) = cache.person_similarity(person_id, vector) else {
            continue;
        };
        if sim >= ASSIGN_MIN {
            let replace = match &person_best {
                None => true,
                Some((best_sim, best_id)) => {
                    sim > *best_sim || (sim == *best_sim && person_id < best_id)
                }
            };
            if replace {
                person_best = Some((sim, person_id.clone()));
            }
        }
    }

    let choose_person = match (&person_best, &local_best) {
        (Some((person_sim, _)), Some((local_sim, _))) => person_sim > local_sim,
        (Some(_), None) => true,
        _ => false,
    };

    if choose_person && let Some((_, person_id)) = person_best {
        let mut owned_best: Option<(f32, usize, String)> = None;
        for ((drive, group_id), entry) in &cache.groups {
            if drive.as_str() != drive_id {
                continue;
            }
            if cache.owner(drive, group_id) != Some(person_id.as_str()) {
                continue;
            }
            let sim = if entry.count == 0 {
                f32::MIN
            } else {
                cosine(vector, &entry.centroid())
            };
            let replace = match &owned_best {
                None => true,
                Some((best_sim, best_count, best_id)) => {
                    sim > *best_sim
                        || (sim == *best_sim
                            && (entry.count > *best_count
                                || (entry.count == *best_count && group_id < best_id)))
                }
            };
            if replace {
                owned_best = Some((sim, entry.count, group_id.clone()));
            }
        }
        if let Some((_, _, group_id)) = owned_best {
            add_vector_to_group(cache, drive_id, &group_id, vector);
            tx.execute(
                "UPDATE face_groups SET updated_at = ?1 WHERE id = ?2",
                params![now, group_id],
            )?;
            return Ok(group_id);
        }
        let group_id = create_group(
            tx,
            cache,
            drive_id,
            true,
            now,
            Some(&person_id),
            pending_links,
        )?;
        add_vector_to_group(cache, drive_id, &group_id, vector);
        return Ok(group_id);
    }

    if let Some((_, group_id)) = local_best {
        add_vector_to_group(cache, drive_id, &group_id, vector);
        tx.execute(
            "UPDATE face_groups SET updated_at = ?1 WHERE id = ?2",
            params![now, group_id],
        )?;
        return Ok(group_id);
    }

    let group_id = create_group(tx, cache, drive_id, false, now, None, pending_links)?;
    add_vector_to_group(cache, drive_id, &group_id, vector);
    Ok(group_id)
}

fn merge_unpinned_groups(
    tx: &Connection,
    cache: &mut CentroidCache,
    drive_id: &str,
    now: i64,
    touched_groups: &mut HashSet<String>,
) -> anyhow::Result<()> {
    loop {
        let mut candidates: Vec<(String, Vec<f32>, usize)> = Vec::new();
        for (key, entry) in &cache.groups {
            if key.0.as_str() != drive_id || entry.count == 0 || entry.pinned {
                continue;
            }
            if cache.owners.contains_key(key) {
                continue;
            }
            candidates.push((entry.group_id.clone(), entry.sum.clone(), entry.count));
        }
        candidates.sort_by(|a, b| a.0.cmp(&b.0));
        let mut best: Option<(f32, usize, usize)> = None;
        for i in 0..candidates.len() {
            for j in (i + 1)..candidates.len() {
                let sim = cosine(&candidates[i].1, &candidates[j].1);
                if sim < ASSIGN_MIN {
                    continue;
                }
                let replace = match best {
                    None => true,
                    Some((best_sim, bi, bj)) => {
                        sim > best_sim || (sim == best_sim && (i, j) < (bi, bj))
                    }
                };
                if replace {
                    best = Some((sim, i, j));
                }
            }
        }
        let Some((_, i, j)) = best else {
            break;
        };
        let (keep_idx, drop_idx) = {
            let a = &candidates[i];
            let b = &candidates[j];
            if b.2 > a.2 || (b.2 == a.2 && b.0 < a.0) {
                (j, i)
            } else {
                (i, j)
            }
        };
        let keep_id = candidates[keep_idx].0.clone();
        let drop_id = candidates[drop_idx].0.clone();
        tx.execute(
            "UPDATE faces SET group_id = ?1 WHERE group_id = ?2",
            params![keep_id, drop_id],
        )?;
        tx.execute("DELETE FROM face_groups WHERE id = ?1", params![drop_id])?;
        let drop_entry = cache
            .groups
            .remove(&(drive_id.to_string(), drop_id.clone()));
        if let Some(keep) = cache
            .groups
            .get_mut(&(drive_id.to_string(), keep_id.clone()))
            && let Some(drop) = drop_entry
        {
            if keep.sum.is_empty() {
                keep.sum = drop.sum;
            } else if keep.sum.len() == drop.sum.len() {
                for (a, b) in keep.sum.iter_mut().zip(drop.sum) {
                    *a += b;
                }
            }
            keep.count = keep.count.saturating_add(drop.count);
        }
        cache.links.retain(|l| {
            !(l.drive_id.as_str() == drive_id && l.group_id.as_str() == drop_id.as_str())
        });
        cache.owners.remove(&(drive_id.to_string(), drop_id));
        tx.execute(
            "UPDATE face_groups SET updated_at = ?1 WHERE id = ?2",
            params![now, keep_id],
        )?;
        touched_groups.insert(keep_id);
    }
    Ok(())
}

fn refresh_group_cover(conn: &Connection, group_id: &str, now: i64) -> anyhow::Result<()> {
    let existing: Option<(String, String)> = conn
        .query_row(
            "SELECT cover_path, cover_uid FROM face_groups WHERE id = ?1",
            params![group_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    let Some((cover_path, cover_uid)) = existing else {
        return Ok(());
    };
    if !cover_path.is_empty() && !cover_uid.is_empty() {
        let valid: bool = conn.query_row(
            "SELECT EXISTS(
                SELECT 1 FROM faces WHERE path = ?1 AND face_uid = ?2 AND group_id = ?3
             )",
            params![cover_path, cover_uid, group_id],
            |r| r.get(0),
        )?;
        if valid {
            return Ok(());
        }
    }
    let next: Option<(String, String)> = conn
        .query_row(
            "SELECT path, face_uid FROM faces
             WHERE group_id = ?1
             ORDER BY CASE WHEN path = ?2 THEN 0 ELSE 1 END, path ASC, idx ASC
             LIMIT 1",
            params![group_id, cover_path],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    let (path, uid) = next.unwrap_or_default();
    conn.execute(
        "UPDATE face_groups SET cover_path = ?1, cover_uid = ?2, updated_at = ?3 WHERE id = ?4",
        params![path, uid, now, group_id],
    )?;
    Ok(())
}

#[derive(Debug, Clone)]
struct OldFace {
    face_uid: String,
    x1: f32,
    y1: f32,
    x2: f32,
    y2: f32,
    group_id: Option<String>,
    pinned: bool,
}

fn load_old_faces(conn: &Connection, path: &str) -> anyhow::Result<Vec<OldFace>> {
    let mut stmt = conn.prepare(
        "SELECT f.face_uid, f.x1, f.y1, f.x2, f.y2, f.group_id, COALESCE(g.pinned, 0)
         FROM faces f
         LEFT JOIN face_groups g ON g.id = f.group_id
         WHERE f.path = ?1",
    )?;
    let rows = stmt.query_map(params![path], |r| {
        Ok(OldFace {
            face_uid: r.get(0)?,
            x1: r.get::<_, f64>(1)? as f32,
            y1: r.get::<_, f64>(2)? as f32,
            x2: r.get::<_, f64>(3)? as f32,
            y2: r.get::<_, f64>(4)? as f32,
            group_id: r.get(5)?,
            pinned: r.get::<_, i64>(6)? != 0,
        })
    })?;
    Ok(rows.collect::<Result<Vec<_>, _>>()?)
}

fn load_rejections_for_path(
    conn: &Connection,
    path: &str,
) -> anyhow::Result<HashMap<String, HashSet<String>>> {
    let mut stmt =
        conn.prepare("SELECT person_id, face_uid FROM face_rejections WHERE path = ?1")?;
    let rows = stmt.query_map(params![path], |r| {
        Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
    })?;
    let mut out: HashMap<String, HashSet<String>> = HashMap::new();
    for row in rows {
        let (person_id, face_uid) = row?;
        out.entry(face_uid).or_default().insert(person_id);
    }
    Ok(out)
}

/// One-to-one greedy old-to-new assignment by highest IoU. Returns new
/// detection index -> protected old face index.
fn match_protected_faces(
    old: &[OldFace],
    new_boxes: &[(f32, f32, f32, f32)],
) -> HashMap<usize, usize> {
    let mut pairs: Vec<(f32, usize, usize)> = Vec::new();
    for (oi, old_face) in old.iter().enumerate() {
        let ob = (old_face.x1, old_face.y1, old_face.x2, old_face.y2);
        for (ni, box_new) in new_boxes.iter().enumerate() {
            let iou = bbox_iou(ob, *box_new);
            if iou >= FACE_MATCH_IOU {
                pairs.push((iou, oi, ni));
            }
        }
    }
    pairs.sort_by(|a, b| {
        b.0.total_cmp(&a.0)
            .then_with(|| a.1.cmp(&b.1))
            .then_with(|| a.2.cmp(&b.2))
    });
    let mut used_old = HashSet::new();
    let mut used_new = HashSet::new();
    let mut out = HashMap::new();
    for (_, oi, ni) in pairs {
        if !used_old.contains(&oi) && !used_new.contains(&ni) {
            used_old.insert(oi);
            used_new.insert(ni);
            out.insert(ni, oi);
        }
    }
    out
}

fn store_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

/// One write item for a face-backfill batch.
pub enum FaceWork {
    /// A photo whose faces were detected and should be stored.
    Scan {
        photo: ScanPhoto,
        faces: Vec<DetectedFace>,
    },
    /// A photo whose scan failed and should be retried later.
    Failure { photo: ScanPhoto, error: String },
}

struct ScanEffects {
    path: String,
    pending_links: Vec<PersonLink>,
    dead_groups: Vec<String>,
    generation: u64,
}

struct LocalCache {
    generation: u64,
    entry: CentroidCache,
}

#[allow(clippy::too_many_arguments)]
fn scan_photo_tx(
    tx: &Connection,
    house: Option<&Connection>,
    mounts: &[(String, PathBuf)],
    drive_id: &str,
    root: &Path,
    photo: &ScanPhoto,
    faces: &[DetectedFace],
    now: i64,
    cache_slot: &mut Option<LocalCache>,
) -> anyhow::Result<ScanEffects> {
    let old_faces = load_old_faces(tx, &photo.path)?;
    let old_rejections = load_rejections_for_path(tx, &photo.path)?;
    if !old_faces.is_empty() {
        tx.execute("DELETE FROM faces WHERE path = ?1", params![photo.path])?;
        invalidate_centroid_cache();
        *cache_slot = None;
    }
    let generation = cache_generation();
    let key = cache_key(tx, house, mounts, drive_id, root);
    let reusable = cache_slot
        .as_ref()
        .is_some_and(|cache| cache.generation == generation && cache.entry.key == key);
    if !reusable {
        // Only the scan path reads this cache, under store_lock, so take it
        // instead of cloning every group centroid. Invalidation bumps the
        // generation and prevents a stale batch cache from being put back.
        let cached = {
            let mut guard = centroid_cache().lock().unwrap_or_else(|e| e.into_inner());
            match guard.as_ref() {
                Some(cache) if cache.key == key => guard.take(),
                _ => None,
            }
        };
        let entry = match cached {
            Some(cache) => cache,
            None => build_centroid_cache(&key, tx, house, mounts, drive_id)?,
        };
        *cache_slot = Some(LocalCache { generation, entry });
    }
    let cache = &mut cache_slot.as_mut().expect("cache loaded").entry;

    let detections: Vec<&DetectedFace> = faces.iter().take(MAX_FACES).collect();
    let vectors: Vec<Vec<f32>> = detections
        .iter()
        .map(|face| normalize_vec(face.embedding.clone()))
        .collect();
    let boxes: Vec<(f32, f32, f32, f32)> = detections
        .iter()
        .map(|face| (face.x1, face.y1, face.x2, face.y2))
        .collect();
    let protected: Vec<OldFace> = old_faces
        .iter()
        .filter(|face| face.pinned || old_rejections.contains_key(&face.face_uid))
        .cloned()
        .collect();
    let matches = match_protected_faces(&protected, &boxes);

    let mut pending_links: Vec<PersonLink> = Vec::new();
    let mut dead_groups: Vec<String> = Vec::new();
    let mut touched_groups: HashSet<String> = HashSet::new();
    for face in &old_faces {
        if let Some(group_id) = &face.group_id {
            touched_groups.insert(group_id.clone());
        }
    }
    let mut final_uids: HashSet<String> = HashSet::new();
    for (i, detection) in detections.iter().enumerate() {
        let vector = &vectors[i];
        let (face_uid, rejected_persons, preserved_group) =
            if let Some(&old_index) = matches.get(&i) {
                let old = &protected[old_index];
                let rejected = old_rejections
                    .get(&old.face_uid)
                    .cloned()
                    .unwrap_or_default();
                let preserved = old
                    .group_id
                    .as_ref()
                    .filter(|group_id| {
                        let key = (drive_id.to_string(), (*group_id).clone());
                        cache.groups.get(&key).is_some_and(|entry| entry.pinned)
                            && cache
                                .owner(drive_id, group_id)
                                .map_or(true, |person| !rejected.contains(person))
                    })
                    .cloned();
                (old.face_uid.clone(), rejected, preserved)
            } else {
                (uuid::Uuid::new_v4().to_string(), HashSet::new(), None)
            };
        let group_id = if let Some(group_id) = preserved_group {
            add_vector_to_group(cache, drive_id, &group_id, vector);
            touched_groups.insert(group_id.clone());
            group_id
        } else {
            let group_id = assign_face_to_group(
                tx,
                cache,
                drive_id,
                vector,
                &rejected_persons,
                now,
                &mut pending_links,
            )?;
            touched_groups.insert(group_id.clone());
            group_id
        };
        tx.execute(
            "INSERT INTO faces
               (path, face_uid, idx, size, mtime, version, x1, y1, x2, y2, score,
                embedding, embedding_scale, group_id)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, 1.0, ?13)",
            params![
                photo.path,
                face_uid,
                i as i64,
                photo.size,
                photo.mtime,
                FACE_VERSION,
                detection.x1 as f64,
                detection.y1 as f64,
                detection.x2 as f64,
                detection.y2 as f64,
                detection.score as f64,
                encode_embedding(vector),
                group_id,
            ],
        )?;
        final_uids.insert(face_uid);
    }

    merge_unpinned_groups(tx, cache, drive_id, now, &mut touched_groups)?;

    let empty_groups: Vec<String> = cache
        .groups
        .iter()
        .filter(|((drive, _), entry)| drive.as_str() == drive_id && entry.count == 0)
        .map(|(_, entry)| entry.group_id.clone())
        .collect();
    for group_id in empty_groups {
        let has_faces: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM faces WHERE group_id = ?1)",
            params![group_id],
            |r| r.get(0),
        )?;
        if has_faces {
            continue;
        }
        tx.execute("DELETE FROM face_groups WHERE id = ?1", params![group_id])?;
        cache
            .groups
            .remove(&(drive_id.to_string(), group_id.clone()));
        cache.links.retain(|l| {
            !(l.drive_id.as_str() == drive_id && l.group_id.as_str() == group_id.as_str())
        });
        cache
            .owners
            .remove(&(drive_id.to_string(), group_id.clone()));
        dead_groups.push(group_id);
    }

    for group_id in &touched_groups {
        if cache
            .groups
            .get(&(drive_id.to_string(), group_id.clone()))
            .is_some()
        {
            tx.execute(
                "UPDATE face_groups SET updated_at = ?1 WHERE id = ?2",
                params![now, group_id],
            )?;
            refresh_group_cover(tx, group_id, now)?;
        }
    }

    for face_uid in old_rejections.keys() {
        if !final_uids.contains(face_uid) {
            tx.execute(
                "DELETE FROM face_rejections WHERE path = ?1 AND face_uid = ?2",
                params![photo.path, face_uid],
            )?;
        }
    }

    tx.execute(
        "INSERT INTO face_scans (path, size, mtime, version, count, error, attempts, retry_at)
         VALUES (?1, ?2, ?3, ?4, ?5, '', 0, 0)
         ON CONFLICT(path) DO UPDATE SET
            size = excluded.size, mtime = excluded.mtime, version = excluded.version,
            count = excluded.count, error = '', attempts = 0, retry_at = 0",
        params![
            photo.path,
            photo.size,
            photo.mtime,
            FACE_VERSION,
            detections.len() as i64
        ],
    )?;

    Ok(ScanEffects {
        path: photo.path.clone(),
        pending_links,
        dead_groups,
        generation,
    })
}

/// Apply a small batch of face scans and scan failures in one drive-microdb
/// transaction (with a savepoint per item so one failure does not undo the
/// rest), then write any house-database person links.
#[allow(clippy::too_many_arguments)]
pub fn apply_work(
    conn: &Connection,
    house: Option<&Connection>,
    mounts: &[(String, PathBuf)],
    drive_id: &str,
    root: &Path,
    work: &[FaceWork],
) -> Vec<anyhow::Result<()>> {
    if work.is_empty() {
        return Vec::new();
    }
    let _serial = store_lock().lock().unwrap_or_else(|e| e.into_inner());
    let now = crate::db::now_unix();
    let mut results: Vec<anyhow::Result<()>> = Vec::with_capacity(work.len());
    let mut effects: Vec<Option<ScanEffects>> = Vec::with_capacity(work.len());
    let mut cache: Option<LocalCache> = None;
    let mut final_generation: Option<u64> = None;

    let mut tx = match conn.unchecked_transaction() {
        Ok(tx) => tx,
        Err(e) => {
            let message = format!("could not start face save: {e}");
            return work
                .iter()
                .map(|_| Err(anyhow::anyhow!("{message}")))
                .collect();
        }
    };
    for item in work {
        match item {
            FaceWork::Failure { photo, error } => {
                let saved = {
                    let mut sp = match tx.savepoint() {
                        Ok(sp) => sp,
                        Err(e) => {
                            results.push(Err(anyhow::anyhow!("could not start savepoint: {e}")));
                            effects.push(None);
                            continue;
                        }
                    };
                    match record_failure_tx(&sp, photo, error) {
                        Ok(()) => sp.commit().map_err(anyhow::Error::new),
                        Err(e) => {
                            let _ = sp.rollback();
                            Err(e)
                        }
                    }
                };
                results.push(saved);
                effects.push(None);
            }
            FaceWork::Scan { photo, faces } => {
                let scanned = (|| -> anyhow::Result<ScanEffects> {
                    if let Some(house) = house {
                        ensure_house_schema(house)?;
                    }
                    let mut sp = tx.savepoint()?;
                    match scan_photo_tx(
                        &sp, house, mounts, drive_id, root, photo, faces, now, &mut cache,
                    ) {
                        Ok(effects) => {
                            sp.commit()?;
                            Ok(effects)
                        }
                        Err(e) => {
                            let _ = sp.rollback();
                            Err(e)
                        }
                    }
                })();
                match scanned {
                    Ok(eff) => {
                        final_generation = Some(eff.generation);
                        results.push(Ok(()));
                        effects.push(Some(eff));
                    }
                    Err(e) => {
                        cache = None;
                        invalidate_centroid_cache();
                        results.push(Err(e));
                        effects.push(None);
                    }
                }
            }
        }
    }
    if let Err(e) = tx.commit() {
        let message = format!("could not commit face saves: {e}");
        return work
            .iter()
            .map(|_| Err(anyhow::anyhow!("{message}")))
            .collect();
    }
    if let (Some(generation), Some(cache)) = (final_generation, cache.take()) {
        store_cache_if_current(generation, cache.entry);
    }
    for (idx, effect) in effects.into_iter().enumerate() {
        let Some(effect) = effect else { continue };
        let Some(house) = house else { continue };
        let result = (|| -> anyhow::Result<()> {
            for link in &effect.pending_links {
                house.execute(
                    "INSERT OR IGNORE INTO person_links (person_id, drive_id, group_id)
                     VALUES (?1, ?2, ?3)",
                    params![link.person_id, link.drive_id, link.group_id],
                )?;
            }
            for group_id in &effect.dead_groups {
                house.execute(
                    "DELETE FROM person_links WHERE drive_id = ?1 AND group_id = ?2",
                    params![drive_id, group_id],
                )?;
            }
            Ok(())
        })();
        if let Err(err) = result {
            let _ = conn.execute(
                "DELETE FROM face_scans WHERE path = ?1",
                params![effect.path],
            );
            invalidate_centroid_cache();
            results[idx] = Err(err.context("could not save people links"));
        }
    }
    results
}

/// Save one photo's face scan, replacing older face rows for that path.
///
/// A rescan matches faces in pinned groups (and faces with user rejections)
/// to new detections by box IoU so their `face_uid`, group and rejections
/// survive; new detections enter local/cross-drive grouping.
#[allow(clippy::too_many_arguments)]
pub fn store_scan(
    conn: &Connection,
    house: Option<&Connection>,
    mounts: &[(String, PathBuf)],
    drive_id: &str,
    root: &Path,
    photo: &ScanPhoto,
    faces: &[DetectedFace],
) -> anyhow::Result<()> {
    let mut results = apply_work(
        conn,
        house,
        mounts,
        drive_id,
        root,
        &[FaceWork::Scan {
            photo: photo.clone(),
            faces: faces.to_vec(),
        }],
    );
    match results.pop() {
        Some(result) => result,
        None => Ok(()),
    }
}

/// Remove every face row, scan row and rejection for a deleted photo. An
/// empty group is dropped and remaining covers are refreshed.
pub fn cleanup_photo(conn: &Connection, path: &str) -> anyhow::Result<()> {
    let tx = conn.unchecked_transaction()?;
    let now = crate::db::now_unix();
    let mut groups: HashSet<String> = HashSet::new();
    {
        let mut stmt = tx.prepare(
            "SELECT DISTINCT group_id FROM faces WHERE path = ?1 AND group_id IS NOT NULL",
        )?;
        let rows = stmt.query_map(params![path], |r| r.get::<_, String>(0))?;
        for row in rows {
            groups.insert(row?);
        }
    }
    let faces_deleted = tx.execute("DELETE FROM faces WHERE path = ?1", params![path])?;
    let scans_deleted = tx.execute("DELETE FROM face_scans WHERE path = ?1", params![path])?;
    let rejections_deleted =
        tx.execute("DELETE FROM face_rejections WHERE path = ?1", params![path])?;
    if faces_deleted == 0 && scans_deleted == 0 && rejections_deleted == 0 {
        tx.commit()?;
        return Ok(());
    }
    for group_id in groups {
        let has_faces: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM faces WHERE group_id = ?1)",
            params![group_id],
            |r| r.get(0),
        )?;
        if has_faces {
            tx.execute(
                "UPDATE face_groups SET updated_at = ?1 WHERE id = ?2",
                params![now, group_id],
            )?;
            refresh_group_cover(&tx, &group_id, now)?;
        } else {
            tx.execute("DELETE FROM face_groups WHERE id = ?1", params![group_id])?;
        }
    }
    tx.commit()?;
    invalidate_centroid_cache();
    Ok(())
}

/// Move a photo's face rows, scan row and rejections to its new path. Any
/// stale rows already at the destination are discarded first.
pub fn rename_photo(conn: &Connection, from: &str, to: &str) -> anyhow::Result<()> {
    if from == to {
        return Ok(());
    }
    let tx = conn.unchecked_transaction()?;
    let now = crate::db::now_unix();
    let mut affected: HashSet<String> = HashSet::new();
    {
        let mut stmt = tx.prepare(
            "SELECT DISTINCT group_id FROM faces WHERE path = ?1 AND group_id IS NOT NULL",
        )?;
        let rows = stmt.query_map(params![to], |r| r.get::<_, String>(0))?;
        for row in rows {
            affected.insert(row?);
        }
    }
    tx.execute("DELETE FROM faces WHERE path = ?1", params![to])?;
    tx.execute("DELETE FROM face_scans WHERE path = ?1", params![to])?;
    tx.execute("DELETE FROM face_rejections WHERE path = ?1", params![to])?;
    tx.execute(
        "UPDATE faces SET path = ?1 WHERE path = ?2",
        params![to, from],
    )?;
    tx.execute(
        "UPDATE face_scans SET path = ?1 WHERE path = ?2",
        params![to, from],
    )?;
    tx.execute(
        "UPDATE face_rejections SET path = ?1 WHERE path = ?2",
        params![to, from],
    )?;
    tx.execute(
        "UPDATE face_groups SET cover_path = ?1 WHERE cover_path = ?2",
        params![to, from],
    )?;
    {
        let mut stmt = tx.prepare(
            "SELECT DISTINCT group_id FROM faces WHERE path = ?1 AND group_id IS NOT NULL",
        )?;
        let rows = stmt.query_map(params![to], |r| r.get::<_, String>(0))?;
        for row in rows {
            affected.insert(row?);
        }
    }
    for group_id in affected {
        let has_faces: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM faces WHERE group_id = ?1)",
            params![group_id],
            |r| r.get(0),
        )?;
        if has_faces {
            tx.execute(
                "UPDATE face_groups SET updated_at = ?1 WHERE id = ?2",
                params![now, group_id],
            )?;
            refresh_group_cover(&tx, &group_id, now)?;
        } else {
            tx.execute("DELETE FROM face_groups WHERE id = ?1", params![group_id])?;
        }
    }
    tx.commit()?;
    invalidate_centroid_cache();
    Ok(())
}

/// Drop face rows, scans and rejections whose photo is no longer in the
/// photos table; remove empty groups and repair covers.
pub fn sweep_missing(conn: &Connection) -> anyhow::Result<()> {
    let tx = conn.unchecked_transaction()?;
    let now = crate::db::now_unix();
    let mut affected: HashSet<String> = HashSet::new();
    {
        let mut stmt = tx.prepare(
            "SELECT DISTINCT f.group_id FROM faces f
             LEFT JOIN photos p ON p.path = f.path
             WHERE p.path IS NULL AND f.group_id IS NOT NULL",
        )?;
        let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
        for row in rows {
            affected.insert(row?);
        }
    }
    tx.execute(
        "DELETE FROM faces WHERE path NOT IN (SELECT path FROM photos)",
        [],
    )?;
    tx.execute(
        "DELETE FROM face_scans WHERE path NOT IN (SELECT path FROM photos)",
        [],
    )?;
    tx.execute(
        "DELETE FROM face_rejections WHERE path NOT IN (SELECT path FROM photos)",
        [],
    )?;
    tx.execute(
        "DELETE FROM face_rejections WHERE NOT EXISTS (
            SELECT 1 FROM faces f
            WHERE f.path = face_rejections.path AND f.face_uid = face_rejections.face_uid
         )",
        [],
    )?;
    {
        let mut stmt = tx.prepare(
            "SELECT id FROM face_groups
             WHERE id NOT IN (
                 SELECT DISTINCT group_id FROM faces WHERE group_id IS NOT NULL
             )",
        )?;
        let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
        let mut empty = Vec::new();
        for row in rows {
            empty.push(row?);
        }
        for group_id in empty {
            tx.execute("DELETE FROM face_groups WHERE id = ?1", params![group_id])?;
            affected.insert(group_id);
        }
    }
    {
        let mut stmt = tx.prepare(
            "SELECT g.id FROM face_groups g
             LEFT JOIN faces f
               ON f.path = g.cover_path AND f.face_uid = g.cover_uid AND f.group_id = g.id
             WHERE f.path IS NULL",
        )?;
        let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
        for row in rows {
            affected.insert(row?);
        }
    }
    for group_id in affected {
        refresh_group_cover(&tx, &group_id, now)?;
    }
    tx.commit()?;
    invalidate_centroid_cache();
    Ok(())
}

/// Erase every face row, scan, group and rejection in one drive microdb.
pub fn wipe_drive(conn: &Connection) -> anyhow::Result<()> {
    let tx = conn.unchecked_transaction()?;
    tx.execute("DELETE FROM faces", [])?;
    tx.execute("DELETE FROM face_scans", [])?;
    tx.execute("DELETE FROM face_groups", [])?;
    tx.execute("DELETE FROM face_rejections", [])?;
    tx.commit()?;
    invalidate_centroid_cache();
    Ok(())
}

// --- Lookup helpers for the API layer ---

fn face_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<FaceRow> {
    Ok(FaceRow {
        path: row.get(0)?,
        face_uid: row.get(1)?,
        idx: row.get(2)?,
        size: row.get(3)?,
        mtime: row.get(4)?,
        version: row.get(5)?,
        x1: row.get::<_, f64>(6)? as f32,
        y1: row.get::<_, f64>(7)? as f32,
        x2: row.get::<_, f64>(8)? as f32,
        y2: row.get::<_, f64>(9)? as f32,
        score: row.get::<_, f64>(10)? as f32,
        group_id: row.get(11)?,
    })
}

fn person_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<PersonRow> {
    Ok(PersonRow {
        id: row.get(0)?,
        name: row.get(1)?,
        created_at: row.get(2)?,
        updated_at: row.get(3)?,
    })
}

pub fn local_groups(conn: &Connection, drive_id: &str) -> anyhow::Result<Vec<GroupRow>> {
    let mut stmt = conn.prepare(
        "SELECT g.id, g.pinned, g.created_at, g.updated_at, g.cover_path, g.cover_uid,
                (SELECT COUNT(*) FROM faces f WHERE f.group_id = g.id)
         FROM face_groups g
         ORDER BY g.created_at ASC, g.id ASC",
    )?;
    let rows = stmt.query_map([], |r| {
        Ok(GroupRow {
            id: r.get(0)?,
            drive_id: drive_id.to_string(),
            pinned: r.get::<_, i64>(1)? != 0,
            created_at: r.get(2)?,
            updated_at: r.get(3)?,
            cover_path: r.get(4)?,
            cover_uid: r.get(5)?,
            face_count: r.get::<_, i64>(6)?.max(0) as u64,
        })
    })?;
    Ok(rows.collect::<Result<Vec<_>, _>>()?)
}

pub fn group_faces(
    conn: &Connection,
    group_id: &str,
    limit: Option<usize>,
) -> anyhow::Result<Vec<FaceRow>> {
    let limit = limit.map(|n| n as i64).unwrap_or(-1);
    let mut stmt = conn.prepare(
        "SELECT path, face_uid, idx, size, mtime, version, x1, y1, x2, y2, score, group_id
         FROM faces WHERE group_id = ?1
         ORDER BY path ASC, idx ASC
         LIMIT ?2",
    )?;
    let rows = stmt.query_map(params![group_id, limit], face_from_row)?;
    Ok(rows.collect::<Result<Vec<_>, _>>()?)
}

/// Faces of one photo that still match the current photo row and version.
pub fn photo_faces(conn: &Connection, path: &str) -> anyhow::Result<Vec<FaceRow>> {
    let mut stmt = conn.prepare(
        "SELECT f.path, f.face_uid, f.idx, f.size, f.mtime, f.version,
                f.x1, f.y1, f.x2, f.y2, f.score, f.group_id
         FROM faces f
         JOIN photos p ON p.path = f.path
         WHERE f.path = ?1 AND f.version = ?2
           AND f.size = p.size AND f.mtime = p.mtime
         ORDER BY f.idx ASC, f.face_uid ASC",
    )?;
    let rows = stmt.query_map(params![path, FACE_VERSION], face_from_row)?;
    Ok(rows.collect::<Result<Vec<_>, _>>()?)
}

pub fn house_people(house: &Connection) -> anyhow::Result<Vec<PersonRow>> {
    ensure_house_schema(house)?;
    let mut stmt = house.prepare(
        "SELECT id, name, created_at, updated_at FROM people
         ORDER BY name COLLATE NOCASE ASC, id ASC",
    )?;
    let rows = stmt.query_map([], person_from_row)?;
    Ok(rows.collect::<Result<Vec<_>, _>>()?)
}

pub fn get_person(house: &Connection, person_id: &str) -> anyhow::Result<Option<PersonRow>> {
    ensure_house_schema(house)?;
    Ok(house
        .query_row(
            "SELECT id, name, created_at, updated_at FROM people WHERE id = ?1",
            params![person_id],
            person_from_row,
        )
        .optional()?)
}

pub fn person_links(house: &Connection, person_id: &str) -> anyhow::Result<Vec<PersonLink>> {
    ensure_house_schema(house)?;
    let mut stmt = house.prepare(
        "SELECT person_id, drive_id, group_id FROM person_links
         WHERE person_id = ?1 ORDER BY drive_id ASC, group_id ASC",
    )?;
    let rows = stmt.query_map(params![person_id], |r| {
        Ok(PersonLink {
            person_id: r.get(0)?,
            drive_id: r.get(1)?,
            group_id: r.get(2)?,
        })
    })?;
    Ok(rows.collect::<Result<Vec<_>, _>>()?)
}

pub fn all_person_links(house: &Connection) -> anyhow::Result<Vec<PersonLink>> {
    ensure_house_schema(house)?;
    let mut stmt = house.prepare(
        "SELECT person_id, drive_id, group_id FROM person_links
         ORDER BY person_id ASC, drive_id ASC, group_id ASC",
    )?;
    let rows = stmt.query_map([], |r| {
        Ok(PersonLink {
            person_id: r.get(0)?,
            drive_id: r.get(1)?,
            group_id: r.get(2)?,
        })
    })?;
    Ok(rows.collect::<Result<Vec<_>, _>>()?)
}

pub fn person_hidden_for(house: &Connection, user_id: &str) -> anyhow::Result<Vec<String>> {
    ensure_house_schema(house)?;
    let mut stmt = house
        .prepare("SELECT person_id FROM person_hidden WHERE user_id = ?1 ORDER BY person_id ASC")?;
    let rows = stmt.query_map(params![user_id], |r| r.get::<_, String>(0))?;
    Ok(rows.collect::<Result<Vec<_>, _>>()?)
}

pub fn person_hidden(house: &Connection, user_id: &str, person_id: &str) -> anyhow::Result<bool> {
    ensure_house_schema(house)?;
    let hidden: bool = house.query_row(
        "SELECT EXISTS(SELECT 1 FROM person_hidden WHERE user_id = ?1 AND person_id = ?2)",
        params![user_id, person_id],
        |r| r.get(0),
    )?;
    Ok(hidden)
}

pub fn find_group_owner(
    house: &Connection,
    drive_id: &str,
    group_id: &str,
) -> anyhow::Result<Option<String>> {
    ensure_house_schema(house)?;
    Ok(house
        .query_row(
            "SELECT person_id FROM person_links
             WHERE drive_id = ?1 AND group_id = ?2
             ORDER BY person_id ASC LIMIT 1",
            params![drive_id, group_id],
            |r| r.get(0),
        )
        .optional()?)
}

pub fn set_person_hidden(
    house: &Connection,
    user_id: &str,
    person_id: &str,
    hidden: bool,
) -> anyhow::Result<()> {
    ensure_house_schema(house)?;
    if hidden {
        house.execute(
            "INSERT OR IGNORE INTO person_hidden (user_id, person_id) VALUES (?1, ?2)",
            params![user_id, person_id],
        )?;
    } else {
        house.execute(
            "DELETE FROM person_hidden WHERE user_id = ?1 AND person_id = ?2",
            params![user_id, person_id],
        )?;
    }
    Ok(())
}

/// Hide a person for one user's views (grouping is unchanged).
pub fn hide_person(house: &Connection, user_id: &str, person_id: &str) -> anyhow::Result<()> {
    set_person_hidden(house, user_id, person_id, true)
}

/// Show a previously hidden person for one user again.
pub fn unhide_person(house: &Connection, user_id: &str, person_id: &str) -> anyhow::Result<()> {
    set_person_hidden(house, user_id, person_id, false)
}

fn clean_person_name(name: &str) -> anyhow::Result<String> {
    let trimmed = name.trim();
    anyhow::ensure!(!trimmed.is_empty(), "a person's name must not be empty");
    Ok(trimmed.chars().take(120).collect())
}

/// Create a named person for a local unnamed group (or rename the person it
/// already belongs to) and pin the group.
pub fn create_person_for_group(
    house: &Connection,
    drive_id: &str,
    root: &Path,
    group_id: &str,
    name: &str,
) -> anyhow::Result<PersonRow> {
    let name = clean_person_name(name)?;
    ensure_house_schema(house)?;
    let conn = crate::photos::open_drive_db(root)?;
    let exists: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM face_groups WHERE id = ?1)",
        params![group_id],
        |r| r.get(0),
    )?;
    anyhow::ensure!(exists, "group not found");
    let now = crate::db::now_unix();
    conn.execute(
        "UPDATE face_groups SET pinned = 1, updated_at = ?1 WHERE id = ?2",
        params![now, group_id],
    )?;
    let owner: Option<String> = house
        .query_row(
            "SELECT person_id FROM person_links
             WHERE drive_id = ?1 AND group_id = ?2
             ORDER BY person_id ASC LIMIT 1",
            params![drive_id, group_id],
            |r| r.get(0),
        )
        .optional()?;
    let row = if let Some(person_id) = owner {
        if let Some(existing) = get_person(house, &person_id)? {
            house.execute(
                "UPDATE people SET name = ?1, updated_at = ?2 WHERE id = ?3",
                params![name, now, person_id],
            )?;
            PersonRow {
                name: name.clone(),
                updated_at: now,
                ..existing
            }
        } else {
            house.execute(
                "INSERT INTO people (id, name, created_at, updated_at) VALUES (?1, ?2, ?3, ?3)",
                params![person_id, name, now],
            )?;
            PersonRow {
                id: person_id,
                name,
                created_at: now,
                updated_at: now,
            }
        }
    } else {
        let person_id = uuid::Uuid::new_v4().to_string();
        let tx = house.unchecked_transaction()?;
        tx.execute(
            "INSERT INTO people (id, name, created_at, updated_at) VALUES (?1, ?2, ?3, ?3)",
            params![person_id, name, now],
        )?;
        tx.execute(
            "INSERT OR IGNORE INTO person_links (person_id, drive_id, group_id)
             VALUES (?1, ?2, ?3)",
            params![person_id, drive_id, group_id],
        )?;
        tx.commit()?;
        PersonRow {
            id: person_id,
            name,
            created_at: now,
            updated_at: now,
        }
    };
    invalidate_centroid_cache();
    Ok(row)
}

pub fn rename_person(house: &Connection, person_id: &str, name: &str) -> anyhow::Result<PersonRow> {
    let name = clean_person_name(name)?;
    ensure_house_schema(house)?;
    let now = crate::db::now_unix();
    let updated = house.execute(
        "UPDATE people SET name = ?1, updated_at = ?2 WHERE id = ?3",
        params![name, now, person_id],
    )?;
    anyhow::ensure!(updated > 0, "person not found");
    let Some(row) = get_person(house, person_id)? else {
        anyhow::bail!("person not found");
    };
    Ok(row)
}

/// Pin a local group and link it to an existing person. A group belongs to
/// at most one person, so any other link for that group is removed.
pub fn link_group_to_person(
    house: &Connection,
    drive_id: &str,
    root: &Path,
    group_id: &str,
    person_id: &str,
) -> anyhow::Result<()> {
    ensure_house_schema(house)?;
    anyhow::ensure!(get_person(house, person_id)?.is_some(), "person not found");
    let conn = crate::photos::open_drive_db(root)?;
    let exists: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM face_groups WHERE id = ?1)",
        params![group_id],
        |r| r.get(0),
    )?;
    anyhow::ensure!(exists, "group not found");
    let now = crate::db::now_unix();
    conn.execute(
        "UPDATE face_groups SET pinned = 1, updated_at = ?1 WHERE id = ?2",
        params![now, group_id],
    )?;
    let tx = house.unchecked_transaction()?;
    tx.execute(
        "DELETE FROM person_links
         WHERE drive_id = ?1 AND group_id = ?2 AND person_id != ?3",
        params![drive_id, group_id, person_id],
    )?;
    tx.execute(
        "INSERT OR IGNORE INTO person_links (person_id, drive_id, group_id)
         VALUES (?1, ?2, ?3)",
        params![person_id, drive_id, group_id],
    )?;
    tx.commit()?;
    invalidate_centroid_cache();
    Ok(())
}

/// Merge local groups on one drive by moving the dropped group's faces into
/// the kept group, pinning it and refreshing its cover.
pub fn merge_local_groups(
    conn: &Connection,
    keep_group: &str,
    drop_group: &str,
) -> anyhow::Result<()> {
    if keep_group == drop_group {
        return Ok(());
    }
    let tx = conn.unchecked_transaction()?;
    let now = crate::db::now_unix();
    let exists: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM face_groups WHERE id = ?1)",
        params![keep_group],
        |r| r.get(0),
    )?;
    anyhow::ensure!(exists, "group not found");
    tx.execute(
        "UPDATE faces SET group_id = ?1 WHERE group_id = ?2",
        params![keep_group, drop_group],
    )?;
    tx.execute("DELETE FROM face_groups WHERE id = ?1", params![drop_group])?;
    tx.execute(
        "UPDATE face_groups SET pinned = 1, updated_at = ?1 WHERE id = ?2",
        params![now, keep_group],
    )?;
    refresh_group_cover(&tx, keep_group, now)?;
    tx.commit()?;
    invalidate_centroid_cache();
    Ok(())
}

/// Merge people into `keep_id`: relink their groups, pin every affected
/// group on its drive, carry rejections over, and delete the merged people
/// rows and their per-user hides.
pub fn merge_people(
    house: &Connection,
    mounts: &[(String, PathBuf)],
    keep_id: &str,
    merge_ids: &[String],
) -> anyhow::Result<Vec<PersonLink>> {
    ensure_house_schema(house)?;
    anyhow::ensure!(get_person(house, keep_id)?.is_some(), "person not found");
    let mut merged: Vec<String> = Vec::new();
    for id in merge_ids {
        if id == keep_id || merged.contains(id) {
            continue;
        }
        if get_person(house, id)?.is_some() {
            merged.push(id.clone());
        }
    }
    if merged.is_empty() {
        return person_links(house, keep_id);
    }
    let now = crate::db::now_unix();
    let mut keep_links = person_links(house, keep_id)?;
    let mut merged_links: Vec<PersonLink> = Vec::new();
    for id in &merged {
        for link in person_links(house, id)? {
            if !keep_links
                .iter()
                .any(|l| l.drive_id == link.drive_id && l.group_id == link.group_id)
            {
                keep_links.push(PersonLink {
                    person_id: keep_id.to_string(),
                    drive_id: link.drive_id.clone(),
                    group_id: link.group_id.clone(),
                });
            }
            merged_links.push(link);
        }
    }
    let mut pin_by_drive: HashMap<String, Vec<String>> = HashMap::new();
    for link in &keep_links {
        pin_by_drive
            .entry(link.drive_id.clone())
            .or_default()
            .push(link.group_id.clone());
    }
    for drive_id in pin_by_drive.keys() {
        anyhow::ensure!(
            mounts
                .iter()
                .any(|(id, _)| id.as_str() == drive_id.as_str()),
            "drive {drive_id} is not connected"
        );
    }
    for (drive_id, root) in mounts {
        let pin_groups = pin_by_drive.get(drive_id);
        let conn = match crate::photos::open_drive_db(root) {
            Ok(conn) => conn,
            Err(err) if pin_groups.is_some() => {
                return Err(err).with_context(|| format!("could not open drive {drive_id}"));
            }
            Err(_) => continue,
        };
        let tx = conn.unchecked_transaction()?;
        if let Some(group_ids) = pin_groups {
            for group_id in group_ids {
                tx.execute(
                    "UPDATE face_groups SET pinned = 1, updated_at = ?1 WHERE id = ?2",
                    params![now, group_id],
                )?;
            }
        }
        for merge_id in &merged {
            tx.execute(
                "INSERT OR IGNORE INTO face_rejections (person_id, path, face_uid, created_at)
                 SELECT ?1, path, face_uid, created_at FROM face_rejections
                 WHERE person_id = ?2",
                params![keep_id, merge_id],
            )?;
            tx.execute(
                "DELETE FROM face_rejections WHERE person_id = ?1",
                params![merge_id],
            )?;
        }
        tx.commit()?;
    }
    let tx = house.unchecked_transaction()?;
    for link in &merged_links {
        tx.execute(
            "INSERT OR IGNORE INTO person_links (person_id, drive_id, group_id)
             VALUES (?1, ?2, ?3)",
            params![keep_id, link.drive_id, link.group_id],
        )?;
    }
    for id in &merged {
        tx.execute("DELETE FROM person_links WHERE person_id = ?1", params![id])?;
        tx.execute(
            "DELETE FROM person_hidden WHERE person_id = ?1",
            params![id],
        )?;
        tx.execute("DELETE FROM people WHERE id = ?1", params![id])?;
    }
    tx.execute(
        "UPDATE people SET updated_at = ?1 WHERE id = ?2",
        params![now, keep_id],
    )?;
    tx.commit()?;
    invalidate_centroid_cache();
    person_links(house, keep_id)
}

/// Move selected faces on one drive into a new pinned local group. Their
/// old groups are pinned too; empty old groups are removed.
pub fn split_faces(
    conn: &Connection,
    faces: &[(String, String)],
) -> anyhow::Result<Option<String>> {
    if faces.is_empty() {
        return Ok(None);
    }
    let mut refs: Vec<(String, String)> = Vec::new();
    let mut seen: HashSet<(String, String)> = HashSet::new();
    for (path, face_uid) in faces {
        let key = (path.clone(), face_uid.clone());
        if seen.insert(key.clone()) {
            refs.push(key);
        }
    }
    let tx = conn.unchecked_transaction()?;
    let now = crate::db::now_unix();
    let mut matched: Vec<(String, String, Option<String>)> = Vec::new();
    {
        let mut stmt =
            tx.prepare("SELECT group_id FROM faces WHERE path = ?1 AND face_uid = ?2")?;
        for (path, face_uid) in &refs {
            let group: Option<Option<String>> = stmt
                .query_row(params![path, face_uid], |r| r.get(0))
                .optional()?;
            if let Some(group_id) = group {
                matched.push((path.clone(), face_uid.clone(), group_id));
            }
        }
    }
    if matched.is_empty() {
        return Ok(None);
    }
    let new_id = uuid::Uuid::new_v4().to_string();
    tx.execute(
        "INSERT INTO face_groups (id, pinned, created_at, updated_at, cover_path, cover_uid)
         VALUES (?1, 1, ?2, ?2, '', '')",
        params![new_id, now],
    )?;
    let mut old_groups: HashSet<String> = HashSet::new();
    {
        let mut update =
            tx.prepare("UPDATE faces SET group_id = ?1 WHERE path = ?2 AND face_uid = ?3")?;
        for (path, face_uid, old_group) in &matched {
            update.execute(params![new_id, path, face_uid])?;
            if let Some(old_group) = old_group {
                old_groups.insert(old_group.clone());
            }
        }
    }
    for group_id in &old_groups {
        tx.execute(
            "UPDATE face_groups SET pinned = 1, updated_at = ?1 WHERE id = ?2",
            params![now, group_id],
        )?;
        let has_faces: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM faces WHERE group_id = ?1)",
            params![group_id],
            |r| r.get(0),
        )?;
        if has_faces {
            refresh_group_cover(&tx, group_id, now)?;
        } else {
            tx.execute("DELETE FROM face_groups WHERE id = ?1", params![group_id])?;
        }
    }
    refresh_group_cover(&tx, &new_id, now)?;
    tx.commit()?;
    invalidate_centroid_cache();
    Ok(Some(new_id))
}

/// Split faces across mounted drives; returns each drive's new pinned group
/// `(drive_id, group_id)`.
pub fn split_faces_across_mounts(
    mounts: &[(String, PathBuf)],
    refs: &[FaceRef],
) -> anyhow::Result<Vec<(String, String)>> {
    let mut by_drive: BTreeMap<String, Vec<(String, String)>> = BTreeMap::new();
    for face in refs {
        by_drive
            .entry(face.drive_id.clone())
            .or_default()
            .push((face.path.clone(), face.face_uid.clone()));
    }
    let mut out = Vec::new();
    for (drive_id, faces) in by_drive {
        let Some((_, root)) = mounts
            .iter()
            .find(|(id, _)| id.as_str() == drive_id.as_str())
        else {
            anyhow::bail!("drive {drive_id} is not connected");
        };
        let conn = crate::photos::open_drive_db(root)
            .with_context(|| format!("could not open drive {drive_id}"))?;
        if let Some(group_id) = split_faces(&conn, &faces)? {
            out.push((drive_id, group_id));
        }
    }
    Ok(out)
}

/// Detach one face from a person: remove it from its local group (leaving it
/// ungrouped), pin the old group, and record a rejection so the person is
/// never offered this face again.
pub fn detach_face_from_person(
    conn: &Connection,
    person_id: &str,
    path: &str,
    face_uid: &str,
) -> anyhow::Result<()> {
    let tx = conn.unchecked_transaction()?;
    let now = crate::db::now_unix();
    let row: Option<Option<String>> = tx
        .query_row(
            "SELECT group_id FROM faces WHERE path = ?1 AND face_uid = ?2",
            params![path, face_uid],
            |r| r.get(0),
        )
        .optional()?;
    let group = row.ok_or_else(|| anyhow::anyhow!("face not found"))?;
    if let Some(group_id) = group {
        tx.execute(
            "UPDATE faces SET group_id = NULL WHERE path = ?1 AND face_uid = ?2",
            params![path, face_uid],
        )?;
        tx.execute(
            "UPDATE face_groups SET pinned = 1, updated_at = ?1 WHERE id = ?2",
            params![now, group_id],
        )?;
        let has_faces: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM faces WHERE group_id = ?1)",
            params![group_id],
            |r| r.get(0),
        )?;
        if has_faces {
            refresh_group_cover(&tx, &group_id, now)?;
        } else {
            tx.execute("DELETE FROM face_groups WHERE id = ?1", params![group_id])?;
        }
    }
    tx.execute(
        "INSERT OR IGNORE INTO face_rejections (person_id, path, face_uid, created_at)
         VALUES (?1, ?2, ?3, ?4)",
        params![person_id, path, face_uid, now],
    )?;
    tx.commit()?;
    invalidate_centroid_cache();
    Ok(())
}

fn known_drive_ids(house: &Connection) -> anyhow::Result<Vec<String>> {
    let mut ids: BTreeSet<String> = BTreeSet::new();
    for sql in [
        "SELECT DISTINCT drive_id FROM person_links",
        "SELECT drive_id FROM person_wipe_pending",
    ] {
        let mut stmt = house.prepare(sql)?;
        let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
        for row in rows {
            ids.insert(row?);
        }
    }
    let has_drives: bool = house
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'drives')",
            [],
            |r| r.get(0),
        )
        .unwrap_or(false);
    if has_drives {
        let mut stmt = house.prepare("SELECT id FROM drives")?;
        let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
        for row in rows {
            ids.insert(row?);
        }
    }
    Ok(ids.into_iter().collect())
}

fn upsert_pending_wipe(house: &Connection, drive_id: &str, now: i64) -> anyhow::Result<()> {
    house.execute(
        "INSERT INTO person_wipe_pending (drive_id, requested_at) VALUES (?1, ?2)
         ON CONFLICT(drive_id) DO UPDATE SET requested_at = excluded.requested_at",
        params![drive_id, now],
    )?;
    Ok(())
}

/// Erase face data on every currently writable mounted drive and erase all
/// house names, links and hides. Drives that are offline, locked or
/// read-only stay in `person_wipe_pending` and are returned; the feature is
/// left turned off.
pub fn delete_all_face_data(
    house: &Connection,
    mounts: &[(String, PathBuf)],
) -> anyhow::Result<Vec<String>> {
    ensure_house_schema(house)?;
    let now = crate::db::now_unix();
    let mut candidates: BTreeSet<String> = mounts.iter().map(|(id, _)| id.clone()).collect();
    for id in known_drive_ids(house)? {
        candidates.insert(id);
    }
    let roots: HashMap<&str, &PathBuf> = mounts
        .iter()
        .map(|(id, root)| (id.as_str(), root))
        .collect();
    let mut pending = Vec::new();
    for drive_id in candidates {
        let result = match roots.get(drive_id.as_str()) {
            Some(root) => {
                crate::photos::open_drive_db(root.as_path()).and_then(|conn| wipe_drive(&conn))
            }
            None => Err(anyhow::anyhow!("drive is not connected")),
        };
        match result {
            Ok(()) => {
                house.execute(
                    "DELETE FROM person_wipe_pending WHERE drive_id = ?1",
                    params![drive_id],
                )?;
            }
            Err(err) => {
                tracing::warn!(
                    drive_id = %drive_id,
                    error = %err,
                    "face data could not be erased now; will retry when the drive is writable"
                );
                upsert_pending_wipe(house, &drive_id, now)?;
                pending.push(drive_id);
            }
        }
    }
    let tx = house.unchecked_transaction()?;
    tx.execute("DELETE FROM people", [])?;
    tx.execute("DELETE FROM person_links", [])?;
    tx.execute("DELETE FROM person_hidden", [])?;
    tx.commit()?;
    set_enabled_in_db(house, false)?;
    invalidate_centroid_cache();
    Ok(pending)
}

/// Run pending face-data wipes for drives that are now mounted and writable.
/// Returns the drive ids still pending after this pass.
pub fn run_pending_wipes(
    house_conn: &Connection,
    mounts: &[(String, PathBuf)],
) -> anyhow::Result<Vec<String>> {
    ensure_house_schema(house_conn)?;
    let pending: Vec<String> = {
        let mut stmt =
            house_conn.prepare("SELECT drive_id FROM person_wipe_pending ORDER BY drive_id ASC")?;
        let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
        rows.collect::<Result<Vec<_>, _>>()?
    };
    let roots: HashMap<&str, &PathBuf> = mounts
        .iter()
        .map(|(id, root)| (id.as_str(), root))
        .collect();
    let mut still_pending = Vec::new();
    for drive_id in pending {
        let Some(root) = roots.get(drive_id.as_str()) else {
            still_pending.push(drive_id);
            continue;
        };
        match crate::photos::open_drive_db(root.as_path()).and_then(|conn| wipe_drive(&conn)) {
            Ok(()) => {
                house_conn.execute(
                    "DELETE FROM person_wipe_pending WHERE drive_id = ?1",
                    params![drive_id],
                )?;
            }
            Err(err) => {
                tracing::debug!(
                    drive_id = %drive_id,
                    error = %err,
                    "pending face-data wipe still waiting"
                );
                still_pending.push(drive_id);
            }
        }
    }
    Ok(still_pending)
}

/// Drive ids still waiting for a face-data wipe.
pub fn pending_wipes(house: &Connection) -> anyhow::Result<Vec<String>> {
    ensure_house_schema(house)?;
    let mut stmt =
        house.prepare("SELECT drive_id FROM person_wipe_pending ORDER BY drive_id ASC")?;
    let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
    Ok(rows.collect::<Result<Vec<_>, _>>()?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use luna_core::marker::Marker;
    use tempfile::tempdir;

    fn drive_conn(dir: &Path, id: &str) -> crate::drives::drive_db::DriveConn {
        let marker = Marker::new(id, "D");
        let prefix = luna_core::marker::pick_prefix(dir).unwrap();
        crate::drives::drive_db::create(dir, &marker, &prefix).unwrap()
    }

    fn embedding(seed: usize) -> Vec<f32> {
        let mut vector = vec![0.0; 8];
        vector[seed] = 1.0;
        vector
    }

    fn detected(seed: usize, x: f32) -> DetectedFace {
        DetectedFace {
            x1: x,
            y1: 0.1,
            x2: x + 0.2,
            y2: 0.3,
            score: 0.9,
            embedding: embedding(seed),
        }
    }

    #[test]
    fn iou_assignment_is_one_to_one_and_prefers_highest_overlap() {
        let old = vec![
            OldFace {
                face_uid: "a".into(),
                x1: 0.0,
                y1: 0.0,
                x2: 0.2,
                y2: 0.2,
                group_id: Some("g".into()),
                pinned: true,
            },
            OldFace {
                face_uid: "b".into(),
                x1: 0.5,
                y1: 0.0,
                x2: 0.7,
                y2: 0.2,
                group_id: Some("g".into()),
                pinned: true,
            },
        ];
        // The exact-overlap detection wins old face "a"; the slightly
        // shifted detection is left unassigned rather than double-matching.
        let boxes = vec![(0.01, 0.0, 0.21, 0.2), (0.0, 0.0, 0.2, 0.2)];
        let matches = match_protected_faces(&old, &boxes);
        assert_eq!(matches.len(), 1);
        assert_eq!(*matches.get(&1).unwrap(), 0);
        assert!(!matches.contains_key(&0));
    }

    #[test]
    fn pending_scan_skips_videos_mailbak_and_internal_folders() {
        let dir = tempdir().unwrap();
        let root = dir.path().join("drive");
        std::fs::create_dir(&root).unwrap();
        let conn = drive_conn(&root, "d1");
        for (path, kind) in [
            ("a.jpg", "image"),
            ("b.jpg", "image"),
            ("c.mp4", "video"),
            ("mail.lunamailbak/att.jpg", "image"),
            (".luna-abc/thumbs/x.jpg", "image"),
        ] {
            conn.execute(
                "INSERT INTO photos (path, name, size, mtime, taken_at, kind)
                 VALUES (?1, ?1, 10, 1, 1, ?2)",
                params![path, kind],
            )
            .unwrap();
        }
        let pending = list_pending(&conn, 10).unwrap();
        let paths: Vec<&str> = pending.iter().map(|p| p.path.as_str()).collect();
        assert_eq!(paths, ["a.jpg", "b.jpg"]);
        assert_eq!(pending_count(&conn).unwrap(), 2);
    }

    #[test]
    fn store_scan_groups_and_preserves_pinned_faces_across_rescan() {
        let dir = tempdir().unwrap();
        let root = dir.path().join("drive");
        std::fs::create_dir(&root).unwrap();
        let conn = drive_conn(&root, "d1");
        conn.execute(
            "INSERT INTO photos (path, name, size, mtime, kind)
             VALUES ('a.jpg', 'a.jpg', 10, 1, 'image')",
            [],
        )
        .unwrap();
        let photo = ScanPhoto {
            path: "a.jpg".into(),
            size: 10,
            mtime: 1,
        };
        let faces = vec![detected(0, 0.1), detected(0, 0.5)];
        store_scan(&conn, None, &[], "d1", &root, &photo, &faces).unwrap();
        let groups = local_groups(&conn, "d1").unwrap();
        assert_eq!(groups.len(), 1);
        assert_eq!(groups[0].face_count, 2);
        let before: Vec<(String, String)> = {
            let mut stmt = conn
                .prepare("SELECT path, face_uid FROM faces ORDER BY idx")
                .unwrap();
            let rows = stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?))).unwrap();
            rows.map(Result::unwrap).collect()
        };

        // Unpinned groups are not preserved across a rescan.
        store_scan(&conn, None, &[], "d1", &root, &photo, &faces).unwrap();
        let after_unpinned: Vec<(String, String)> = {
            let mut stmt = conn
                .prepare("SELECT path, face_uid FROM faces ORDER BY idx")
                .unwrap();
            let rows = stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?))).unwrap();
            rows.map(Result::unwrap).collect()
        };
        assert_ne!(before, after_unpinned);

        // A pinned group keeps its face uids and group across a rescan.
        conn.execute("UPDATE face_groups SET pinned = 1", [])
            .unwrap();
        let group_id = local_groups(&conn, "d1").unwrap()[0].id.clone();
        let pinned_before: Vec<String> = {
            let mut stmt = conn
                .prepare("SELECT face_uid FROM faces ORDER BY idx")
                .unwrap();
            let rows = stmt.query_map([], |r| r.get::<_, String>(0)).unwrap();
            rows.map(Result::unwrap).collect()
        };
        let shifted = vec![detected(0, 0.11), detected(0, 0.51)];
        store_scan(&conn, None, &[], "d1", &root, &photo, &shifted).unwrap();
        let pinned_after: Vec<String> = {
            let mut stmt = conn
                .prepare("SELECT face_uid FROM faces ORDER BY idx")
                .unwrap();
            let rows = stmt.query_map([], |r| r.get::<_, String>(0)).unwrap();
            rows.map(Result::unwrap).collect()
        };
        assert_eq!(pinned_before, pinned_after);
        let group_after: String = conn
            .query_row("SELECT group_id FROM faces LIMIT 1", [], |r| r.get(0))
            .unwrap();
        assert_eq!(group_after, group_id);

        store_scan(&conn, None, &[], "d1", &root, &photo, &[]).unwrap();
        assert!(local_groups(&conn, "d1").unwrap().is_empty());
        let count: i64 = conn
            .query_row(
                "SELECT count FROM face_scans WHERE path = 'a.jpg'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(count, 0);
    }

    #[test]
    fn apply_work_batches_scans_and_failures() {
        let dir = tempdir().unwrap();
        let root = dir.path().join("drive");
        std::fs::create_dir(&root).unwrap();
        let conn = drive_conn(&root, "d1");
        for path in ["a.jpg", "b.jpg", "c.jpg"] {
            conn.execute(
                "INSERT INTO photos (path, name, size, mtime, kind)
                 VALUES (?1, ?1, 10, 1, 'image')",
                params![path],
            )
            .unwrap();
        }
        let photo = |path: &str| ScanPhoto {
            path: path.into(),
            size: 10,
            mtime: 1,
        };
        let work = vec![
            FaceWork::Scan {
                photo: photo("a.jpg"),
                faces: vec![detected(0, 0.1)],
            },
            FaceWork::Failure {
                photo: photo("b.jpg"),
                error: "could not decode thumbnail".into(),
            },
            FaceWork::Scan {
                photo: photo("c.jpg"),
                faces: vec![detected(0, 0.5)],
            },
        ];
        let results = apply_work(&conn, None, &[], "d1", &root, &work);
        assert_eq!(results.len(), 3);
        assert!(results.into_iter().all(|r| r.is_ok()));
        let scans = |path: &str| -> (Option<i64>, String) {
            conn.query_row(
                "SELECT count, error FROM face_scans WHERE path = ?1",
                params![path],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap()
        };
        assert_eq!(scans("a.jpg"), (Some(1), String::new()));
        assert_eq!(scans("c.jpg"), (Some(1), String::new()));
        let (count, error) = scans("b.jpg");
        assert_eq!(count, None);
        assert_eq!(error, "could not decode thumbnail");
        let faces: i64 = conn
            .query_row("SELECT COUNT(*) FROM faces", [], |r| r.get(0))
            .unwrap();
        assert_eq!(faces, 2);
    }

    #[test]
    fn cleanup_rename_and_corrections_keep_groups_consistent() {
        let dir = tempdir().unwrap();
        let root = dir.path().join("drive");
        std::fs::create_dir(&root).unwrap();
        let conn = drive_conn(&root, "d1");
        conn.execute(
            "INSERT INTO photos (path, name, size, mtime, kind)
             VALUES ('a.jpg', 'a.jpg', 10, 1, 'image')",
            [],
        )
        .unwrap();
        let photo = ScanPhoto {
            path: "a.jpg".into(),
            size: 10,
            mtime: 1,
        };
        store_scan(
            &conn,
            None,
            &[],
            "d1",
            &root,
            &photo,
            &[detected(0, 0.1), detected(1, 0.5)],
        )
        .unwrap();
        let groups = local_groups(&conn, "d1").unwrap();
        assert_eq!(groups.len(), 2);
        let keep = groups[0].id.clone();
        let drop = groups[1].id.clone();
        merge_local_groups(&conn, &keep, &drop).unwrap();
        assert_eq!(local_groups(&conn, "d1").unwrap().len(), 1);
        let faces = group_faces(&conn, &keep, None).unwrap();
        assert_eq!(faces.len(), 2);
        let face_uid = faces[0].face_uid.clone();

        rename_photo(&conn, "a.jpg", "b.jpg").unwrap();
        conn.execute(
            "UPDATE photos SET path = 'b.jpg', name = 'b.jpg' WHERE path = 'a.jpg'",
            [],
        )
        .unwrap();
        let moved = photo_faces(&conn, "b.jpg").unwrap();
        assert_eq!(moved.len(), 2);
        assert_eq!(moved[0].face_uid, face_uid);

        detach_face_from_person(&conn, "p1", "b.jpg", &face_uid).unwrap();
        let remaining = group_faces(&conn, &keep, None).unwrap();
        assert_eq!(remaining.len(), 1);
        let detached: Option<String> = conn
            .query_row(
                "SELECT group_id FROM faces WHERE path = 'b.jpg' AND face_uid = ?1",
                params![face_uid],
                |r| r.get(0),
            )
            .unwrap();
        assert!(detached.is_none());
        let rejected: bool = conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM face_rejections
                 WHERE person_id = 'p1' AND path = 'b.jpg' AND face_uid = ?1)",
                params![face_uid],
                |r| r.get(0),
            )
            .unwrap();
        assert!(rejected);

        cleanup_photo(&conn, "b.jpg").unwrap();
        assert!(local_groups(&conn, "d1").unwrap().is_empty());
    }

    #[test]
    fn person_filter_requires_every_selected_person() {
        let dir = tempdir().unwrap();
        let root = dir.path().join("drive");
        std::fs::create_dir(&root).unwrap();
        let conn = drive_conn(&root, "d1");
        for path in ["a.jpg", "b.jpg", "c.jpg"] {
            conn.execute(
                "INSERT INTO photos (path, name, size, mtime, kind)
                 VALUES (?1, ?1, 10, 1, 'image')",
                params![path],
            )
            .unwrap();
        }
        let scan = |path: &str, seeds: &[usize]| {
            let faces: Vec<DetectedFace> = seeds
                .iter()
                .enumerate()
                .map(|(i, seed)| detected(*seed, 0.1 + i as f32 * 0.4))
                .collect();
            store_scan(
                &conn,
                None,
                &[],
                "d1",
                &root,
                &ScanPhoto {
                    path: path.into(),
                    size: 10,
                    mtime: 1,
                },
                &faces,
            )
            .unwrap();
        };
        scan("a.jpg", &[0]);
        scan("b.jpg", &[0, 1]);
        scan("c.jpg", &[1]);
        let group_of = |path: &str, idx: i64| -> String {
            conn.query_row(
                "SELECT group_id FROM faces WHERE path = ?1 AND idx = ?2",
                params![path, idx],
                |r| r.get(0),
            )
            .unwrap()
        };
        let g0 = group_of("a.jpg", 0);
        let g1 = group_of("c.jpg", 0);
        let mounts = vec![("d1".to_string(), root.clone())];
        let central = Connection::open_in_memory().unwrap();
        crate::db::ensure_album_schema(&central).unwrap();
        let ids = |groups: Vec<Vec<(String, String)>>| -> Vec<String> {
            let filter = crate::photos::ListFilter {
                person_groups: groups,
                ..Default::default()
            };
            let mut paths: Vec<String> =
                crate::photos::list_photos(&central, &mounts, None, &filter, 50, 0)
                    .unwrap()
                    .items
                    .into_iter()
                    .map(|p| p.path)
                    .collect();
            paths.sort();
            paths
        };
        assert_eq!(
            ids(vec![vec![("d1".into(), g0.clone())]]),
            ["a.jpg", "b.jpg"]
        );
        assert_eq!(
            ids(vec![
                vec![("d1".into(), g0.clone())],
                vec![("d1".into(), g1.clone())]
            ]),
            ["b.jpg"]
        );
        assert!(ids(vec![vec![("d1".into(), "missing".into())]]).is_empty());
        let filter = crate::photos::ListFilter {
            person_groups: vec![vec![("d1".into(), g0)]],
            ..Default::default()
        };
        let page = crate::photos::list_photos(&central, &mounts, None, &filter, 50, 0).unwrap();
        assert!(page.items.iter().all(|p| {
            p.search_match.as_ref().map(|m| m.kind) == Some(crate::photos::PhotoMatchKind::Filter)
        }));
    }

    #[test]
    fn house_people_links_hides_and_split() {
        let dir = tempdir().unwrap();
        let root = dir.path().join("drive");
        std::fs::create_dir(&root).unwrap();
        let conn = drive_conn(&root, "d1");
        conn.execute(
            "INSERT INTO photos (path, name, size, mtime, kind)
             VALUES ('a.jpg', 'a.jpg', 10, 1, 'image')",
            [],
        )
        .unwrap();
        let photo = ScanPhoto {
            path: "a.jpg".into(),
            size: 10,
            mtime: 1,
        };
        store_scan(
            &conn,
            None,
            &[],
            "d1",
            &root,
            &photo,
            &[detected(0, 0.1), detected(1, 0.5)],
        )
        .unwrap();
        let house = crate::db::open(&dir.path().join("luna.db")).unwrap();
        ensure_house_schema(&house).unwrap();
        let groups = local_groups(&conn, "d1").unwrap();
        let person = create_person_for_group(&house, "d1", &root, &groups[0].id, "Emma").unwrap();
        assert_eq!(person.name, "Emma");
        assert_eq!(
            find_group_owner(&house, "d1", &groups[0].id).unwrap(),
            Some(person.id.clone())
        );
        let renamed = rename_person(&house, &person.id, "Em").unwrap();
        assert_eq!(renamed.name, "Em");
        set_person_hidden(&house, "u1", &person.id, true).unwrap();
        assert!(
            person_hidden_for(&house, "u1")
                .unwrap()
                .contains(&person.id)
        );
        assert!(person_hidden(&house, "u1", &person.id).unwrap());
        set_person_hidden(&house, "u1", &person.id, false).unwrap();
        let faces = group_faces(&conn, &groups[0].id, None).unwrap();
        let second = split_faces(&conn, &[(faces[0].path.clone(), faces[0].face_uid.clone())])
            .unwrap()
            .unwrap();
        let new_faces = group_faces(&conn, &second, None).unwrap();
        assert_eq!(new_faces.len(), 1);
        let groups = local_groups(&conn, "d1").unwrap();
        assert!(groups.iter().any(|g| g.id == second && g.pinned));
    }
}
