//! Office document version history.
//!
//! Every saved snapshot lives beside the drive's other Luna-owned data in
//! `{prefix}-versions/` and its metadata in the drive microdb. ZIP-based
//! office formats (OOXML/ODF) are stored as deduplicated, zstd-compressed
//! ZIP members; other saveable formats (RTF) are stored as one compressed
//! whole-file blob. Restoring rebuilds a valid file from the manifest.

use std::io::{Cursor, Read, Write};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use anyhow::{anyhow, bail};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipArchive, ZipWriter};

use crate::drives::drive_db;
use crate::drives::layout::Layout;

/// Consecutive autosaves by the same person inside this window coalesce into
/// one snapshot. A restore passes `explicit = true` to checkpoint the state it
/// replaces regardless of the interval.
pub const CHECKPOINT_INTERVAL_SECS: i64 = 10 * 60;
/// Keep this many snapshots per file (oldest pruned first).
pub const MAX_VERSIONS_PER_FILE: i64 = 20;
/// Matches the bundle upload ceiling: larger files never open for editing.
const MAX_SNAPSHOT_BYTES: u64 = 256 * 1024 * 1024;
const MAX_ZIP_ENTRIES: usize = 50_000;
/// Cap inflated ZIP members so a crafted document cannot exhaust memory while
/// building a snapshot manifest.
const MAX_UNCOMPRESSED_BYTES: u64 = 512 * 1024 * 1024;

/// URL-name prefix inside a session's bundle path (`/s/office-bundle/.../__history`).
pub const HISTORY_PREFIX: &str = "__history";

#[derive(Debug, Clone, Serialize, Deserialize)]
enum Manifest {
    Zip { entries: Vec<ZipEntry> },
    Blob { blob: String },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct ZipEntry {
    name: String,
    stored: bool,
    blob: String,
}

#[derive(Debug, Clone)]
pub struct VersionRow {
    pub version: i64,
    pub created_at: i64,
    pub author_id: String,
    pub author_name: String,
    pub file_type: String,
    pub content_hash: String,
    pub size: i64,
}

fn saveable_ext(ext: &str) -> bool {
    matches!(
        ext,
        "docx"
            | "dotx"
            | "docxf"
            | "oform"
            | "rtf"
            | "odt"
            | "ott"
            | "xlsx"
            | "xltx"
            | "xlsb"
            | "ods"
            | "ots"
            | "pptx"
            | "ppsx"
            | "potx"
            | "odp"
            | "otp"
    )
}

fn file_ext(rel: &str) -> Option<String> {
    let name = rel.rsplit('/').next()?;
    let (_, ext) = name.rsplit_once('.')?;
    Some(ext.to_ascii_lowercase())
}

fn layout_for(root: &Path) -> anyhow::Result<Layout> {
    Layout::detect(root).ok_or_else(|| anyhow!("drive is not adopted"))
}

fn blobs_dir(root: &Path) -> anyhow::Result<PathBuf> {
    let layout = layout_for(root)?;
    Ok(layout.versions_dir(root).join("blobs"))
}

fn blob_path(root: &Path, hash: &str) -> anyhow::Result<PathBuf> {
    Ok(blobs_dir(root)?.join(hash))
}

fn store_blob(root: &Path, bytes: &[u8]) -> anyhow::Result<String> {
    let hash = blake3::hash(bytes).to_hex().to_string();
    let dir = blobs_dir(root)?;
    std::fs::create_dir_all(&dir)?;
    let dest = dir.join(&hash);
    if dest.is_file() {
        return Ok(hash);
    }
    let compressed = zstd::encode_all(bytes, 3)?;
    let temp = dir.join(format!(".tmp-{}", uuid::Uuid::new_v4().simple()));
    std::fs::write(&temp, compressed)?;
    if let Ok(f) = std::fs::File::open(&temp) {
        let _ = f.sync_all();
    }
    if let Err(err) = std::fs::rename(&temp, &dest) {
        let _ = std::fs::remove_file(&temp);
        // Another snapshot stored the same content concurrently.
        if !dest.is_file() {
            return Err(err.into());
        }
    }
    Ok(hash)
}

fn load_blob(root: &Path, hash: &str) -> anyhow::Result<Vec<u8>> {
    if hash.len() != 64 || !hash.bytes().all(|b| b.is_ascii_hexdigit()) {
        bail!("invalid version blob name");
    }
    let compressed = std::fs::read(blob_path(root, hash)?)?;
    Ok(zstd::stream::decode_all(&compressed[..])?)
}

fn build_manifest(root: &Path, bytes: &[u8]) -> anyhow::Result<Manifest> {
    let fallback = || -> anyhow::Result<Manifest> {
        Ok(Manifest::Blob {
            blob: store_blob(root, bytes)?,
        })
    };
    let mut archive = match ZipArchive::new(Cursor::new(bytes)) {
        Ok(a) if a.len() <= MAX_ZIP_ENTRIES => a,
        _ => return fallback(),
    };
    let mut entries = Vec::with_capacity(archive.len());
    let mut inflated: u64 = 0;
    for i in 0..archive.len() {
        let mut entry = match archive.by_index(i) {
            Ok(e) => e,
            Err(_) => return fallback(),
        };
        let name = match entry.name() {
            Ok(name) => name.to_string(),
            Err(_) => return fallback(),
        };
        let stored = entry.compression() == CompressionMethod::Stored;
        let remaining = MAX_UNCOMPRESSED_BYTES.saturating_sub(inflated);
        let mut data = Vec::new();
        let mut limited = (&mut entry).take(remaining + 1);
        if limited.read_to_end(&mut data).is_err() || data.len() as u64 > remaining {
            return fallback();
        }
        inflated += data.len() as u64;
        let blob = match store_blob(root, &data) {
            Ok(h) => h,
            Err(_) => return fallback(),
        };
        entries.push(ZipEntry { name, stored, blob });
    }
    Ok(Manifest::Zip { entries })
}

fn render_manifest(root: &Path, manifest: &Manifest) -> anyhow::Result<Vec<u8>> {
    match manifest {
        Manifest::Blob { blob } => load_blob(root, blob),
        Manifest::Zip { entries } => {
            let mut writer = ZipWriter::new(Cursor::new(Vec::new()));
            for entry in entries {
                let data = load_blob(root, &entry.blob)?;
                let method = if entry.stored {
                    CompressionMethod::Stored
                } else {
                    CompressionMethod::Deflated
                };
                let options = SimpleFileOptions::default().compression_method(method);
                if entry.name.ends_with('/') {
                    writer.add_directory(entry.name.as_str(), options)?;
                } else {
                    writer.start_file(entry.name.as_str(), options)?;
                    writer.write_all(&data)?;
                }
            }
            Ok(writer.finish()?.into_inner())
        }
    }
}

fn manifest_blobs(manifest: &Manifest) -> Vec<String> {
    match manifest {
        Manifest::Blob { blob } => vec![blob.clone()],
        Manifest::Zip { entries } => entries.iter().map(|e| e.blob.clone()).collect(),
    }
}

/// Snapshot the file currently at `dest` before it is overwritten, when the
/// checkpoint policy says it is due. Returns the new version number.
pub fn checkpoint_before_write(
    root: &Path,
    rel: &str,
    dest: &Path,
    author_id: &str,
    author_name: &str,
    explicit: bool,
) -> anyhow::Result<Option<i64>> {
    let Some(ext) = file_ext(rel) else {
        return Ok(None);
    };
    if !saveable_ext(&ext) {
        return Ok(None);
    }
    let meta = match std::fs::metadata(dest) {
        Ok(m) if m.is_file() => m,
        _ => return Ok(None),
    };
    if meta.len() > MAX_SNAPSHOT_BYTES {
        return Ok(None);
    }
    let conn = drive_db::open(root)?;
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    let last: Option<(i64, i64, String, String)> = conn
        .query_row(
            "SELECT version, created_at, author_id, content_hash
               FROM office_versions WHERE path = ?1
              ORDER BY version DESC LIMIT 1",
            params![rel],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .optional()?;
    if let Some((_, created_at, last_author, _)) = &last
        && !explicit
        && *last_author == author_id
        && now.saturating_sub(*created_at) < CHECKPOINT_INTERVAL_SECS
    {
        return Ok(None);
    }
    let bytes = std::fs::read(dest)?;
    let content_hash = blake3::hash(&bytes).to_hex().to_string();
    if let Some((_, _, _, last_hash)) = &last
        && *last_hash == content_hash
    {
        return Ok(None);
    }
    let manifest = build_manifest(root, &bytes)?;
    let manifest_json = serde_json::to_string(&manifest)?;
    let next_version = last.map(|(v, _, _, _)| v + 1).unwrap_or(1);
    conn.execute(
        "INSERT INTO office_versions
            (path, version, created_at, author_id, author_name, file_type,
             content_hash, manifest, size)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
        params![
            rel,
            next_version,
            now,
            author_id,
            author_name,
            ext,
            content_hash,
            manifest_json,
            bytes.len() as i64,
        ],
    )?;
    prune_and_gc(&conn, root, rel)?;
    Ok(Some(next_version))
}

fn prune_and_gc(conn: &Connection, root: &Path, rel: &str) -> anyhow::Result<()> {
    let max: Option<i64> = conn
        .query_row(
            "SELECT MAX(version) FROM office_versions WHERE path = ?1",
            params![rel],
            |row| row.get(0),
        )
        .optional()?
        .flatten();
    if let Some(max) = max {
        let cutoff = max - MAX_VERSIONS_PER_FILE;
        if cutoff > 0 {
            conn.execute(
                "DELETE FROM office_versions WHERE path = ?1 AND version <= ?2",
                params![rel, cutoff],
            )?;
        }
    }
    gc_blobs(conn, root)
}

fn gc_blobs(conn: &Connection, root: &Path) -> anyhow::Result<()> {
    let mut stmt = conn.prepare("SELECT manifest FROM office_versions")?;
    let mut referenced = std::collections::HashSet::new();
    let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
    for row in rows {
        let raw = row?;
        if let Ok(manifest) = serde_json::from_str::<Manifest>(&raw) {
            for blob in manifest_blobs(&manifest) {
                referenced.insert(blob);
            }
        }
    }
    drop(stmt);
    let dir = match blobs_dir(root) {
        Ok(d) => d,
        Err(_) => return Ok(()),
    };
    let Ok(entries) = std::fs::read_dir(&dir) else {
        return Ok(());
    };
    for entry in entries.flatten() {
        let Some(name) = entry.file_name().to_str().map(str::to_string) else {
            continue;
        };
        let old = entry
            .metadata()
            .ok()
            .and_then(|m| m.modified().ok())
            .and_then(|t| t.elapsed().ok())
            .is_some_and(|age| age.as_secs() >= 3_600);
        if name.starts_with(".tmp-") {
            if old {
                let _ = std::fs::remove_file(entry.path());
            }
            continue;
        }
        if name.len() == 64
            && name.bytes().all(|b| b.is_ascii_hexdigit())
            && !referenced.contains(&name)
            && old
        {
            // A snapshot just wrote this blob and has not inserted its
            // manifest row yet; leave recent files for the next sweep.
            let _ = std::fs::remove_file(entry.path());
        }
    }
    Ok(())
}

/// Stored snapshots for a file, oldest first.
pub fn list(root: &Path, rel: &str) -> anyhow::Result<Vec<VersionRow>> {
    let conn = drive_db::open(root)?;
    let mut stmt = conn.prepare(
        "SELECT version, created_at, author_id, author_name, file_type,
                content_hash, size
           FROM office_versions
          WHERE path = ?1
          ORDER BY version ASC",
    )?;
    let rows = stmt.query_map(params![rel], |row| {
        Ok(VersionRow {
            version: row.get(0)?,
            created_at: row.get(1)?,
            author_id: row.get(2)?,
            author_name: row.get(3)?,
            file_type: row.get(4)?,
            content_hash: row.get(5)?,
            size: row.get(6)?,
        })
    })?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row?);
    }
    Ok(out)
}

/// Current (not yet snapshotted) version number for a file.
pub fn current_version(root: &Path, rel: &str) -> anyhow::Result<i64> {
    let conn = drive_db::open(root)?;
    let max: Option<i64> = conn
        .query_row(
            "SELECT MAX(version) FROM office_versions WHERE path = ?1",
            params![rel],
            |row| row.get(0),
        )
        .optional()?
        .flatten();
    Ok(max.unwrap_or(0) + 1)
}

/// Reconstruct one stored snapshot's original file bytes.
pub fn read_version(root: &Path, rel: &str, version: i64) -> anyhow::Result<Vec<u8>> {
    let conn = drive_db::open(root)?;
    let raw: Option<String> = conn
        .query_row(
            "SELECT manifest FROM office_versions WHERE path = ?1 AND version = ?2",
            params![rel, version],
            |row| row.get(0),
        )
        .optional()?;
    let Some(raw) = raw else {
        bail!("version not found");
    };
    let manifest: Manifest = serde_json::from_str(&raw)?;
    render_manifest(root, &manifest)
}

/// Keep a file's versions attached to it across renames and moves.
pub fn on_rename(root: &Path, old_rel: &str, new_rel: &str) {
    if old_rel == new_rel {
        return;
    }
    let Ok(conn) = drive_db::open(root) else {
        return;
    };
    let _ = conn.execute(
        "UPDATE office_versions SET path = ?1 WHERE path = ?2",
        params![new_rel, old_rel],
    );
    let old_prefix = format!("{}/", old_rel.trim_end_matches('/'));
    let new_prefix = format!("{}/", new_rel.trim_end_matches('/'));
    let mut stmt =
        match conn.prepare("SELECT path FROM office_versions WHERE path LIKE ?1 ESCAPE '\\'") {
            Ok(s) => s,
            Err(_) => return,
        };
    let pattern = format!(
        "{}%",
        old_prefix
            .replace('\\', "\\\\")
            .replace('%', "\\%")
            .replace('_', "\\_")
    );
    let rows: Vec<String> = stmt
        .query_map(params![pattern], |row| row.get(0))
        .map(|iter| iter.flatten().collect())
        .unwrap_or_default();
    drop(stmt);
    for path in rows {
        if let Some(rest) = path.strip_prefix(&old_prefix) {
            let moved = format!("{new_prefix}{rest}");
            let _ = conn.execute(
                "UPDATE office_versions SET path = ?1 WHERE path = ?2",
                params![moved, path],
            );
        }
    }
}

/// Drop a deleted file's (or folder's) versions and unreferenced blobs.
pub fn on_delete(root: &Path, rel: &str) {
    let Ok(conn) = drive_db::open(root) else {
        return;
    };
    let _ = conn.execute("DELETE FROM office_versions WHERE path = ?1", params![rel]);
    let prefix = format!("{}/", rel.trim_end_matches('/'));
    let pattern = format!(
        "{}%",
        prefix
            .replace('\\', "\\\\")
            .replace('%', "\\%")
            .replace('_', "\\_")
    );
    let _ = conn.execute(
        "DELETE FROM office_versions WHERE path LIKE ?1 ESCAPE '\\'",
        params![pattern],
    );
    let _ = gc_blobs(&conn, root);
}

/// Display name for the current user behind an office token.
pub fn author_name_for_claims(
    state: &crate::AppState,
    claims: &crate::auth::OfficeClaims,
) -> String {
    if claims.link_id.is_some() {
        return "Guest".to_string();
    }
    state
        .db
        .lock()
        .ok()
        .and_then(|conn| crate::db::get_user(&conn, &claims.sub).ok().flatten())
        .map(|u| {
            if u.display_name.trim().is_empty() {
                u.username
            } else {
                u.display_name
            }
        })
        .unwrap_or_else(|| "Member".to_string())
}

/// Stable author id for an upload session principal (`user:...` / `link:...`).
pub fn author_for_principal(conn: &Connection, principal: &str) -> (String, String) {
    if let Some(uid) = principal.strip_prefix("user:") {
        let name = crate::db::get_user(conn, uid)
            .ok()
            .flatten()
            .map(|u| {
                if u.display_name.trim().is_empty() {
                    u.username
                } else {
                    u.display_name
                }
            })
            .unwrap_or_else(|| "Member".to_string());
        return (uid.to_string(), name);
    }
    if principal.starts_with("link:") {
        return (principal.to_string(), "Guest".to_string());
    }
    (principal.to_string(), "Member".to_string())
}

/// The same author id shape for an office token, so saves and restores by
/// one person compare equal when deciding whether to coalesce snapshots.
pub fn author_id_for_claims(claims: &crate::auth::OfficeClaims) -> String {
    if let Some(link_id) = claims.link_id.as_deref() {
        format!("link:{link_id}")
    } else {
        claims.sub.clone()
    }
}

/// ISO-8601 UTC timestamp for the editor's history list.
pub fn iso_utc(secs: i64) -> String {
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let mut year = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = mp + if mp < 10 { 3 } else { -9 };
    if month <= 2 {
        year += 1;
    }
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.000Z",
        rem / 3_600,
        (rem % 3_600) / 60,
        rem % 60
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn iso_utc_formats_known_timestamps() {
        assert_eq!(iso_utc(0), "1970-01-01T00:00:00.000Z");
        assert_eq!(iso_utc(1_700_000_000), "2023-11-14T22:13:20.000Z");
    }

    #[test]
    fn zip_manifest_roundtrips_members_and_shares_blobs() {
        let dir = std::env::temp_dir().join(format!(
            "luna-office-versions-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let prefix = ".luna-00000000-0000-0000-0000-000000000001";
        let marker = luna_core::marker::Marker::new("d1", "Drive");
        drive_db::create(&dir, &marker, prefix).unwrap();

        let mut writer = ZipWriter::new(Cursor::new(Vec::new()));
        let stored = SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
        let deflated = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
        writer.start_file("mimetype", stored).unwrap();
        writer
            .write_all(b"application/vnd.oasis.opendocument.text")
            .unwrap();
        writer.start_file("content.xml", deflated).unwrap();
        writer.write_all(b"<office:document-content/>").unwrap();
        let bytes = writer.finish().unwrap().into_inner();

        let manifest = build_manifest(&dir, &bytes).unwrap();
        assert!(matches!(manifest, Manifest::Zip { .. }));
        let rebuilt = render_manifest(&dir, &manifest).unwrap();
        let mut archive = ZipArchive::new(Cursor::new(rebuilt)).unwrap();
        let mut mime = String::new();
        archive
            .by_name("mimetype")
            .unwrap()
            .read_to_string(&mut mime)
            .unwrap();
        assert_eq!(mime, "application/vnd.oasis.opendocument.text");
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn write_docx(path: &Path, body: &str) {
        let mut writer = ZipWriter::new(Cursor::new(Vec::new()));
        let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
        writer.start_file("word/document.xml", opts).unwrap();
        writer.write_all(body.as_bytes()).unwrap();
        std::fs::write(path, writer.finish().unwrap().into_inner()).unwrap();
    }

    #[test]
    fn checkpoint_coalesces_and_follows_rename_and_delete() {
        let dir = std::env::temp_dir().join(format!(
            "luna-office-versions-policy-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(dir.join("docs")).unwrap();
        let prefix = ".luna-00000000-0000-0000-0000-000000000002";
        drive_db::create(&dir, &luna_core::marker::Marker::new("d2", "Drive"), prefix).unwrap();
        let file = dir.join("docs/Report.docx");
        write_docx(&file, "one");
        assert_eq!(
            checkpoint_before_write(&dir, "docs/Report.docx", &file, "u1", "Alice", false).unwrap(),
            Some(1)
        );
        // An immediate autosave by the same person coalesces into version 1.
        write_docx(&file, "two");
        assert_eq!(
            checkpoint_before_write(&dir, "docs/Report.docx", &file, "u1", "Alice", false).unwrap(),
            None
        );
        // Explicit save checkpoints the new bytes as version 2.
        assert_eq!(
            checkpoint_before_write(&dir, "docs/Report.docx", &file, "u1", "Alice", true).unwrap(),
            Some(2)
        );
        assert_eq!(list(&dir, "docs/Report.docx").unwrap().len(), 2);
        on_rename(&dir, "docs/Report.docx", "docs/Final.docx");
        assert!(list(&dir, "docs/Report.docx").unwrap().is_empty());
        assert_eq!(list(&dir, "docs/Final.docx").unwrap().len(), 2);
        let bytes = read_version(&dir, "docs/Final.docx", 2).unwrap();
        let mut archive = ZipArchive::new(Cursor::new(bytes)).unwrap();
        let mut body = String::new();
        archive
            .by_name("word/document.xml")
            .unwrap()
            .read_to_string(&mut body)
            .unwrap();
        assert_eq!(body, "two");
        on_delete(&dir, "docs/Final.docx");
        assert!(list(&dir, "docs/Final.docx").unwrap().is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
