//! Photos: index tables live in the per-drive `.luna-<uuid>.sqlite3`
//! microdb; albums and album items live in the central `luna.db`.
//!
//! Thumbnails live in `{drive}/.luna-<uuid>-thumbs/`. JPEG/PNG/GIF use the
//! `image` crate; HEIC
//! uses embedded JPEG or Alpine `heif-dec`; video thumbs use optional
//! `ffmpeg`. Originals are never rewritten.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};

use image::ImageReader;
use rusqlite::types::Value;
use rusqlite::{Connection, OptionalExtension, params, params_from_iter};
use serde::Serialize;

use crate::files::container;

/// Long-edge cap for generated thumbnails. Sized for ~320px grid cells on
/// 2x displays — the cells are square crops, so landscape thumbs still
/// upscale a little on the short edge.
const THUMB_MAX: u32 = 640;
const THUMB_JPEG_QUALITY: u8 = 85;
/// Cap on decoder child address space. These children parse untrusted media;
/// the cap keeps a crafted file from pushing the box into the OOM killer.
/// HEIF decodes are serialized in `budget`, so one child's peak stays bounded.
const DECODE_MEMORY: u64 = 768 * 1024 * 1024;
/// Thumb recipe version, baked into the filename. Bump when size, filter,
/// or quality changes — the scan sweeps stale names and missing thumbnails
/// rebuild on demand.
/// 3: thumbnails follow EXIF orientation (2 left phone portraits sideways).
const THUMB_GEN: u32 = 3;
/// `photos.has_thumb`: no thumbnail file yet. The thumbnail is built on the
/// first request for it.
pub const THUMB_NONE: i64 = 0;
/// `photos.has_thumb`: the full-quality thumbnail.
pub const THUMB_FULL: i64 = 1;
/// `photos.has_thumb`: made from the picture embedded in the file; a full
/// view upgrades it with [`ensure_full_thumb`].
pub const THUMB_PREVIEW: i64 = 2;
const VIDEO_EXTS: &[&str] = &["mp4", "mov", "m4v", "webm", "mkv", "3gp", "3g2"];
const BATCH_UPSERT: usize = 64;

/// Top-level user-accessible folder for shared album uploads on the home drive.
pub const USER_SHARED_ALBUMS_DIR: &str = "Shared Photos";

#[derive(Debug, Clone)]
pub struct Photo {
    pub drive_id: String,
    pub path: String,
    pub name: String,
    pub size: u64,
    pub taken_at: i64,
    /// `taken_at` is the file's added time because no capture date is known.
    pub date_estimated: bool,
    pub width: u32,
    pub height: u32,
    pub thumb: String,
    pub kind: String,
    pub lat: Option<f64>,
    pub lon: Option<f64>,
    pub place_label: Option<String>,
    pub camera_make: String,
    pub camera_model: String,
    pub lens: String,
    pub iso: u32,
    pub focal_mm: f64,
    /// `-1` unknown, `0` off, `1` on.
    pub flash: i64,
    pub duration_secs: u32,
    pub favorited: bool,
    /// Why a search matched this photo (only set for search listings).
    pub search_match: Option<PhotoSearchMatch>,
}

/// How a search matched one photo, for grouping, ranking, and the tile's
/// short reason label.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum PhotoMatchKind {
    /// Name, camera/lens, place text, or an album name held the words.
    Name,
    /// A person's name matched through faces in this photo.
    Person,
    /// Words read from the photo (OCR).
    Content,
    /// A passage read from the photo is about the query.
    Meaning,
    /// The picture itself shows what was typed.
    Photo,
    /// A place, date, or filter predicate matched.
    Filter,
}

impl PhotoMatchKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Name => "name",
            Self::Person => "person",
            Self::Content => "content",
            Self::Meaning => "meaning",
            Self::Photo => "photo",
            Self::Filter => "filter",
        }
    }
}

/// Search metadata carried from the listing to the API layer, where snippets
/// are read only after the caller's access check passes.
#[derive(Debug, Clone)]
pub struct PhotoSearchMatch {
    pub kind: PhotoMatchKind,
    /// Lower sorts first globally when a text search ranks results.
    pub rank_key: u64,
    pub doc: Option<i64>,
    pub passage: Option<(i64, i64)>,
    /// FTS expression that matched the OCR text, for `query::snippet`.
    pub snippet_expr: Option<String>,
}

impl Photo {
    /// Stable opaque handle for a photo — safe to hand to guests, unlike the
    /// raw `drive_id`/`path` coordinates.
    pub fn opaque_id(&self) -> String {
        photo_key_hash(&self.drive_id, b"\0", &self.path)
            .to_hex()
            .to_string()
    }
}

/// `Photo`'s serialized form is the guest-safe projection: an opaque `id`,
/// the display name, and media metadata — never the real `drive_id` or
/// `path`, which would reveal drive layout (Luna's own folders live under
/// `.luna-<uuid>`). Member-facing handlers re-attach the real
/// coordinates explicitly through `api::photos::member_photo_json`;
/// anything that serializes a `Photo` directly — like the anonymous
/// album-link surface — stays safe by default. `path` carries the same
/// opaque id so per-item UI keys (selection, lightbox) stay unique without
/// disclosing where the file lives.
impl Serialize for Photo {
    fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        use serde::ser::SerializeStruct;
        let optional = self.lat.is_some() as usize
            + self.lon.is_some() as usize
            + self.place_label.is_some() as usize;
        let opaque = self.opaque_id();
        let mut st = s.serialize_struct("Photo", 18 + optional)?;
        st.serialize_field("id", &opaque)?;
        st.serialize_field("path", &opaque)?;
        st.serialize_field("name", &self.name)?;
        st.serialize_field("size", &self.size)?;
        st.serialize_field("taken_at", &self.taken_at)?;
        st.serialize_field("date_estimated", &self.date_estimated)?;
        st.serialize_field("width", &self.width)?;
        st.serialize_field("height", &self.height)?;
        st.serialize_field("thumb", &self.thumb)?;
        st.serialize_field("kind", &self.kind)?;
        if let Some(v) = self.lat {
            st.serialize_field("lat", &v)?;
        }
        if let Some(v) = self.lon {
            st.serialize_field("lon", &v)?;
        }
        if let Some(v) = &self.place_label {
            st.serialize_field("place_label", v)?;
        }
        st.serialize_field("camera_make", &self.camera_make)?;
        st.serialize_field("camera_model", &self.camera_model)?;
        st.serialize_field("lens", &self.lens)?;
        st.serialize_field("iso", &self.iso)?;
        st.serialize_field("focal_mm", &self.focal_mm)?;
        st.serialize_field("flash", &self.flash)?;
        st.serialize_field("duration_secs", &self.duration_secs)?;
        st.serialize_field("favorited", &self.favorited)?;
        st.end()
    }
}

#[derive(Debug, Default)]
pub struct ScanReport {
    pub found: u64,
    /// Always 0: scanning records metadata only; thumbnails are built on
    /// demand. Kept for callers that still read the report.
    pub thumbnailed: u64,
    /// Always 0: scanning no longer writes embedded-preview thumbnails.
    pub previews: u64,
    pub failed: u64,
    pub pruned: u64,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct ListFilter {
    pub q: Option<String>,
    pub from: Option<i64>,
    pub to: Option<i64>,
    pub favorites_user: Option<String>,
    pub album_id: Option<String>,
    pub album_home_drive: Option<String>,
    pub place: Option<String>,
    /// Map viewport filter: min_lon, min_lat, max_lon, max_lat (WGS84 degrees).
    pub place_bbox: Option<[f64; 4]>,
    pub user_id: Option<String>,
    /// Restrict to `"image"` or `"video"` when set.
    pub kind: Option<String>,
    /// Exact camera make filter (case-insensitive).
    pub camera_make: Option<String>,
    /// Exact camera model filter (case-insensitive).
    pub camera_model: Option<String>,
    /// Exact lens model filter (case-insensitive).
    pub lens: Option<String>,
    pub iso_min: Option<u32>,
    pub iso_max: Option<u32>,
    pub focal_min: Option<f64>,
    pub focal_max: Option<f64>,
    /// `0` = flash off, `1` = flash on.
    pub flash: Option<i64>,
    /// `landscape` | `portrait` | `square` from width/height.
    pub orientation: Option<String>,
    pub has_gps: Option<bool>,
    /// Path extension without dot (`jpg`, `heic`, `mp4`, …). `jpeg` matches `jpg`.
    pub format: Option<String>,
    /// Inclusive UTC hour-of-day (0–23) on effective capture time.
    pub hour_from: Option<u32>,
    pub hour_to: Option<u32>,
    pub min_megapixels: Option<f64>,
    pub min_duration: Option<u32>,
    pub max_duration: Option<u32>,
    /// Only rows with no EXIF capture date (`taken_at = 0` in the index).
    pub undated: Option<bool>,
    /// Album membership on the **same drive DB only**: `"none"` | `"any"`.
    /// Cross-drive album membership (album home on another mount) is not scanned.
    pub album_membership: Option<String>,
    /// `MM-DD` (UTC) match on effective capture time — powers the "On this
    /// day" view (same month-day across years).
    pub month_day: Option<String>,
    /// People filter: a photo must show every selected person (AND across
    /// the outer list). Each inner list is one person's local
    /// `(drive_id, group_id)` groups (OR within one person).
    pub person_groups: Vec<Vec<(String, String)>>,
    /// Person-name `q` matches: a photo showing any local group in any inner
    /// list is a `PhotoMatchKind::Person` name-tier match.
    pub q_person_groups: Vec<Vec<(String, String)>>,
    /// `true`: names/dates/places/filters only, without photo content, OCR,
    /// or meaning matching (the fast pass while someone is typing).
    pub quick: bool,
}

/// One group of likely duplicate photos (same size + file name).
#[derive(Debug, Clone, Serialize)]
pub struct DuplicateGroup {
    pub key: String,
    pub size: u64,
    pub name: String,
    pub items: Vec<Photo>,
}

#[derive(Debug, Clone, Serialize)]
pub struct PhotosPage {
    pub items: Vec<Photo>,
    pub next_offset: u32,
    pub has_more: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct PlaceCluster {
    pub key: String,
    pub label: String,
    pub count: u64,
    pub lat: f64,
    pub lon: f64,
    pub cover_thumb: String,
}

/// One GPS-tagged photo for map clustering (leaf node at max zoom).
#[derive(Debug, Clone, Serialize)]
pub struct PlaceMarker {
    pub key: String,
    pub id: String,
    pub label: String,
    pub lat: f64,
    pub lon: f64,
    pub cover_thumb: String,
}

/// Distinct camera make/model pair with how many indexed photos use it.
#[derive(Debug, Clone, Serialize)]
pub struct CameraCount {
    pub make: String,
    pub model: String,
    pub count: u64,
}

#[derive(Debug, Clone, Serialize)]
pub struct LensCount {
    pub lens: String,
    pub count: u64,
}

#[derive(Debug, Clone, Serialize)]
pub struct FormatCount {
    pub ext: String,
    pub count: u64,
}

#[derive(Debug, Clone, Serialize)]
pub struct NumRange {
    pub min: f64,
    pub max: f64,
}

/// Aggregated filter facet values across accessible mounts.
#[derive(Debug, Clone, Serialize)]
pub struct FilterFacets {
    pub cameras: Vec<CameraCount>,
    pub lenses: Vec<LensCount>,
    pub formats: Vec<FormatCount>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub iso_range: Option<NumRange>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub focal_range: Option<NumRange>,
}

pub fn is_image(path: &Path) -> bool {
    formats::for_path(path).is_some()
}

pub fn is_video(path: &Path) -> bool {
    ext_in(path, VIDEO_EXTS)
}

pub fn is_media(path: &Path) -> bool {
    let Some(leaf) = crate::files::leaf_name(path) else {
        return false;
    };
    Path::new(leaf.as_ref())
        .extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| {
            formats::lookup(ext).is_some()
                || VIDEO_EXTS
                    .iter()
                    .any(|video| ext.eq_ignore_ascii_case(video))
        })
}

fn ext_in(path: &Path, exts: &[&str]) -> bool {
    let Some(leaf) = crate::files::leaf_name(path) else {
        return false;
    };
    Path::new(leaf.as_ref())
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|ext| {
            exts.iter()
                .any(|candidate| ext.eq_ignore_ascii_case(candidate))
        })
}

/// Per-drive thumbnail directory `{prefix}-thumbs/` on the photo's own mount
/// (not the OS eMMC). `None` when the drive carries no `.luna-<uuid>` marker.
pub fn thumbs_dir(drive_root: &Path) -> Option<PathBuf> {
    crate::drives::layout::Layout::detect(drive_root).map(|l| l.thumbs_dir(drive_root))
}

/// Path of the drive's marker/microdb file, when adopted.
pub fn photos_db_path(drive_root: &Path) -> Option<PathBuf> {
    crate::drives::drive_db::find_db_file(drive_root)
}

/// Shared-album image copies `{prefix}-shared-albums/` on the home drive.
pub fn shared_albums_dir(drive_root: &Path) -> Option<PathBuf> {
    crate::drives::layout::Layout::detect(drive_root).map(|l| l.shared_albums_dir(drive_root))
}

/// Thumbnail file for `rel`, inside the drive's `{prefix}-thumbs/` directory.
/// `None` when that entry is not the drive's own real folder — a symlink
/// planted there would send every thumbnail write and delete outside it.
pub fn thumb_path(drive_root: &Path, drive_id: &str, rel: &str) -> Option<PathBuf> {
    thumbs_dir(drive_root)
        .filter(|dir| thumbs_dir_is_real(drive_root, dir))
        .map(|d| thumb_path_in(&d, drive_id, rel))
}

/// `{prefix}-thumbs` is Luna's own cache only when it is a real directory
/// whose resolved path stays inside the drive. A missing folder is fine (it
/// is made on first use); a symlink or a plain file is tampering and is
/// never followed.
fn thumbs_dir_is_real(drive_root: &Path, dir: &Path) -> bool {
    match std::fs::symlink_metadata(dir) {
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.is_dir() {
                return false;
            }
            let (Ok(real_dir), Ok(real_root)) = (dir.canonicalize(), drive_root.canonicalize())
            else {
                return false;
            };
            real_dir != real_root && real_dir.starts_with(&real_root)
        }
        Err(e) => e.kind() == std::io::ErrorKind::NotFound,
    }
}

/// Make sure the drive's thumbnail folder exists and is safe to write into
/// and sweep. Checked before a scan touches any `.jpg`: a symlinked
/// `{prefix}-thumbs` must never turn the old-recipe sweep into a delete of
/// files outside the drive, or the writes into root-owned files elsewhere.
fn prepare_thumbs_dir(drive_root: &Path, dir: &Path) -> anyhow::Result<()> {
    match std::fs::symlink_metadata(dir) {
        Ok(meta) if meta.file_type().is_symlink() || !meta.is_dir() => {
            anyhow::bail!("the drive's thumbnails folder is not a plain folder");
        }
        Ok(_) => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(e.into()),
    }
    std::fs::create_dir_all(dir)?;
    if !thumbs_dir_is_real(drive_root, dir) {
        anyhow::bail!("the drive's thumbnails folder is outside the drive");
    }
    Ok(())
}

/// The thumbnail recipe version, part of photo search's index version.
pub(crate) const THUMB_RECIPE: u32 = THUMB_GEN;

fn thumb_path_in(thumb_dir: &Path, drive_id: &str, rel: &str) -> PathBuf {
    let hash = photo_key_hash(drive_id, b":", rel).to_hex();
    thumb_dir.join(format!("{hash}.v{THUMB_GEN}.jpg"))
}

fn photo_key_hash(drive_id: &str, separator: &[u8], rel: &str) -> blake3::Hash {
    let mut hash = blake3::Hasher::new();
    hash.update(drive_id.as_bytes());
    hash.update(separator);
    hash.update(rel.as_bytes());
    hash.finalize()
}

/// The grid-sized WebP variant kept beside a 640 px thumbnail:
/// `{hash}.v3.jpg` -> `{hash}.s.v3.webp`.
pub(crate) fn small_thumb_path(big: &Path) -> Option<PathBuf> {
    let name = big.file_name()?.to_str()?;
    let (hash, rest) = name.split_once('.')?;
    let recipe = rest.strip_suffix(".jpg")?;
    Some(big.with_file_name(format!("{hash}.s.{recipe}.webp")))
}

/// Drop both cached previews for `rel`: the 640 px JPEG and its grid-sized
/// WebP. The cache name derives from the path, so a preview left behind after
/// the photo is gone keeps serving a deleted picture at its old URL.
/// Best effort — a preview that is already gone is not an error, and a
/// symlinked thumbs folder is never followed.
pub fn remove_previews(drive_root: &Path, drive_id: &str, rel: &str) {
    let Some(dir) = thumbs_dir(drive_root).filter(|dir| thumbs_dir_is_real(drive_root, dir)) else {
        return;
    };
    remove_preview_in(&dir, drive_id, rel);
}

/// [`remove_previews`] for a deleted folder: the index still holds the paths
/// the scan saw under it (the indexer prunes the rows later), so their
/// previews go too.
pub fn remove_previews_under(drive_root: &Path, drive_id: &str, rel: &str) {
    let Some(dir) = thumbs_dir(drive_root).filter(|dir| thumbs_dir_is_real(drive_root, dir)) else {
        return;
    };
    remove_preview_in(&dir, drive_id, rel);
    let Ok(conn) = open_drive_db(drive_root) else {
        return;
    };
    // A LIKE prefix needs the path escaped: file names may contain `%`, `_`
    // or the escape character itself.
    let mut pattern = String::with_capacity(rel.len() + 2);
    for c in rel.chars() {
        if matches!(c, '%' | '_' | '\\') {
            pattern.push('\\');
        }
        pattern.push(c);
    }
    pattern.push_str("/%");
    let Ok(mut stmt) = conn.prepare("SELECT path FROM photos WHERE path LIKE ?1 ESCAPE '\\'")
    else {
        return;
    };
    let Ok(rows) = stmt.query_map(params![pattern], |r| r.get::<_, String>(0)) else {
        return;
    };
    for path in rows.flatten() {
        remove_preview_in(&dir, drive_id, &path);
    }
}

fn remove_preview_in(thumb_dir: &Path, drive_id: &str, rel: &str) {
    let big = thumb_path_in(thumb_dir, drive_id, rel);
    let _ = std::fs::remove_file(&big);
    if let Some(small) = small_thumb_path(&big) {
        let _ = std::fs::remove_file(small);
    }
}

/// Remove cached thumbnail files for a photo whose contents changed on disk
/// so the next read or indexer pass builds a fresh thumbnail.
pub fn invalidate_thumb_files(root: &Path, drive_id: &str, rel: &str) {
    if let Some(dir) = thumbs_dir(root) {
        remove_preview_in(&dir, drive_id, rel);
    }
    crate::drives::ram_cache::thumb_replaced(drive_id, rel);
}

/// The thumbnail URL for a photo row. Every indexed photo gets one: the
/// thumbnail endpoint builds a missing file on demand. A preview's URL
/// differs from the full one's: browsers keep a thumbnail for an hour
/// (`THUMB_CACHE_CONTROL`), and the upgrade must not hide behind that.
fn thumb_url_for(drive_id: &str, rel: &str, has_thumb: i64) -> String {
    let suffix = if has_thumb == THUMB_PREVIEW {
        "&q=preview"
    } else {
        ""
    };
    build_thumb_url(drive_id, rel, suffix)
}

pub fn thumb_url(drive_id: &str, rel: &str) -> String {
    build_thumb_url(drive_id, rel, "")
}

/// Record that `rel` now has a thumbnail of `quality`, filling in the photo's
/// width and height when the index did not know them yet (a zero leaves the
/// stored size alone).
pub fn record_thumb(
    root: &Path,
    rel: &str,
    width: u32,
    height: u32,
    quality: i64,
) -> anyhow::Result<()> {
    if photos_db_path(root).is_none() {
        return Ok(());
    }
    let conn = open_drive_db(root)?;
    conn.execute(
        "UPDATE photos SET
            width = CASE WHEN width > 0 THEN width ELSE ?1 END,
            height = CASE WHEN height > 0 THEN height ELSE ?2 END,
            has_thumb = ?3
         WHERE path = ?4",
        params![width as i64, height as i64, quality, rel],
    )?;
    Ok(())
}

/// Make sure `rel` has its full-quality thumbnail on disk, building it on
/// demand when the cached file is missing, and record that on its photo row.
/// Photos inside mail backups are built from their attachment bytes; files
/// on the drive go through the ordinary decoder. Returns the thumbnail path.
/// An existing file is left alone (it may be a preview awaiting an upgrade).
pub fn ensure_photo_thumb(root: &Path, drive_id: &str, rel: &str) -> anyhow::Result<PathBuf> {
    let dest = thumb_path(root, drive_id, rel)
        .ok_or_else(|| anyhow::anyhow!("the drive's thumbnail folder is unavailable"))?;
    if dest.exists() {
        return Ok(dest);
    }
    let (width, height) = if let Some((_, inner)) = crate::files::mailbak_virtual_at(root, rel) {
        anyhow::ensure!(!inner.is_empty(), "not a photo attachment");
        photos_indexer::build_attachment_thumb(root, drive_id, rel)?
    } else {
        let src = luna_core::path::resolve_child_nofollow(root, rel)?;
        let kind = if is_video(&src) { "video" } else { "image" };
        let (w, h, _) = ensure_thumb(&src, &dest, kind)?;
        (w, h)
    };
    if dest.exists() {
        record_thumb(root, rel, width, height, THUMB_FULL)?;
        crate::drives::ram_cache::thumb_replaced(drive_id, rel);
    }
    Ok(dest)
}

fn build_thumb_url(drive_id: &str, rel: &str, suffix: &str) -> String {
    const PREFIX: &str = "/api/v1/photos/thumb?drive_id=";
    const PATH_PARAM: &str = "&path=";
    const HEX: &[u8; 16] = b"0123456789ABCDEF";
    let mut out = String::with_capacity(
        PREFIX.len() + drive_id.len() + PATH_PARAM.len() + rel.len() + suffix.len(),
    );
    out.push_str(PREFIX);
    out.push_str(drive_id);
    out.push_str(PATH_PARAM);
    for byte in rel.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'/' => {
                out.push(byte as char);
            }
            _ => {
                out.push('%');
                out.push(HEX[(byte >> 4) as usize] as char);
                out.push(HEX[(byte & 0x0F) as usize] as char);
            }
        }
    }
    out.push_str(suffix);
    out
}

/// Skip anything inside the drive's `.luna-<uuid>` namespace — marker, trash,
/// thumbs, protected copies, upload temps.
pub fn skip_photos_dir(name: &str) -> bool {
    crate::drives::layout::Layout::is_luna_name(name)
}

/// Marker file that keeps a folder, and everything under it, out of Photos.
/// Same name Android uses, so a folder a phone already marked stays out too.
pub const NO_MEDIA_MARKER: &str = ".nomedia";

/// Marker file that keeps a folder and its contents out of Search, including
/// file content, OCR and meaning search.
pub const NO_INDEX_MARKER: &str = ".noindex";

/// Which part of Luna's indexing a path can be kept out of.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum IndexPart {
    /// Name, words and meaning search.
    Search,
    /// Reading the text inside attachments (OCR).
    Ocr,
    /// The Photos gallery.
    Photos,
}

/// The indexing switches one email backup keeps. A backup's mail follows its
/// own switches, set in the backup's Settings, not a folder marker.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct BackupIndexing {
    /// "Search this backup from anywhere".
    pub search: bool,
    /// "Read text in attachments".
    pub ocr: bool,
    /// "Show attachment photos in Photos".
    pub photos: bool,
}

impl BackupIndexing {
    /// Whether this backup's mail may enter `part` of the index.
    pub fn allows(self, part: IndexPart) -> bool {
        match part {
            IndexPart::Search => self.search,
            IndexPart::Ocr => self.ocr,
            IndexPart::Photos => self.photos,
        }
    }
}

/// True when this on-disk folder holds the Photos marker.
pub fn folder_excluded(dir: &Path) -> bool {
    std::fs::symlink_metadata(dir.join(NO_MEDIA_MARKER)).is_ok()
}

/// True when this on-disk folder holds the Search marker.
pub fn folder_index_excluded(dir: &Path) -> bool {
    std::fs::symlink_metadata(dir.join(NO_INDEX_MARKER)).is_ok()
}

/// True when the folder at `dir_rel` (a path as people see it), or any folder
/// above it, is kept out of Photos.
pub fn rel_dir_excluded(root: &Path, dir_rel: &str) -> bool {
    prefix_marker(root, dir_rel, folder_excluded)
}

/// True when the folder at `dir_rel`, or any folder above it, is kept out of
/// Search.
pub fn rel_dir_index_excluded(root: &Path, dir_rel: &str) -> bool {
    prefix_marker(root, dir_rel, folder_index_excluded)
}

/// Walk the on-disk folders spelling `dir_rel`, including the drive root, and
/// report the first one that `marked` calls excluded.
fn prefix_marker(root: &Path, dir_rel: &str, marked: fn(&Path) -> bool) -> bool {
    if marked(root) {
        return true;
    }
    let mut prefix = String::new();
    for part in dir_rel.split('/').filter(|p| !p.is_empty()) {
        if !prefix.is_empty() {
            prefix.push('/');
        }
        prefix.push_str(part);
        if marked(&root.join(crate::private::disk_rel(root, &prefix))) {
            return true;
        }
    }
    false
}

/// True when a photo's own folder, or one above it, is kept out of Photos.
pub fn rel_excluded(root: &Path, rel: &str) -> bool {
    excluded_from(root, rel, IndexPart::Photos)
}

/// True when the path at `rel` is kept out of `part` of the index. `rel` may
/// name a real file or folder, or a path inside an email backup: a marker
/// above the backup and the backup's own switch both count.
pub fn excluded_from(root: &Path, rel: &str, part: IndexPart) -> bool {
    let rel = rel.trim_matches('/');
    if rel.is_empty() {
        return false;
    }
    // Inside a backup the only on-disk path is the backup file itself; the
    // virtual folders below it cannot hold markers of their own.
    let (real, backup) = match crate::files::container::split(rel) {
        Some((container, _)) => (container, true),
        None => (rel.to_string(), false),
    };
    let dir = real.rsplit_once('/').map_or("", |(dir, _)| dir);
    let own = root.join(crate::private::disk_rel(root, &real));
    let marked = match part {
        IndexPart::Photos => rel_dir_excluded(root, dir) || folder_excluded(&own),
        IndexPart::Search | IndexPart::Ocr => {
            rel_dir_index_excluded(root, dir) || folder_index_excluded(&own)
        }
    };
    marked
        || (backup && backup_indexing(root, &real).is_some_and(|switches| !switches.allows(part)))
}

/// The indexing switches of the backup at `container_rel`, or `None` when it
/// is not a readable email backup. A caller walking many entries of one backup
/// reads [`backup_indexing`] once and asks [`BackupIndexing::allows`] per entry.
pub fn backup_indexing(root: &Path, container_rel: &str) -> Option<BackupIndexing> {
    if !crate::files::container::is_mailbak_name(container_rel) {
        return None;
    }
    let path = root.join(crate::private::disk_rel(root, container_rel));
    let meta = std::fs::metadata(&path).ok()?;
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_nanos() as i64)
        .unwrap_or(0);
    let key = (path.clone(), meta.len(), mtime);
    if let Some(hit) = backup_switch_cache().lock().unwrap().get(&key) {
        return Some(*hit);
    }
    let store = crate::mailbak::store::Store::open_readonly(&path).ok()?;
    let settings = store.settings().ok()?;
    let switches = BackupIndexing {
        search: settings.index_search,
        ocr: settings.index_ocr,
        photos: settings.index_photos,
    };
    let mut cache = backup_switch_cache().lock().unwrap();
    // A drive holds a handful of backups; this only bounds a long-lived Luna.
    if cache.len() >= 128 {
        cache.clear();
    }
    cache.insert(key, switches);
    Some(switches)
}

/// A backup file's path, size and mtime: a settings change rewrites the file,
/// so the key changes and the switches are read again.
type BackupSwitchKey = (PathBuf, u64, i64);
/// Switches already read, keyed by [`BackupSwitchKey`], so a scan of thousands
/// of attachments opens the file once.
type BackupSwitchCache = std::sync::Mutex<HashMap<BackupSwitchKey, BackupIndexing>>;

/// Switches already read, keyed by the backup file and its size and mtime, so
/// a scan of thousands of attachments opens the file once and a settings
/// change (which rewrites the file) is seen at once.
fn backup_switch_cache() -> &'static BackupSwitchCache {
    static CACHE: std::sync::OnceLock<BackupSwitchCache> = std::sync::OnceLock::new();
    CACHE.get_or_init(|| std::sync::Mutex::new(HashMap::new()))
}

/// Turn the Photos exclusion marker on or off for the folder at `dir_rel`.
pub fn set_folder_excluded(root: &Path, dir_rel: &str, excluded: bool) -> std::io::Result<()> {
    set_marker(root, dir_rel, NO_MEDIA_MARKER, excluded)
}

/// Turn the Search marker on or off for the folder at `dir_rel`.
pub fn set_folder_index_excluded(
    root: &Path,
    dir_rel: &str,
    excluded: bool,
) -> std::io::Result<()> {
    set_marker(root, dir_rel, NO_INDEX_MARKER, excluded)
}

fn set_marker(
    root: &Path,
    dir_rel: &str,
    marker_name: &str,
    excluded: bool,
) -> std::io::Result<()> {
    let dir = root.join(crate::private::disk_rel(root, dir_rel));
    let marker = dir.join(marker_name);
    if excluded {
        if std::fs::symlink_metadata(&marker).is_err() {
            std::fs::write(&marker, b"")?;
        }
        Ok(())
    } else {
        match std::fs::remove_file(&marker) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e),
            _ => Ok(()),
        }
    }
}

/// Open the on-drive `.luna-<uuid>.sqlite3` microdb (photos tables included).
/// Never under OS data_dir.
pub fn open_drive_db(
    drive_root: &Path,
) -> anyhow::Result<crate::drives::drive_db::DriveConn> {
    crate::drives::drive_db::open(drive_root)
}

struct PendingUpsert {
    path: String,
    name: String,
    size: i64,
    mtime: i64,
    taken_at: i64,
    kind: String,
    width: u32,
    height: u32,
    lat: Option<f64>,
    lon: Option<f64>,
    place_label: String,
    place_city: String,
    place_region: String,
    place_country: String,
    camera_make: String,
    camera_model: String,
    lens: String,
    iso: u32,
    focal_mm: f64,
    flash: i64,
    duration_secs: u32,
    /// `THUMB_NONE`, `THUMB_FULL` or `THUMB_PREVIEW`.
    has_thumb: i64,
}

fn flash_to_i64(flash: Option<bool>) -> i64 {
    match flash {
        Some(true) => 1,
        Some(false) => 0,
        None => -1,
    }
}

fn path_format(path: &str) -> std::borrow::Cow<'_, str> {
    let ext = Path::new(path)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("");
    formats::canonical_ext(ext)
}

fn normalize_format_ext(raw: &str) -> String {
    formats::canonical_ext(raw).into_owned()
}

/// `MM-DD` with plausible ranges (the caller derives it from today's date, so
/// only real days arrive — Feb 30 is allowed to simply never match).
fn valid_month_day(s: &str) -> bool {
    let b = s.as_bytes();
    if b.len() != 5 || b[2] != b'-' {
        return false;
    }
    if !b[..2].iter().chain(&b[3..]).all(u8::is_ascii_digit) {
        return false;
    }
    let month: u32 = s[..2].parse().unwrap_or(0);
    let day: u32 = s[3..].parse().unwrap_or(0);
    (1..=12).contains(&month) && (1..=31).contains(&day)
}

/// Walk one drive and refresh its on-drive photo index + thumbnails.
pub fn scan_drive(drive_id: &str, root: &Path) -> anyhow::Result<ScanReport> {
    crate::drives::drive_db::verify_id(root, drive_id)?;
    let thumb_dir = thumbs_dir(root)
        .ok_or_else(|| anyhow::anyhow!("drive is not adopted — no .luna-<uuid> marker"))?;
    prepare_thumbs_dir(root, &thumb_dir)?;
    // Filenames carry THUMB_GEN — sweep thumbs from older recipes so a
    // quality change doesn't leak disk or keep serving the old encode. The
    // grid-sized ones are `.s.v{gen}.webp`; `.s.` JPEGs are an old format.
    let gen_suffix = format!(".v{THUMB_GEN}.jpg");
    let small_suffix = format!(".s.v{THUMB_GEN}.webp");
    if let Ok(entries) = std::fs::read_dir(&thumb_dir) {
        for entry in entries.flatten() {
            let name = entry.file_name();
            let Some(name) = name.to_str() else {
                continue;
            };
            let stale = if name.ends_with(".jpg") {
                !name.ends_with(&gen_suffix) || name.contains(".s.")
            } else {
                name.ends_with(".webp") && !name.ends_with(&small_suffix)
            };
            if stale {
                let _ = std::fs::remove_file(entry.path());
            }
        }
    }
    let mut conn = open_drive_db(root)?;
    let mut report = ScanReport::default();
    let mut seen = HashSet::new();
    let mut complete = true;
    let mut todo: Vec<ScanWork> = Vec::new();
    // Each folder carries its real path: private items sit on disk under
    // `.luna-` names but are indexed under the names people see.
    let mut stack = vec![(root.to_path_buf(), String::new())];

    while let Some((dir, dir_rel)) = stack.pop() {
        // A marked folder and everything under it stays out of Photos. Its
        // rows from earlier scans drop below, since nothing marks them seen.
        if folder_excluded(&dir) {
            continue;
        }
        let entries = match std::fs::read_dir(&dir) {
            Ok(e) => e,
            Err(e) if dir == root => {
                return Err(anyhow::anyhow!("drive is not reachable: {e}"));
            }
            Err(_) => {
                complete = false;
                continue;
            }
        };
        let private = crate::private::children_of(root, &dir_rel);
        for entry in entries {
            let entry = match entry {
                Ok(e) => e,
                Err(_) => {
                    complete = false;
                    continue;
                }
            };
            // On filesystems with d_type this is already in the directory
            // entry. Only media candidates need a separate stat.
            let Ok(file_type) = entry.file_type() else {
                complete = false;
                continue;
            };
            if !file_type.is_dir() && !file_type.is_file() {
                continue;
            }
            let disk_name = entry.file_name();
            let item = disk_name.to_str().and_then(|n| private.get(n));
            let shown = item
                .map(|i| std::borrow::Cow::Borrowed(i.name()))
                .unwrap_or_else(|| disk_name.to_string_lossy());
            if file_type.is_dir() {
                if item.is_none() && skip_photos_dir(&shown) {
                    continue;
                }
                stack.push((entry.path(), photos_indexer::join_rel(&dir_rel, &shown)));
                continue;
            }
            if disk_name.to_str().is_none() || !is_media(Path::new(shown.as_ref())) {
                continue;
            }
            let Ok(meta) = entry.metadata() else {
                complete = false;
                continue;
            };
            if !meta.is_file() {
                continue;
            }
            let rel = photos_indexer::join_rel(&dir_rel, &shown);
            seen.insert(rel.clone());
            let size = meta.len() as i64;
            let mtime = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_secs() as i64)
                .unwrap_or(0);
            match photo_cache_row(&conn, &rel) {
                Ok(Some((old_size, old_mtime))) if old_size == size && old_mtime == mtime => {
                    report.found += 1;
                    continue;
                }
                Ok(Some(_)) => {
                    // The file changed: its cached thumbnail is stale.
                    remove_preview_in(&thumb_dir, drive_id, &rel);
                }
                _ => {}
            }

            let path_buf = entry.path();
            let kind = if is_video(&path_buf) {
                "video"
            } else {
                "image"
            };

            todo.push(ScanWork {
                path_buf,
                rel,
                name: shown.into_owned(),
                size,
                mtime,
                kind,
            });
        }
    }

    // Metadata (EXIF, dimensions, video probe) is recorded on a few workers
    // while this thread writes the results. Thumbnails are never decoded here:
    // the thumb endpoint builds one when someone actually views the photo.
    run_scan_work(&mut conn, todo, &mut report, &|| true)?;

    // Prune vanished paths only after a complete, still-current walk.
    if !complete {
        return Ok(report);
    }
    if !root.is_dir() {
        anyhow::bail!("drive went away during photo scan");
    }
    crate::drives::drive_db::verify_id(root, drive_id)?;
    let stale = {
        let mut stmt = conn.prepare("SELECT path FROM photos")?;
        let mut rows = stmt.query([])?;
        let mut stale = Vec::new();
        while let Some(row) = rows.next()? {
            if let Ok(path) = row.get_ref(0)?.as_str()
                && !seen.contains(path)
                // An attachment photo inside an email backup has no on-disk
                // file to be seen. Its own pass drops the row when the backup
                // or a folder above it goes away, so this scan must not take
                // it, its favorite or its album entry on every pass.
                && crate::files::container::split_ref(path).is_none()
            {
                stale.push(path.to_owned());
            }
        }
        stale
    };
    if !stale.is_empty() {
        let tx = conn.unchecked_transaction()?;
        {
            let mut photos = tx.prepare("DELETE FROM photos WHERE path = ?1")?;
            let mut favorites = tx.prepare("DELETE FROM favorites WHERE path = ?1")?;
            for path in &stale {
                photos.execute(params![path])?;
                favorites.execute(params![path])?;
                report.pruned += 1;
            }
        }
        if crate::drives::drive_db::verify_id(root, drive_id).is_err() {
            tx.rollback()?;
            anyhow::bail!("drive changed before deleted photos could be saved");
        }
        tx.commit()?;
        // The file is gone (deleted while Luna was off, or by another
        // computer): its preview must not outlive it at the old URL.
        for path in &stale {
            remove_preview_in(&thumb_dir, drive_id, path);
        }
        if let Err(e) = faces::sweep_missing(&conn) {
            tracing::warn!(error = %e, "could not sweep face data for removed photos");
        }
    }
    Ok(report)
}

/// Reconcile a drive's photo rows with the shared file catalog after a
/// complete discovery pass. Every file in the catalog is checked against the
/// photo cache; only missing, changed or unthumbnailed media are decoded.
/// Destructive pruning happens only when `complete` is true and the same
/// mounted drive is still present through the marker identity check.
pub fn reconcile_drive(
    drive_id: &str,
    root: &Path,
    complete: bool,
    still_mounted: &dyn Fn() -> bool,
) -> anyhow::Result<(ScanReport, Vec<String>, Vec<String>)> {
    crate::drives::drive_db::verify_id(root, drive_id)?;
    let thumb_dir = thumbs_dir(root)
        .ok_or_else(|| anyhow::anyhow!("drive is not adopted — no .luna-<uuid> marker"))?;
    prepare_thumbs_dir(root, &thumb_dir)?;
    sweep_old_thumbs(&thumb_dir);
    let mut conn = open_drive_db(root)?;
    let mut report = ScanReport::default();
    // Read the whole catalog once. This is the only tree walk; photos never
    // touch the filesystem hierarchy themselves.
    let mut raw: Vec<(String, String, String, i64, i64)> = Vec::new();
    {
        let mut stmt = conn.prepare_cached(
            "SELECT parent, name, kind, size, modified FROM index_entries
             WHERE drive_id = ?1 AND kind = 'file'",
        )?;
        let rows = stmt.query_map(params![drive_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, i64>(3)?,
                row.get::<_, i64>(4)?,
            ))
        })?;
        raw.extend(rows.filter_map(Result::ok));
    }
    let mut excluded_dirs: HashSet<String> = HashSet::new();
    for (parent, name, _, _, _) in &raw {
        if name == NO_MEDIA_MARKER {
            excluded_dirs.insert(parent.clone());
        }
    }
    let root_excluded = folder_excluded(root);
    let folder_marked = |rel: &str| -> bool {
        if root_excluded {
            return true;
        }
        let mut prefix = String::new();
        for part in rel.split('/').filter(|part| !part.is_empty()) {
            if !prefix.is_empty() {
                prefix.push('/');
            }
            prefix.push_str(part);
            if excluded_dirs.contains(&prefix) {
                return true;
            }
        }
        false
    };
    let mut current: HashMap<String, (i64, i64)> = HashMap::new();
    let mut mailbaks = Vec::new();
    for (parent, name, _kind, size, mtime) in raw {
        let rel = if parent.is_empty() {
            name.clone()
        } else {
            format!("{parent}/{name}")
        };
        if container::is_mailbak_name(&name) {
            if !folder_marked(&parent) {
                mailbaks.push(rel.clone());
            }
            continue;
        }
        if !is_media(Path::new(&name)) || !photos_indexer::should_index_rel(&rel) {
            continue;
        }
        if folder_marked(&parent) {
            continue;
        }
        if let Some((container_rel, _)) = container::split_ref(&rel)
            && backup_indexing(root, container_rel)
                .is_some_and(|switches| !switches.allows(IndexPart::Photos))
        {
            continue;
        }
        current.insert(rel, (size, mtime));
    }
    mailbaks.sort();

    let mut existing: HashMap<String, (i64, i64)> = HashMap::new();
    {
        let mut stmt = conn.prepare("SELECT path, size, mtime FROM photos")?;
        let mut rows = stmt.query([])?;
        while let Some(row) = rows.next()? {
            let Ok(path) = row.get::<_, String>(0) else {
                continue;
            };
            existing.insert(path, (row.get(1)?, row.get(2)?));
        }
    }

    let mut todo: Vec<ScanWork> = Vec::new();
    let mut cached = 0usize;
    for (rel, (size, mtime)) in &current {
        match existing.get(rel) {
            Some((old_size, old_mtime)) if *old_size == *size && *old_mtime == *mtime => {
                cached += 1;
                continue;
            }
            Some(_) => remove_preview_in(&thumb_dir, drive_id, rel),
            None => {}
        }
        let name = rel.rsplit('/').next().unwrap_or(rel).to_string();
        let kind = if is_video(Path::new(&name)) {
            "video"
        } else {
            "image"
        };
        todo.push(ScanWork {
            path_buf: root.join(crate::private::disk_rel(root, rel)),
            rel: rel.clone(),
            name,
            size: *size,
            mtime: *mtime,
            kind,
        });
    }
    report.found = cached as u64;
    run_scan_work(&mut conn, todo, &mut report, still_mounted)?;

    let mut pruned = Vec::new();
    if complete && !existing.is_empty() {
        if !still_mounted() {
            anyhow::bail!("drive went away during photo reconciliation");
        }
        crate::drives::drive_db::verify_id(root, drive_id)?;
        pruned = existing
            .keys()
            .filter(|path| {
                if container::split_ref(path).is_some() {
                    return false;
                }
                // Hidden folders are outside the catalog walk.
                if path.split('/').any(|part| part.starts_with('.')) {
                    return false;
                }
                !current.contains_key(*path)
            })
            .cloned()
            .collect();
        if !pruned.is_empty() {
            let valid =
                || still_mounted() && crate::drives::drive_db::verify_id(root, drive_id).is_ok();
            delete_photo_paths(&conn, &thumb_dir, drive_id, &pruned, &valid)?;
            report.pruned += pruned.len() as u64;
        }
        if let Err(e) = faces::sweep_missing(&conn) {
            tracing::warn!(error = %e, "could not sweep face data for removed photos");
        }
    }
    Ok((report, mailbaks, pruned))
}

/// Apply a folder's `.nomedia` marker change. Adding the marker drops photos
/// under that folder; removing it rescans only missing/changed media through
/// the catalog-backed reconcile path.
pub fn apply_folder_policy(
    drive_id: &str,
    root: &Path,
    folder: &str,
    still_mounted: &dyn Fn() -> bool,
) -> anyhow::Result<Vec<String>> {
    crate::drives::drive_db::verify_id(root, drive_id)?;
    if !still_mounted() {
        anyhow::bail!("drive went away");
    }
    let folder = folder.trim_matches('/');
    if !rel_dir_excluded(root, folder) {
        reconcile_drive(drive_id, root, false, still_mounted)?;
        return Ok(Vec::new());
    }
    let thumb_dir = thumbs_dir(root)
        .ok_or_else(|| anyhow::anyhow!("drive is not adopted — no .luna-<uuid> marker"))?;
    prepare_thumbs_dir(root, &thumb_dir)?;
    let conn = open_drive_db(root)?;
    let mut stale = Vec::new();
    {
        let mut stmt = conn.prepare("SELECT path FROM photos")?;
        let mut rows = stmt.query([])?;
        while let Some(row) = rows.next()? {
            let Ok(path) = row.get::<_, String>(0) else {
                continue;
            };
            if container::split_ref(&path).is_some() {
                continue;
            }
            let inside = folder.is_empty()
                || path
                    .strip_prefix(folder)
                    .is_some_and(|rest| rest.starts_with('/'));
            if inside {
                stale.push(path);
            }
        }
    }
    if !stale.is_empty() {
        if !still_mounted() {
            anyhow::bail!("drive went away before photos could be updated");
        }
        crate::drives::drive_db::verify_id(root, drive_id)?;
        let valid =
            || still_mounted() && crate::drives::drive_db::verify_id(root, drive_id).is_ok();
        delete_photo_paths(&conn, &thumb_dir, drive_id, &stale, &valid)?;
        if let Err(e) = faces::sweep_missing(&conn) {
            tracing::warn!(error = %e, "could not sweep face data for excluded photos");
        }
    }
    Ok(stale)
}

/// Drop photo rows and their local references/previews in one transaction.
fn delete_photo_paths(
    conn: &Connection,
    thumb_dir: &Path,
    drive_id: &str,
    paths: &[String],
    still_valid: &dyn Fn() -> bool,
) -> anyhow::Result<()> {
    if paths.is_empty() {
        return Ok(());
    }
    let tx = conn.unchecked_transaction()?;
    let mut valid = true;
    {
        let mut photos = tx.prepare("DELETE FROM photos WHERE path = ?1")?;
        let mut favorites = tx.prepare("DELETE FROM favorites WHERE path = ?1")?;
        for path in paths {
            if !still_valid() {
                valid = false;
                break;
            }
            photos.execute(params![path])?;
            favorites.execute(params![path])?;
        }
    }
    if !valid || !still_valid() {
        tx.rollback()?;
        anyhow::bail!("drive went away before deleted photos could be saved");
    }
    tx.commit()?;
    for path in paths {
        if let Err(e) = faces::cleanup_photo(conn, path) {
            tracing::warn!(error = %e, path, "could not remove face data for removed photo");
        }
        remove_preview_in(thumb_dir, drive_id, path);
    }
    Ok(())
}

/// Remove cached thumbnails from older recipes.
fn sweep_old_thumbs(thumb_dir: &Path) {
    // Filenames carry THUMB_GEN — sweep thumbs from older recipes so a
    // quality change doesn't leak disk or keep serving the old encode. The
    // grid-sized ones are `.s.v{gen}.webp`; `.s.` JPEGs are an old format.
    let gen_suffix = format!(".v{THUMB_GEN}.jpg");
    let small_suffix = format!(".s.v{THUMB_GEN}.webp");
    if let Ok(entries) = std::fs::read_dir(thumb_dir) {
        for entry in entries.flatten() {
            let name = entry.file_name();
            let Some(name) = name.to_str() else {
                continue;
            };
            let stale = if name.ends_with(".jpg") {
                !name.ends_with(&gen_suffix) || name.contains(".s.")
            } else {
                name.ends_with(".webp") && !name.ends_with(&small_suffix)
            };
            if stale {
                let _ = std::fs::remove_file(entry.path());
            }
        }
    }
}

/// Decode and write a batch of media rows on bounded workers, flushing the
/// drive microdb in transactions. `still_mounted` is checked between rows;
/// a drive that went away stops before flushing the next batch.
fn run_scan_work(
    conn: &mut Connection,
    todo: Vec<ScanWork>,
    report: &mut ScanReport,
    still_mounted: &dyn Fn() -> bool,
) -> anyhow::Result<()> {
    if todo.is_empty() {
        return Ok(());
    }
    let workers = scan_workers().min(todo.len());
    let todo = std::sync::Mutex::new(todo.into_iter());
    let (tx, rx) = std::sync::mpsc::sync_channel::<(PendingUpsert, ScanOutcome)>(workers * 4);
    let mut pending: Vec<PendingUpsert> = Vec::with_capacity(BATCH_UPSERT);
    let mut write_err: Option<anyhow::Error> = None;
    let mut canceled = false;
    std::thread::scope(|scope| {
        for worker in 0..workers {
            let tx = tx.clone();
            let todo = &todo;
            scope.spawn(move || {
                set_batch_decode_slot(worker);
                loop {
                    let work = todo.lock().unwrap().next();
                    let Some(work) = work else {
                        break;
                    };
                    if tx.send(index_scanned_file(work)).is_err() {
                        break;
                    }
                }
            });
        }
        drop(tx);
        loop {
            if !still_mounted() {
                canceled = true;
                break;
            }
            match rx.recv_timeout(std::time::Duration::from_millis(200)) {
                Ok((row, outcome)) => {
                    if !still_mounted() {
                        canceled = true;
                        break;
                    }
                    report.found += 1;
                    report.failed += u64::from(outcome.failed);
                    pending.push(row);
                    if let Err(e) = flush_if_full(conn, &mut pending) {
                        write_err = Some(e);
                        break;
                    }
                }
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => continue,
                Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break,
            }
        }
        drop(rx);
        if canceled || write_err.is_some() {
            return;
        }
        if let Err(e) = flush_batch(conn, &mut pending) {
            write_err = Some(e);
        }
    });
    if let Some(e) = write_err {
        return Err(e);
    }
    if canceled {
        anyhow::bail!("the drive went away while photos were being indexed");
    }
    Ok(())
}

/// One media file found by [`reconcile_drive`] or [`scan_drive`] that needs
/// (re)indexing.
pub(crate) struct ScanWork {
    path_buf: PathBuf,
    rel: String,
    name: String,
    size: i64,
    mtime: i64,
    kind: &'static str,
}

#[derive(Default)]
struct ScanOutcome {
    failed: bool,
}

/// Metadata workers for a scan: all cores but one (the web UI keeps one),
/// at most 3, and fewer when free memory is short.
pub(crate) fn scan_workers() -> usize {
    let cores = std::thread::available_parallelism().map_or(1, |n| n.get());
    let by_memory = (crate::budget::limits().available_bytes / (256 * 1024 * 1024)) as usize;
    cores.saturating_sub(1).min(3).min(by_memory).max(1)
}

/// Cheap header-only dimensions for a still image (EXIF-orientation aware).
/// Never decodes pixels; a format whose size cannot be read from its header
/// is left at 0.
fn probe_image_dimensions(src: &Path) -> (u32, u32) {
    let Some(format) = formats::for_path(src) else {
        return (0, 0);
    };
    match format.decode {
        formats::Decode::Jpeg | formats::Decode::Image => {
            let limits = crate::budget::limits();
            let mut img_limits = image::Limits::default();
            img_limits.max_image_width = Some(limits.max_image_dim);
            img_limits.max_image_height = Some(limits.max_image_dim);
            img_limits.max_alloc = Some(limits.decode_max_bytes);
            let Ok(reader) = ImageReader::open(src) else {
                return (0, 0);
            };
            let Ok(mut reader) = reader.with_guessed_format() else {
                return (0, 0);
            };
            reader.limits(img_limits);
            let Ok(mut decoder) = reader.into_decoder() else {
                return (0, 0);
            };
            let orientation = image::ImageDecoder::orientation(&mut decoder)
                .unwrap_or(image::metadata::Orientation::NoTransforms);
            let (w, h) = image::ImageDecoder::dimensions(&decoder);
            if w == 0 || h == 0 {
                return (0, 0);
            }
            displayed_size(w, h, orientation)
        }
        formats::Decode::Heif => {
            let Some(head) = raw::head(src, 4 * 1024 * 1024) else {
                return (0, 0);
            };
            let Some(layout) = heif::layout(&head) else {
                return (0, 0);
            };
            (layout.width, layout.height)
        }
        formats::Decode::Raw => (0, 0),
    }
}

/// EXIF, place and dimensions for one file. Runs on a scan worker thread.
/// Thumbnails are generated on demand, never here.
fn index_scanned_file(work: ScanWork) -> (PendingUpsert, ScanOutcome) {
    let ScanWork {
        path_buf,
        rel,
        name,
        size,
        mtime,
        kind,
    } = work;
    let limits = crate::budget::limits();
    if (size as u64) > limits.source_max_bytes {
        let row = PendingUpsert {
            path: rel,
            name,
            size,
            mtime,
            taken_at: 0,
            kind: kind.to_string(),
            width: 0,
            height: 0,
            lat: None,
            lon: None,
            place_label: String::new(),
            place_city: String::new(),
            place_region: String::new(),
            place_country: String::new(),
            camera_make: String::new(),
            camera_model: String::new(),
            lens: String::new(),
            iso: 0,
            focal_mm: 0.0,
            flash: -1,
            duration_secs: 0,
            has_thumb: THUMB_NONE,
        };
        return (row, ScanOutcome { failed: true });
    }

    let mut meta = crate::photos::exif::capture_meta(&path_buf).unwrap_or_default();
    let video = if kind == "video" {
        crate::photos::video::probe(&path_buf)
    } else {
        crate::photos::video::VideoMeta::default()
    };
    video.fill_capture(&mut meta);
    // `0` means no EXIF capture date; list/sort fall back to mtime.
    let taken_at = meta.taken_at.unwrap_or(0);
    let lat = meta.lat;
    let lon = meta.lon;
    let camera_make = meta.camera_make.unwrap_or_default();
    let camera_model = meta.camera_model.unwrap_or_default();
    let lens = meta.lens.unwrap_or_default();
    let iso = meta.iso.unwrap_or(0);
    let focal_mm = meta.focal_mm.unwrap_or(0.0);
    let flash = flash_to_i64(meta.flash);
    let place = match (lat, lon) {
        (Some(la), Some(lo)) => crate::photos::places::index().enrich(la, lo),
        _ => crate::photos::places::PlaceInfo::default(),
    };

    let (width, height) = if kind == "video" {
        (video.width, video.height)
    } else {
        probe_image_dimensions(&path_buf)
    };
    let duration_secs = video.duration_secs;

    let row = PendingUpsert {
        path: rel,
        name,
        size,
        mtime,
        taken_at,
        kind: kind.to_string(),
        width,
        height,
        lat,
        lon,
        place_label: place.label,
        place_city: place.city.to_string(),
        place_region: place.region.to_string(),
        place_country: place.country.to_string(),
        camera_make,
        camera_model,
        lens,
        iso,
        focal_mm,
        flash,
        duration_secs,
        has_thumb: THUMB_NONE,
    };
    (row, ScanOutcome::default())
}

fn flush_if_full(conn: &mut Connection, pending: &mut Vec<PendingUpsert>) -> anyhow::Result<()> {
    if pending.len() >= BATCH_UPSERT {
        flush_batch(conn, pending)?;
    }
    Ok(())
}

fn flush_batch(conn: &mut Connection, pending: &mut Vec<PendingUpsert>) -> anyhow::Result<()> {
    if pending.is_empty() {
        return Ok(());
    }
    let tx = conn.unchecked_transaction()?;
    {
        let mut upsert = tx.prepare_cached(
            "INSERT INTO photos (path, name, size, mtime, taken_at, kind, width, height, lat, lon, place_label, place_city, place_region, place_country, camera_make, camera_model, lens, iso, focal_mm, flash, duration_secs, has_thumb)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22)
             ON CONFLICT(path) DO UPDATE SET
               name = excluded.name,
               size = excluded.size,
               mtime = excluded.mtime,
               taken_at = excluded.taken_at,
               kind = excluded.kind,
               width = excluded.width,
               height = excluded.height,
               lat = excluded.lat,
               lon = excluded.lon,
               place_label = excluded.place_label,
               place_city = excluded.place_city,
               place_region = excluded.place_region,
               place_country = excluded.place_country,
               camera_make = excluded.camera_make,
               camera_model = excluded.camera_model,
               lens = excluded.lens,
               iso = excluded.iso,
               focal_mm = excluded.focal_mm,
               flash = excluded.flash,
               duration_secs = excluded.duration_secs,
               has_thumb = excluded.has_thumb",
        )?;
        for row in pending.drain(..) {
            upsert.execute(params![
                row.path,
                row.name,
                row.size,
                row.mtime,
                row.taken_at,
                row.kind,
                row.width as i64,
                row.height as i64,
                row.lat,
                row.lon,
                row.place_label,
                row.place_city,
                row.place_region,
                row.place_country,
                row.camera_make,
                row.camera_model,
                row.lens,
                row.iso as i64,
                row.focal_mm,
                row.flash,
                row.duration_secs as i64,
                row.has_thumb,
            ])?;
        }
    }
    tx.commit()?;
    Ok(())
}

fn photo_cache_row(conn: &Connection, rel: &str) -> anyhow::Result<Option<(i64, i64)>> {
    let mut stmt = conn.prepare_cached("SELECT size, mtime FROM photos WHERE path = ?1")?;
    let mut rows = stmt.query(params![rel])?;
    if let Some(row) = rows.next()? {
        Ok(Some((row.get(0)?, row.get(1)?)))
    } else {
        Ok(None)
    }
}

/// Fast path: EXIF and dimensions into a DB row so the photo shows in the
/// timeline immediately. Thumbnails are built on demand by the thumb endpoint.
pub fn index_one_meta(drive_id: &str, root: &Path, rel: &str) -> anyhow::Result<Option<()>> {
    let path_buf = root.join(crate::private::disk_rel(root, rel));
    if !path_buf.is_file() || !is_media(&path_buf) || rel_excluded(root, rel) {
        return Ok(None);
    }
    let meta = std::fs::symlink_metadata(&path_buf)?;
    let name = crate::files::leaf_of(&path_buf).unwrap_or_else(|| rel.to_string());
    let size = meta.len() as i64;
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    let kind = if is_video(&path_buf) {
        "video"
    } else {
        "image"
    };
    let mut conn = open_drive_db(root)?;
    match photo_cache_row(&conn, rel) {
        Ok(Some((old_size, old_mtime))) if old_size == size && old_mtime == mtime => {
            return Ok(Some(()));
        }
        Ok(Some(_)) => {
            // The file changed on disk; drop the stale thumbnail so the next
            // thumb request rebuilds it.
            invalidate_thumb_files(root, drive_id, rel);
        }
        _ => {}
    }
    let mut meta = crate::photos::exif::capture_meta(&path_buf).unwrap_or_default();
    let video = if kind == "video" {
        crate::photos::video::probe(&path_buf)
    } else {
        crate::photos::video::VideoMeta::default()
    };
    video.fill_capture(&mut meta);
    let taken_at = meta.taken_at.unwrap_or(0);
    let lat = meta.lat;
    let lon = meta.lon;
    let camera_make = meta.camera_make.unwrap_or_default();
    let camera_model = meta.camera_model.unwrap_or_default();
    let lens = meta.lens.unwrap_or_default();
    let iso = meta.iso.unwrap_or(0);
    let focal_mm = meta.focal_mm.unwrap_or(0.0);
    let flash = flash_to_i64(meta.flash);
    let place = match (lat, lon) {
        (Some(la), Some(lo)) => crate::photos::places::index().enrich(la, lo),
        _ => crate::photos::places::PlaceInfo::default(),
    };
    let duration_secs = video.duration_secs;
    let (width, height) = if kind == "video" {
        (video.width, video.height)
    } else {
        probe_image_dimensions(&path_buf)
    };
    let mut pending = vec![PendingUpsert {
        path: rel.to_string(),
        name,
        size,
        mtime,
        taken_at,
        kind: kind.to_string(),
        width,
        height,
        lat,
        lon,
        place_label: place.label,
        place_city: place.city.to_string(),
        place_region: place.region.to_string(),
        place_country: place.country.to_string(),
        camera_make,
        camera_model,
        lens,
        iso,
        focal_mm,
        flash,
        duration_secs,
        has_thumb: THUMB_NONE,
    }];
    flush_batch(&mut conn, &mut pending)?;
    Ok(Some(()))
}

/// Magic-byte check that a file really is the media its extension claims.
/// Only the formats Photos accepts need recognizing — the gate is
/// "looks like photo or video bytes", not exact format identification. A
/// `.jpg` holding markup (or anything else a browser could render) fails it.
pub fn sniff_media_file(path: &Path) -> bool {
    let Ok(mut file) = std::fs::File::open(path) else {
        return false;
    };
    let mut head = [0u8; 32];
    let n = std::io::Read::read(&mut file, &mut head).unwrap_or(0);
    sniff_media_bytes(&head[..n])
}

/// Magic-byte media recognizer on the file's first bytes.
pub(crate) fn sniff_media_bytes(head: &[u8]) -> bool {
    // JPEG: SOI + marker.
    if head.starts_with(&[0xFF, 0xD8, 0xFF]) {
        return true;
    }
    // PNG signature.
    if head.starts_with(&[0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]) {
        return true;
    }
    // GIF87a / GIF89a.
    if head.starts_with(b"GIF87a") || head.starts_with(b"GIF89a") {
        return true;
    }
    // WebP: RIFF container tagged WEBP.
    if head.len() >= 12 && head.starts_with(b"RIFF") && &head[8..12] == b"WEBP" {
        return true;
    }
    // BMP.
    if head.starts_with(b"BM") {
        return true;
    }
    // TIFF, little or big endian. Most camera RAW files (DNG, CR2, NEF, ARW,
    // PEF, SRW…) are TIFF underneath.
    if head.starts_with(&[b'I', b'I', 0x2A, 0x00]) || head.starts_with(&[b'M', b'M', 0x00, 0x2A]) {
        return true;
    }
    // RAW containers with their own headers (ORF, RW2, RAF).
    if raw::sniff_raw_bytes(head) {
        return true;
    }
    // ISO-BMFF family — HEIC/HEIF/HIF/AVIF, CR3 and MP4/MOV/M4V all open with
    // a box length followed by `ftyp` at offset 4.
    if head.len() >= 12 && &head[4..8] == b"ftyp" {
        return true;
    }
    // WebM / Matroska EBML header.
    if head.starts_with(&[0x1A, 0x45, 0xDF, 0xA3]) {
        return true;
    }
    false
}

/// Index a single media file (meta + thumb). Used by shared-album uploads and tests.
pub fn index_one(drive_id: &str, root: &Path, rel: &str) -> anyhow::Result<Option<Photo>> {
    // Contribution accept path: the extension alone doesn't prove media —
    // a renamed HTML file must not land in shared albums. `resolve_child`
    // also keeps planted links inside the drive.
    let Ok(abs) = luna_core::path::resolve_child(root, rel) else {
        return Ok(None);
    };
    if !is_media(&abs) || !sniff_media_file(&abs) {
        return Ok(None);
    }
    if index_one_meta(drive_id, root, rel)?.is_none() {
        return Ok(None);
    }
    let conn = open_drive_db(root)?;
    let mut stmt = conn.prepare(
        "SELECT path, name, size, COALESCE(NULLIF(taken_at, 0), mtime), kind, width, height, lat, lon, place_label,
                camera_make, camera_model, lens, iso, focal_mm, flash, duration_secs, has_thumb,
                taken_at = 0
         FROM photos WHERE path = ?1",
    )?;
    let photo = stmt
        .query_row(params![rel], |row| {
            let path: String = row.get(0)?;
            let name: String = row.get(1)?;
            let size: i64 = row.get(2)?;
            let taken_at: i64 = row.get(3)?;
            let kind: String = row.get(4)?;
            let width: i64 = row.get(5)?;
            let height: i64 = row.get(6)?;
            let lat: Option<f64> = row.get(7)?;
            let lon: Option<f64> = row.get(8)?;
            let place_label: String = row.get(9)?;
            let camera_make: String = row.get(10)?;
            let camera_model: String = row.get(11)?;
            let lens: String = row.get(12)?;
            let iso: i64 = row.get(13)?;
            let focal_mm: f64 = row.get(14)?;
            let flash: i64 = row.get(15)?;
            let duration_secs: i64 = row.get(16)?;
            let has_thumb: i64 = row.get(17)?;
            let date_estimated: bool = row.get(18)?;
            Ok(Photo {
                drive_id: drive_id.to_string(),
                path: path.clone(),
                name,
                size: size as u64,
                taken_at,
                date_estimated,
                width: width as u32,
                height: height as u32,
                thumb: thumb_url_for(drive_id, &path, has_thumb),
                kind,
                lat,
                lon,
                place_label: if place_label.is_empty() {
                    None
                } else {
                    Some(place_label)
                },
                camera_make,
                camera_model,
                lens,
                iso: iso.max(0) as u32,
                focal_mm,
                flash,
                duration_secs: duration_secs.max(0) as u32,
                favorited: false,
                search_match: None,
            })
        })
        .optional()?;
    Ok(photo)
}

pub fn remove_indexed_path(root: &Path, drive_id: &str, rel: &str) -> anyhow::Result<()> {
    if photos_db_path(root).is_none() {
        return Ok(());
    }
    let conn = open_drive_db(root)?;
    conn.execute("DELETE FROM photos WHERE path = ?1", params![rel])?;
    conn.execute("DELETE FROM favorites WHERE path = ?1", params![rel])?;
    if let Err(e) = faces::cleanup_photo(&conn, rel) {
        tracing::warn!(error = %e, path = rel, "could not remove face data for deleted photo");
    }
    drop(conn);
    remove_previews(root, drive_id, rel);
    Ok(())
}

/// Move an indexed path (same drive). Falls back to remove+reindex if the
/// destination is media that still needs a fresh EXIF pass.
pub fn rename_indexed_path(
    root: &Path,
    drive_id: &str,
    from: &str,
    to: &str,
) -> anyhow::Result<()> {
    if photos_db_path(root).is_none() {
        return Ok(());
    }
    let conn = open_drive_db(root)?;
    let name = Path::new(to)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or(to);
    let updated = conn.execute(
        "UPDATE photos SET path = ?1, name = ?2 WHERE path = ?3",
        params![to, name, from],
    )?;
    conn.execute(
        "UPDATE favorites SET path = ?1 WHERE path = ?2",
        params![to, from],
    )?;
    if let Err(e) = faces::rename_photo(&conn, from, to) {
        tracing::warn!(error = %e, from, to, "could not rename face data for moved photo");
    }
    if let (Some(old_thumb), Some(new_thumb)) = (
        thumb_path(root, drive_id, from),
        thumb_path(root, drive_id, to),
    ) && old_thumb.exists()
    {
        if let Some(dir) = thumbs_dir(root) {
            let _ = std::fs::create_dir_all(dir);
        }
        let _ = std::fs::rename(&old_thumb, &new_thumb);
    }
    if updated == 0 && should_reindex_after_rename(to) {
        drop(conn);
        let _ = index_one_meta(drive_id, root, to);
    }
    Ok(())
}

fn should_reindex_after_rename(rel: &str) -> bool {
    is_media(Path::new(rel))
}

/// Checks every thumbnail source passes. Returns the source's size.
fn check_thumb_source(src: &Path) -> anyhow::Result<u64> {
    // A source that resolves into Luna's own namespace (thumbs,
    // trash, the microdb itself) must never be thumbnailed: album
    // and link surfaces reach here through paths a member only *named*, and
    // a symlink they planted must not read out `.luna-*` contents for them.
    if let Ok(canonical) = src.canonicalize()
        && crate::files::is_internal_abs(&canonical.to_string_lossy())
    {
        anyhow::bail!("Luna can't make a thumbnail from that file");
    }
    let limits = crate::budget::limits();
    let meta = std::fs::symlink_metadata(src)?;
    if meta.len() > limits.source_max_bytes {
        anyhow::bail!("photo is too large to preview with the free memory on this Luna");
    }
    Ok(meta.len())
}

/// Stage one helper (used by benchmarks/tests, not by scans): from the picture
/// embedded in the file when it is big enough for the grid, else the full
/// decode. Returns (width, height, was_created, `THUMB_FULL` or
/// `THUMB_PREVIEW`); the size is the photo's own, the same the full path
/// reports.
pub fn ensure_thumb_first(
    src: &Path,
    dest: &Path,
    kind: &str,
) -> anyhow::Result<(u32, u32, bool, i64)> {
    if dest.exists() {
        return Ok((0, 0, false, existing_thumb_quality(dest)));
    }
    if kind == "image" {
        let len = check_thumb_source(src)?;
        let mut perf = crate::perf::Timer::debug("D5", "photos.thumb_preview");
        perf.field("bytes", len);
        if let Some(found) = embedded_preview(src, dest) {
            let (pw, ph) = (found.image.width(), found.image.height());
            save_thumb_image(&found.image, dest)?;
            // A preview that already fills the thumbnail box (a camera's
            // 1–2 MP MPF picture) is as good as a full decode: done.
            let quality = if pw.max(ph) >= THUMB_MAX {
                THUMB_FULL
            } else {
                THUMB_PREVIEW
            };
            perf.field("quality", quality);
            return Ok((found.width, found.height, true, quality));
        }
        perf.field("quality", "none");
    }
    ensure_thumb(src, dest, kind).map(|(w, h, made)| (w, h, made, THUMB_FULL))
}

/// Whether a thumbnail already on disk is full quality. A preview is smaller
/// than the thumbnail box; so is a small photo's full thumbnail, which then
/// gets one cheap, needless upgrade rather than a preview kept for good.
fn existing_thumb_quality(dest: &Path) -> i64 {
    match image::image_dimensions(dest) {
        Ok((w, h)) if w.max(h) >= THUMB_MAX => THUMB_FULL,
        _ => THUMB_PREVIEW,
    }
}

/// A photo's size as it shows: EXIF orientations 5–8 turn it a quarter.
pub(crate) fn displayed_size(
    w: u32,
    h: u32,
    orientation: image::metadata::Orientation,
) -> (u32, u32) {
    use image::metadata::Orientation::*;
    match orientation {
        Rotate90 | Rotate270 | Rotate90FlipH | Rotate270FlipH => (h, w),
        _ => (w, h),
    }
}

fn embedded_preview(src: &Path, dest: &Path) -> Option<preview::Embedded> {
    // Only JPEG and HEIC store a smaller picture inside. PNG, GIF, WebP, BMP
    // and TIFF have none, and a RAW's whole thumbnail is already that cheap,
    // so none of them is read here just to be read again.
    let decode = formats::for_path(src)?.decode;
    if !matches!(decode, formats::Decode::Jpeg | formats::Decode::Heif) {
        return None;
    }
    let bytes = read_capped(src, crate::budget::limits().source_max_bytes).ok()?;
    if decode == formats::Decode::Heif {
        preview::heif_preview(src, &bytes, dest)
    } else {
        preview::jpeg_preview(&bytes)
    }
}

/// Encode `img` as the thumbnail at `dest`, shrunk to fit THUMB_MAX (never
/// enlarged), through a unique temp file so readers never see half a JPEG and
/// two writers never share a temp.
fn save_thumb_image(img: &image::DynamicImage, dest: &Path) -> anyhow::Result<()> {
    let fits = img.width() <= THUMB_MAX && img.height() <= THUMB_MAX;
    let resized;
    let thumb = if fits {
        img
    } else {
        resized = resize_lanczos3(img, THUMB_MAX);
        &resized
    };
    write_thumb_jpeg(thumb, dest)
}

static THUMB_TMP_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

/// Unique sibling temp path: `{name}.{tag}.{pid}.{seq}.{ext}`. Leftovers do
/// not end in the recipe's `.jpg`/`.webp` name, so a scan sweeps them.
fn thumb_tmp_path(dest: &Path, tag: &str, ext: &str) -> PathBuf {
    let seq = THUMB_TMP_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let name = dest.file_name().and_then(|n| n.to_str()).unwrap_or("thumb");
    dest.with_file_name(format!("{name}.{tag}.{}.{seq}.{ext}", std::process::id()))
}

fn write_thumb_jpeg(thumb: &image::DynamicImage, dest: &Path) -> anyhow::Result<()> {
    let tmp = thumb_tmp_path(dest, "enc", "tmp");
    if let Some(parent) = tmp.parent() {
        std::fs::create_dir_all(parent)?;
    }
    {
        let mut out = std::io::BufWriter::new(std::fs::File::create(&tmp)?);
        // JPEG takes 8-bit RGB or grey only: PNG previews (HEIC) may carry
        // alpha, and TIFF scans are often 16-bit.
        let rgb;
        let thumb = if matches!(thumb.color(), image::ColorType::Rgb8 | image::ColorType::L8) {
            thumb
        } else {
            rgb = image::DynamicImage::ImageRgb8(thumb.to_rgb8());
            &rgb
        };
        thumb.write_with_encoder(image::codecs::jpeg::JpegEncoder::new_with_quality(
            &mut out,
            THUMB_JPEG_QUALITY,
        ))?;
        std::io::Write::flush(&mut out)?;
    }
    if let Err(e) = std::fs::rename(&tmp, dest) {
        let _ = std::fs::remove_file(&tmp);
        return Err(e.into());
    }
    Ok(())
}

/// Stage two (D5), run only when the full photo is opened: replace a preview
/// thumbnail with a full-quality one, on up to `workers` threads; in the
/// `background` at idle CPU priority. Every RAM cache drops the old
/// thumbnail. Returns how many were upgraded.
pub fn upgrade_thumbs(
    drive_id: &str,
    root: &Path,
    rels: &[String],
    workers: usize,
    background: bool,
) -> anyhow::Result<usize> {
    let thumb_dir = thumbs_dir(root)
        .filter(|dir| thumbs_dir_is_real(root, dir))
        .ok_or_else(|| anyhow::anyhow!("drive is not adopted — no .luna-<uuid> marker"))?;
    let next = std::sync::atomic::AtomicUsize::new(0);
    let (tx, rx) = std::sync::mpsc::channel::<(String, Option<(u32, u32)>)>();
    std::thread::scope(|scope| {
        for worker in 0..workers.max(1) {
            let (tx, next, thumb_dir) = (tx.clone(), &next, &thumb_dir);
            scope.spawn(move || {
                if background {
                    lower_thread_priority();
                    set_batch_decode_slot(worker);
                }
                loop {
                    let i = next.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                    let Some(rel) = rels.get(i) else {
                        break;
                    };
                    let src = root.join(crate::private::disk_rel(root, rel));
                    let dest = thumb_path_in(thumb_dir, drive_id, rel);
                    let size = rebuild_full_thumb(&src, &dest).ok();
                    if tx.send((rel.clone(), size)).is_err() {
                        break;
                    }
                }
            });
        }
    });
    drop(tx);
    let conn = open_drive_db(root)?;
    let mut done = 0;
    let tx = conn.unchecked_transaction()?;
    for (rel, size) in rx {
        // A failed full build (no HEIC decoder, too little free memory)
        // keeps the preview as the thumbnail rather than retrying forever.
        match size {
            Some((w, h)) => tx.execute(
                "UPDATE photos SET has_thumb = ?1, width = ?2, height = ?3 WHERE path = ?4 AND has_thumb = ?5",
                params![THUMB_FULL, w as i64, h as i64, rel, THUMB_PREVIEW],
            )?,
            None => tx.execute(
                "UPDATE photos SET has_thumb = ?1 WHERE path = ?2 AND has_thumb = ?3",
                params![THUMB_FULL, rel, THUMB_PREVIEW],
            )?,
        };
        if size.is_some() {
            crate::drives::ram_cache::thumb_replaced(drive_id, &rel);
            done += 1;
        }
    }
    tx.commit()?;
    Ok(done)
}

/// Make sure `rel`'s thumbnail is the full-quality one, upgrading a preview
/// now. For HEIC, whose thumbnail doubles as the photo viewer's picture.
pub fn ensure_full_thumb(drive_id: &str, root: &Path, rel: &str) -> anyhow::Result<()> {
    let conn = open_drive_db(root)?;
    let quality: Option<i64> = conn
        .query_row(
            "SELECT has_thumb FROM photos WHERE path = ?1",
            params![rel],
            |r| r.get(0),
        )
        .optional()?;
    drop(conn);
    if quality == Some(THUMB_PREVIEW) {
        upgrade_thumbs(drive_id, root, &[rel.to_string()], 1, false)?;
    }
    Ok(())
}

/// Build the full-quality thumbnail beside `dest` and swap it in.
fn rebuild_full_thumb(src: &Path, dest: &Path) -> anyhow::Result<(u32, u32)> {
    let kind = if is_video(src) { "video" } else { "image" };
    // A unique `.jpg` sibling, so concurrent upgrades never share a temp and a
    // scan sweeps a leftover.
    let fresh = thumb_tmp_path(dest, "full", "jpg");
    let (w, h, _) = ensure_thumb(src, &fresh, kind)?;
    std::fs::rename(&fresh, dest)?;
    Ok((w, h))
}

/// Run this thread at idle CPU priority (Linux `SCHED_IDLE`): it only gets
/// cores nothing else wants.
fn lower_thread_priority() {
    #[cfg(target_os = "linux")]
    // SAFETY: plain syscalls on the calling thread; an all-zero
    // `sched_param` is valid (priority 0, which SCHED_IDLE requires).
    unsafe {
        let param: libc::sched_param = std::mem::zeroed();
        if libc::sched_setscheduler(0, libc::SCHED_IDLE, &param) != 0 {
            let _ = libc::setpriority(libc::PRIO_PROCESS, 0, 19);
        }
    }
}

/// Generate a JPEG thumbnail (fit within THUMB_MAX). Returns (width, height, was_created).
pub fn ensure_thumb(src: &Path, dest: &Path, kind: &str) -> anyhow::Result<(u32, u32, bool)> {
    if dest.exists() {
        return Ok((0, 0, false));
    }
    let len = check_thumb_source(src)?;
    // One thumbnail (D5), at debug: LUNA_PERF=debug.
    let mut perf = crate::perf::Timer::debug("D5", "photos.thumb");
    perf.field("bytes", len);
    if kind == "video" {
        perf.field("kind", "video");
        return ensure_video_thumb(src, dest);
    }
    if crate::photos::heif::is_heif(src) {
        perf.field("kind", "heic");
        return ensure_heif_thumb(src, dest);
    }
    if raw::is_raw(src) {
        perf.field("kind", "raw");
        return ensure_raw_thumb(src, dest);
    }
    perf.field("kind", "image");
    decode_and_save_thumb(src, dest)
}

/// A camera RAW's thumbnail: the JPEG the camera stored inside it, scaled
/// down like any other JPEG. The raw's own EXIF turn applies when the
/// picture carries none.
fn ensure_raw_thumb(src: &Path, dest: &Path) -> anyhow::Result<(u32, u32, bool)> {
    let max = crate::budget::limits().source_max_bytes;
    let found = raw::preview_from_file(src, max)
        .ok_or_else(|| anyhow::anyhow!("no picture is stored inside this RAW file"))?;
    let (img, w, h, own) = decode_jpeg_scaled(&found.jpeg, THUMB_MAX)
        .ok_or_else(|| anyhow::anyhow!("could not decode the picture inside this RAW file"))?;
    let orientation = if own == image::metadata::Orientation::NoTransforms {
        found.orientation
    } else {
        own
    };
    let mut thumb = if img.width().max(img.height()) > THUMB_MAX {
        resize_lanczos3(&img, THUMB_MAX)
    } else {
        img
    };
    thumb.apply_orientation(orientation);
    write_thumb_jpeg(&thumb, dest)?;
    let (w, h) = displayed_size(w, h, orientation);
    Ok((w, h, true))
}

fn ensure_video_thumb(src: &Path, dest: &Path) -> anyhow::Result<(u32, u32, bool)> {
    let ffmpeg = which_ffmpeg();
    let Some(ffmpeg) = ffmpeg else {
        anyhow::bail!("ffmpeg not available");
    };
    let _permit = crate::budget::acquire_heif_slot_blocking();
    // Must end in `.jpg` so ffmpeg can pick an image muxer. A unique name
    // keeps concurrent builds from sharing one output file.
    let tmp = thumb_tmp_path(dest, "vid", "jpg");
    if let Some(parent) = tmp.parent() {
        std::fs::create_dir_all(parent)?;
    }
    // ffmpeg parses attacker-controlled media. It runs as `nobody` with the
    // source on an inherited fd and writes its frame into a nobody-owned
    // staging dir; we copy the result out ourselves.
    let mut io = crate::sandbox::SandboxIo::new()?;
    io.limit_memory(crate::budget::child_memory_limit(DECODE_MEMORY));
    let input = io.input_path(src)?;
    let frame = io.out_path("frame.jpg")?;
    // Frame 0 of a phone video is often black or a blurred start; one second
    // in is usually the real picture. A clip shorter than that yields no
    // frame, so fall back to the very first one.
    let mut staged_ok = false;
    for seek in ["1", "0"] {
        let _ = std::fs::remove_file(&frame);
        let mut cmd = std::process::Command::new(&ffmpeg);
        cmd.arg("-y")
            // One frame needs no thread pool, and the sandbox's address-space
            // cap counts every thread stack: ffmpeg's default pool can fail to
            // start on a many-core box under that cap.
            .args(["-threads", "1"])
            .args(["-ss", seek, "-i"])
            .arg(&input)
            .args([
                "-frames:v",
                "1",
                "-vf",
                &format!("scale='min({THUMB_MAX},iw)':-2"),
                "-q:v",
                "2",
            ])
            .arg(&frame)
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null());
        let status = crate::sandbox::run(&mut cmd, &io, std::time::Duration::from_secs(60))?;
        if status.success() && frame.exists() {
            staged_ok = true;
            break;
        }
    }
    if staged_ok {
        let mut rd = io.open_out("frame.jpg")?;
        let mut wr = std::fs::File::create(&tmp)?;
        std::io::copy(&mut rd, &mut wr)?;
    }
    if !staged_ok || !tmp.exists() {
        let _ = std::fs::remove_file(&tmp);
        anyhow::bail!("ffmpeg could not make a video preview");
    }
    // Re-encode through our pipeline when the frame is huge; otherwise rename.
    match decode_and_save_thumb(&tmp, dest) {
        Ok(r) => {
            let _ = std::fs::remove_file(&tmp);
            Ok(r)
        }
        Err(_) => {
            std::fs::rename(&tmp, dest)?;
            Ok((0, 0, true))
        }
    }
}

fn which_ffmpeg() -> Option<PathBuf> {
    std::env::var_os("PATH").and_then(|paths| {
        for dir in std::env::split_paths(&paths) {
            let cand = dir.join("ffmpeg");
            if cand.is_file() {
                return Some(cand);
            }
        }
        None
    })
}

fn which_ffprobe() -> Option<PathBuf> {
    std::env::var_os("PATH").and_then(|paths| {
        for dir in std::env::split_paths(&paths) {
            let cand = dir.join("ffprobe");
            if cand.is_file() {
                return Some(cand);
            }
        }
        None
    })
}

fn ensure_heif_thumb(src: &Path, dest: &Path) -> anyhow::Result<(u32, u32, bool)> {
    let limits = crate::budget::limits();
    let bytes = read_capped(src, limits.source_max_bytes)?;
    if let Some(jpeg) = crate::photos::heif::jpeg_item_from_heif(&bytes) {
        let work = thumb_tmp_path(dest, "src", "jpg");
        std::fs::write(&work, jpeg)?;
        let result = decode_and_save_thumb(&work, dest);
        let _ = std::fs::remove_file(&work);
        return result;
    }
    drop(bytes);
    let _permit = crate::budget::acquire_heif_slot_blocking();
    let decoded = thumb_tmp_path(dest, "heic-src", "jpg");
    let result = (|| {
        crate::photos::heif::decode_heif_to_jpeg(src, &decoded)?;
        decode_and_save_thumb(&decoded, dest)
    })();
    let _ = std::fs::remove_file(&decoded);
    result
}

fn read_capped(path: &Path, max: u64) -> anyhow::Result<Vec<u8>> {
    let meta = std::fs::metadata(path)?;
    if meta.len() > max {
        anyhow::bail!("file exceeds memory budget ({max} bytes)");
    }
    let mut file = std::fs::File::open(path)?;
    // Don't pre-reserve the whole file: let the buffer grow as it reads so a
    // file that shrinks mid-read never holds an oversized allocation.
    let mut buf = Vec::with_capacity(meta.len().min(1024 * 1024) as usize);
    std::io::Read::read_to_end(&mut file, &mut buf)?;
    if buf.len() as u64 > max {
        anyhow::bail!("file exceeds memory budget ({max} bytes)");
    }
    Ok(buf)
}

/// Fit `img` inside a `max`×`max` box with Lanczos3, the same result as
/// `DynamicImage::resize` but through SIMD (`fast_image_resize`): on a Wyse
/// 3040 a 12 MP photo drops from ~3.6 s to a fraction of a second. Falls
/// back to the `image` resizer for pixel types the fast path rejects.
fn resize_lanczos3(img: &image::DynamicImage, max: u32) -> image::DynamicImage {
    use fast_image_resize::{FilterType, ResizeAlg, ResizeOptions, Resizer};
    let (w, h) = (img.width(), img.height());
    // Like `DynamicImage::resize`, small images are scaled up to fit too.
    let ratio = f64::min(f64::from(max) / f64::from(w), f64::from(max) / f64::from(h));
    let dw = ((f64::from(w) * ratio).round() as u32).clamp(1, max);
    let dh = ((f64::from(h) * ratio).round() as u32).clamp(1, max);
    let mut dst = image::DynamicImage::new(dw, dh, img.color());
    let options = ResizeOptions::new().resize_alg(ResizeAlg::Convolution(FilterType::Lanczos3));
    match Resizer::new().resize(img, &mut dst, &options) {
        Ok(()) => dst,
        Err(_) => img.resize(max, max, image::imageops::FilterType::Lanczos3),
    }
}

thread_local! {
    /// This thread's place among the scan or upgrade workers, when it is one.
    static BATCH_DECODE_SLOT: std::cell::Cell<Option<usize>> = const { std::cell::Cell::new(None) };
}

/// Mark this thread as batch thumbnail worker `slot` (see [`OneCpu`]).
fn set_batch_decode_slot(slot: usize) {
    BATCH_DECODE_SLOT.with(|s| s.set(Some(slot)));
}

/// While alive, keeps a batch worker's JPEG decode on one CPU of its own:
/// the worker's `slot`-th allowed CPU. `jpeg-decoder` starts a thread per
/// colour channel for every photo and hands it each row; spread over all
/// cores that cost about 1.7x the CPU of the same decode on one core (D5,
/// stand-in: a 12 MP phone JPEG went from ~100 ms to ~180 ms). Those
/// threads inherit the mask, and dropping the guard puts the worker's own
/// mask back. Only batch workers pin: one thumbnail asked for by a page
/// keeps the parallel decode.
struct OneCpu {
    #[cfg(target_os = "linux")]
    saved: Option<libc::cpu_set_t>,
}

impl OneCpu {
    fn for_batch_decode() -> Self {
        #[cfg(target_os = "linux")]
        {
            let saved = BATCH_DECODE_SLOT
                .with(std::cell::Cell::get)
                .and_then(Self::pin);
            Self { saved }
        }
        #[cfg(not(target_os = "linux"))]
        Self {}
    }

    /// Pin the calling thread to its `slot`-th allowed CPU; returns the mask
    /// it had.
    #[cfg(target_os = "linux")]
    fn pin(slot: usize) -> Option<libc::cpu_set_t> {
        let size = std::mem::size_of::<libc::cpu_set_t>();
        // SAFETY: affinity calls on the calling thread (pid 0) with a
        // zeroed, correctly sized `cpu_set_t`; CPU_ISSET/CPU_SET only
        // touch bits below CPU_SETSIZE.
        unsafe {
            let mut saved: libc::cpu_set_t = std::mem::zeroed();
            if libc::sched_getaffinity(0, size, &mut saved) != 0 {
                return None;
            }
            let allowed: Vec<usize> = (0..libc::CPU_SETSIZE as usize)
                .filter(|&cpu| libc::CPU_ISSET(cpu, &saved))
                .collect();
            if allowed.len() < 2 {
                return None;
            }
            let mut one: libc::cpu_set_t = std::mem::zeroed();
            libc::CPU_SET(allowed[slot % allowed.len()], &mut one);
            (libc::sched_setaffinity(0, size, &one) == 0).then_some(saved)
        }
    }
}

impl Drop for OneCpu {
    fn drop(&mut self) {
        #[cfg(target_os = "linux")]
        if let Some(saved) = self.saved.take() {
            // SAFETY: restores the mask read by `pin` on this same thread.
            unsafe {
                libc::sched_setaffinity(0, std::mem::size_of::<libc::cpu_set_t>(), &saved);
            }
        }
    }
}

/// A JPEG decoded straight at 1/2, 1/4 or 1/8 size (the smallest that still
/// covers `fit` on its long edge): the scaling happens inside the inverse DCT,
/// so most of the full decode's work is never done (D5). Returns the picture,
/// the photo's frame size and its EXIF orientation; None for anything the
/// scaled decoder can't read, which then takes the regular decode.
///
/// It decodes from memory: through a `Read` of the file (even buffered) the
/// LTO release build made the whole thumbnail over twice as slow.
fn decode_jpeg_scaled(
    bytes: &[u8],
    fit: u32,
) -> Option<(image::DynamicImage, u32, u32, image::metadata::Orientation)> {
    let limits = crate::budget::limits();
    let mut dec = jpeg_decoder::Decoder::new(bytes);
    dec.set_max_decoding_buffer_size(usize::try_from(limits.decode_max_bytes).ok()?);
    dec.read_info().ok()?;
    let info = dec.info()?;
    let (w, h) = (u32::from(info.width), u32::from(info.height));
    if w == 0 || h == 0 || w.max(h) > limits.max_image_dim {
        return None;
    }
    let scale = f64::from(fit) / f64::from(w.max(h));
    let (rw, rh) = if scale < 1.0 {
        (
            ((f64::from(w) * scale).ceil() as u16).max(1),
            ((f64::from(h) * scale).ceil() as u16).max(1),
        )
    } else {
        (info.width, info.height)
    };
    let (ow, oh) = dec.scale(rw, rh).ok()?;
    let pixels = {
        let _pin = OneCpu::for_batch_decode();
        dec.decode().ok()?
    };
    let (ow, oh) = (u32::from(ow), u32::from(oh));
    let img = match dec.info()?.pixel_format {
        jpeg_decoder::PixelFormat::RGB24 => {
            image::DynamicImage::ImageRgb8(image::RgbImage::from_raw(ow, oh, pixels)?)
        }
        jpeg_decoder::PixelFormat::L8 => {
            image::DynamicImage::ImageLuma8(image::GrayImage::from_raw(ow, oh, pixels)?)
        }
        // CMYK and 16-bit: the regular decoder handles them.
        _ => return None,
    };
    let orientation = dec
        .exif_data()
        .and_then(|raw| ::exif::Reader::new().read_raw(raw.to_vec()).ok())
        .and_then(|e| {
            e.get_field(::exif::Tag::Orientation, ::exif::In::PRIMARY)
                .and_then(|f| f.value.get_uint(0))
        })
        .and_then(|v| u8::try_from(v).ok())
        .and_then(image::metadata::Orientation::from_exif)
        .unwrap_or(image::metadata::Orientation::NoTransforms);
    Some((img, w, h, orientation))
}

/// Still WebP through libwebp (already linked for the small thumbnails): it
/// decodes with SIMD, several times faster than the pure-Rust decoder on a
/// small CPU. Animated and oversized files return `None`, and the caller's
/// `image` decoder (which reads an animation's first frame, within limits)
/// takes over.
fn decode_webp_fast(src: &Path) -> Option<image::DynamicImage> {
    if formats::for_path(src)?.ext != "webp" {
        return None;
    }
    let limits = crate::budget::limits();
    let bytes = read_capped(src, limits.source_max_bytes).ok()?;
    let features = webp::BitstreamFeatures::new(&bytes)?;
    let (w, h) = (features.width(), features.height());
    let rgba = u64::from(w) * u64::from(h) * 4;
    if features.has_animation() || w.max(h) > limits.max_image_dim || rgba > limits.decode_max_bytes
    {
        return None;
    }
    let decoded = webp::Decoder::new(&bytes).decode()?;
    let (w, h) = (decoded.width(), decoded.height());
    if decoded.is_alpha() {
        image::RgbaImage::from_raw(w, h, decoded.to_vec()).map(image::DynamicImage::ImageRgba8)
    } else {
        image::RgbImage::from_raw(w, h, decoded.to_vec()).map(image::DynamicImage::ImageRgb8)
    }
}

fn decode_and_save_thumb(src: &Path, dest: &Path) -> anyhow::Result<(u32, u32, bool)> {
    let is_jpeg = std::fs::File::open(src)
        .and_then(|mut f| {
            let mut magic = [0u8; 2];
            std::io::Read::read_exact(&mut f, &mut magic).map(|()| magic == [0xFF, 0xD8])
        })
        .unwrap_or(false);
    let scaled = if is_jpeg {
        let bytes = read_capped(src, crate::budget::limits().source_max_bytes)?;
        decode_jpeg_scaled(&bytes, THUMB_MAX)
    } else {
        None
    };
    if let Some((img, w, h, orientation)) = scaled {
        let mut thumb = if img.width().max(img.height()) > THUMB_MAX {
            resize_lanczos3(&img, THUMB_MAX)
        } else {
            img
        };
        thumb.apply_orientation(orientation);
        write_thumb_jpeg(&thumb, dest)?;
        let (w, h) = displayed_size(w, h, orientation);
        return Ok((w, h, true));
    }
    let limits = crate::budget::limits();
    if let Some(img) = decode_webp_fast(src) {
        let (w, h) = (img.width(), img.height());
        let thumb = resize_lanczos3(&img, THUMB_MAX);
        drop(img);
        // Still WebP carries no EXIF turn worth honouring: cameras do not
        // write it, and phones that do store the pixels upright.
        write_thumb_jpeg(&thumb, dest)?;
        return Ok((w, h, true));
    }
    let mut img_limits = image::Limits::default();
    img_limits.max_image_width = Some(limits.max_image_dim);
    img_limits.max_image_height = Some(limits.max_image_dim);
    img_limits.max_alloc = Some(limits.decode_max_bytes);
    let mut reader = ImageReader::open(src)?.with_guessed_format()?;
    reader.limits(img_limits);
    let mut decoder = reader.into_decoder()?;
    let orientation = image::ImageDecoder::orientation(&mut decoder)
        .unwrap_or(image::metadata::Orientation::NoTransforms);
    let img = image::DynamicImage::from_decoder(decoder)?;
    // The photo's size as it shows (a phone portrait is stored sideways).
    let (w, h) = displayed_size(img.width(), img.height(), orientation);
    // `thumbnail()` is the fast box sampler — visibly soft next to Lanczos3.
    // And save_with_format encodes JPEG at q75; thumbs get an explicit
    // higher quality since they're the only pixels most photos ever show.
    let mut thumb = resize_lanczos3(&img, THUMB_MAX);
    drop(img);
    // Phones store portrait shots sideways plus an EXIF turn; the thumbnail
    // has no EXIF, so turn its pixels (the embedded preview does the same).
    thumb.apply_orientation(orientation);
    write_thumb_jpeg(&thumb, dest)?;
    Ok((w, h, true))
}

/// The parsed plan for the free-text `q` in a Photos listing, shared by every
/// drive and by the global result ordering.
struct SearchPlan {
    parsed: Option<crate::search_query::ParsedQuery>,
    like_terms: Vec<String>,
    fallback: Option<String>,
    /// The words left for name/content matching (like terms joined, or the
    /// raw fallback query).
    leftover: String,
    /// True when the query contains words that match names or content, so
    /// results are ranked and grouped by why they matched.
    ranked: bool,
    quick: bool,
}

impl SearchPlan {
    fn new(filter: &ListFilter, now: i64) -> Self {
        let raw = filter.q.as_deref().map(str::trim).filter(|q| !q.is_empty());
        let parsed = raw.map(|q| crate::search_query::parse(q, now));
        let parsed_nonempty = parsed.as_ref().is_some_and(|p| !p.is_empty());
        let like_terms = if parsed_nonempty {
            parsed
                .as_ref()
                .map(|p| p.like_terms.clone())
                .unwrap_or_default()
        } else {
            Vec::new()
        };
        let fallback = if parsed_nonempty {
            None
        } else {
            raw.map(str::to_string)
        };
        let leftover = if parsed_nonempty {
            like_terms.join(" ")
        } else {
            fallback.clone().unwrap_or_default()
        };
        let ranked = !like_terms.is_empty() || fallback.is_some();
        Self {
            parsed,
            like_terms,
            fallback,
            leftover,
            ranked,
            quick: filter.quick,
        }
    }
}

/// Whether a free-text Photos query ranks/group results by match reason
/// (it has words left for name/content matching) rather than keeping the
/// usual timeline order (pure date, place, or filter queries).
pub fn query_is_ranked(q: Option<&str>) -> bool {
    let Some(raw) = q.map(str::trim).filter(|q| !q.is_empty()) else {
        return false;
    };
    let parsed = crate::search_query::parse(raw, now_unix());
    parsed.is_empty() || !parsed.like_terms.is_empty()
}

/// Merge timeline across mounted drives. `mounts` is `(drive_id, root)`.
/// Album lookups use the central database; [`list_photos_with_albums`] lets a
/// caller load that context under its own lock and release it before any
/// drive microdb is opened.
pub fn list_photos(
    central: &Connection,
    mounts: &[(String, PathBuf)],
    drive_id: Option<&str>,
    filter: &ListFilter,
    limit: u32,
    offset: u32,
) -> anyhow::Result<PhotosPage> {
    let albums = load_album_query(central, filter)?;
    list_photos_with_albums(mounts, drive_id, filter, limit, offset, &albums)
}

pub fn list_photos_with_albums(
    mounts: &[(String, PathBuf)],
    drive_id: Option<&str>,
    filter: &ListFilter,
    limit: u32,
    offset: u32,
    albums: &AlbumQuery,
) -> anyhow::Result<PhotosPage> {
    let plan = SearchPlan::new(filter, now_unix());
    let mut all = Vec::new();
    let cap = i64::from(offset) + i64::from(limit) + 1;
    for (id, root) in mounts {
        if let Some(want) = drive_id
            && want != id
        {
            continue;
        }
        if let Some(paths) = &albums.album_paths
            && !paths.contains_key(id)
        {
            continue;
        }
        let conn = match open_drive_db(root) {
            Ok(c) => c,
            Err(_) => continue,
        };
        let rows = query_drive_photos(&conn, id, filter, &plan, albums, cap)?;
        all.extend(rows);
    }
    let total = all.len();
    let start = (offset as usize).min(total);
    let end = start.saturating_add(limit as usize).min(total);
    let order = |a: &Photo, b: &Photo| {
        if plan.ranked {
            let ra = a.search_match.as_ref().map_or(u64::MAX, |m| m.rank_key);
            let rb = b.search_match.as_ref().map_or(u64::MAX, |m| m.rank_key);
            ra.cmp(&rb).then_with(|| timeline_order(a, b))
        } else {
            timeline_order(a, b)
        }
    };
    // Partition away the unrequested tail and prefix before sorting the
    // page. rank_key + (taken_at, path, drive_id) uniquely orders it.
    if end < total {
        all.select_nth_unstable_by(end, &order);
        all.truncate(end);
    }
    if start > 0 && start < end {
        all.select_nth_unstable_by(start, &order);
    }
    let mut items = Vec::with_capacity(end - start);
    items.extend(all.into_iter().skip(start));
    items.sort_unstable_by(&order);
    Ok(PhotosPage {
        has_more: end < total,
        next_offset: end as u32,
        items,
    })
}

fn timeline_order(a: &Photo, b: &Photo) -> std::cmp::Ordering {
    b.taken_at
        .cmp(&a.taken_at)
        .then_with(|| a.path.cmp(&b.path))
        .then_with(|| a.drive_id.cmp(&b.drive_id))
}

/// Photos that share the same file name and byte size (likely duplicates).
/// Groups are ordered by item count descending, then name. Cap at `limit` groups.
pub fn list_duplicates(
    mounts: &[(String, PathBuf)],
    limit: u32,
) -> anyhow::Result<Vec<DuplicateGroup>> {
    let mut map: HashMap<(u64, String), Vec<Photo>> = HashMap::new();
    for (drive_id, root) in mounts {
        let conn = match open_drive_db(root) {
            Ok(c) => c,
            Err(_) => continue,
        };
        let mut stmt = conn.prepare(
            "SELECT path, name, size, COALESCE(NULLIF(taken_at, 0), mtime),
                    width, height, kind, lat, lon, place_label, has_thumb,
                    COALESCE(duration_secs, 0),
                    COALESCE(camera_make, ''), COALESCE(camera_model, ''),
                    COALESCE(lens, ''), COALESCE(iso, 0), COALESCE(focal_mm, 0),
                    COALESCE(flash, -1), taken_at = 0
             FROM photos",
        )?;
        let rows = stmt.query_map([], |row| {
            let path: String = row.get(0)?;
            let name: String = row.get(1)?;
            let size: i64 = row.get(2)?;
            let has_thumb: i64 = row.get(10)?;
            let place_label: String = row.get(9)?;
            let thumb = thumb_url_for(drive_id, &path, has_thumb);
            Ok(Photo {
                drive_id: drive_id.clone(),
                path,
                name,
                size: size.max(0) as u64,
                taken_at: row.get(3)?,
                date_estimated: row.get(18)?,
                width: row.get::<_, i64>(4)?.max(0) as u32,
                height: row.get::<_, i64>(5)?.max(0) as u32,
                thumb,
                kind: row.get(6)?,
                lat: row.get(7)?,
                lon: row.get(8)?,
                place_label: if place_label.is_empty() {
                    None
                } else {
                    Some(place_label)
                },
                camera_make: row.get(12)?,
                camera_model: row.get(13)?,
                lens: row.get(14)?,
                iso: row.get::<_, i64>(15)?.max(0) as u32,
                focal_mm: row.get(16)?,
                flash: row.get(17)?,
                duration_secs: row.get::<_, i64>(11)?.max(0) as u32,
                favorited: false,
                search_match: None,
            })
        })?;
        for row in rows.flatten() {
            let key = (row.size, row.name.clone());
            map.entry(key).or_default().push(row);
        }
    }
    let mut groups: Vec<DuplicateGroup> = map
        .into_iter()
        .filter(|(_, items)| items.len() > 1)
        .map(|((size, name), mut items)| {
            items.sort_by(timeline_order);
            DuplicateGroup {
                key: format!("{size}:{name}"),
                size,
                name,
                items,
            }
        })
        .collect();
    groups.sort_by(|a, b| {
        b.items
            .len()
            .cmp(&a.items.len())
            .then_with(|| a.name.cmp(&b.name))
            .then_with(|| a.size.cmp(&b.size))
    });
    let cap = (limit as usize).clamp(1, 200);
    groups.truncate(cap);
    Ok(groups)
}

type AlbumPaths = HashMap<String, HashSet<String>>;

/// Album data needed by a photo listing, loaded from the central database
/// before any drive microdb is opened so the central lock is held only for
/// these queries.
pub struct AlbumQuery {
    album_paths: Option<AlbumPaths>,
    membership: HashMap<String, HashSet<String>>,
    names: HashMap<String, HashMap<String, Vec<String>>>,
}

impl AlbumQuery {
    pub fn empty() -> Self {
        Self {
            album_paths: None,
            membership: HashMap::new(),
            names: HashMap::new(),
        }
    }
}

pub fn load_album_query(central: &Connection, filter: &ListFilter) -> anyhow::Result<AlbumQuery> {
    let album_id = filter
        .album_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let home = filter
        .album_home_drive
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let album_paths = match (album_id, home) {
        (None, None) => None,
        // Incomplete album filter must not fall through to an unfiltered library list.
        (None, Some(_)) | (Some(_), None) => Some(AlbumPaths::new()),
        (Some(album_id), Some(_)) => {
            let mut stmt =
                central.prepare("SELECT drive_id, path FROM album_items WHERE album_id = ?1")?;
            let rows = stmt.query_map(params![album_id], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })?;
            let mut paths = AlbumPaths::new();
            for (drive, path) in rows.flatten() {
                paths.entry(drive).or_default().insert(path);
            }
            Some(paths)
        }
    };
    let membership_filter = filter
        .album_membership
        .as_deref()
        .map(str::trim)
        .map(str::to_ascii_lowercase)
        .filter(|s| s == "none" || s == "any")
        .is_some();
    let mut membership: HashMap<String, HashSet<String>> = HashMap::new();
    if membership_filter {
        let mut stmt = central.prepare("SELECT drive_id, path FROM album_items")?;
        let rows = stmt.query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?;
        for (drive, path) in rows.flatten() {
            membership.entry(drive).or_default().insert(path);
        }
    }
    let mut names: HashMap<String, HashMap<String, Vec<String>>> = HashMap::new();
    let wants_names = filter
        .q
        .as_deref()
        .map(str::trim)
        .filter(|q| !q.is_empty())
        .is_some_and(|q| {
            let parsed = crate::search_query::parse(q, now_unix());
            !parsed.is_empty() && !parsed.like_terms.is_empty()
        });
    if wants_names {
        let mut stmt = central.prepare(
            "SELECT ai.drive_id, ai.path, al.name
             FROM album_items ai JOIN albums al ON al.id = ai.album_id",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
            ))
        })?;
        for (drive, path, name) in rows.flatten() {
            names
                .entry(drive)
                .or_default()
                .entry(path)
                .or_default()
                .push(name);
        }
    }
    Ok(AlbumQuery {
        album_paths,
        membership,
        names,
    })
}

#[allow(clippy::too_many_arguments)]
fn query_drive_photos(
    conn: &Connection,
    drive_id: &str,
    filter: &ListFilter,
    plan: &SearchPlan,
    albums: &AlbumQuery,
    cap: i64,
) -> anyhow::Result<Vec<Photo>> {
    let uid = filter
        .favorites_user
        .as_deref()
        .or(filter.user_id.as_deref())
        .unwrap_or("");
    let mut q_pat = filter
        .q
        .as_ref()
        .map(|q| {
            let scrubbed: String = q.chars().filter(|c| *c != '%' && *c != '_').collect();
            format!("%{scrubbed}%")
        })
        .unwrap_or_default();
    let from = filter.from.unwrap_or(0);
    let to = filter.to.unwrap_or(0);
    let place = filter.place.clone().unwrap_or_default();
    let (bbox_min_lon, bbox_min_lat, bbox_max_lon, bbox_max_lat) = filter
        .place_bbox
        .map(|[min_lon, min_lat, max_lon, max_lat]| (min_lon, min_lat, max_lon, max_lat))
        .unwrap_or((0.0, 0.0, 0.0, 0.0));
    let bbox_active = if filter.place_bbox.is_some() {
        1i64
    } else {
        0i64
    };
    let fav_only = if filter.favorites_user.is_some() {
        1i64
    } else {
        0
    };
    let kind = filter
        .kind
        .as_deref()
        .map(str::trim)
        .filter(|s| *s == "image" || *s == "video")
        .unwrap_or("");
    let camera_make = filter
        .camera_make
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("");
    let camera_model = filter
        .camera_model
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("");
    let lens = filter
        .lens
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("");
    let iso_min = filter.iso_min.map(|v| v as i64).unwrap_or(-1);
    let iso_max = filter.iso_max.map(|v| v as i64).unwrap_or(-1);
    let focal_min = filter.focal_min.unwrap_or(-1.0);
    let focal_max = filter.focal_max.unwrap_or(-1.0);
    let flash = filter.flash.filter(|v| *v == 0 || *v == 1).unwrap_or(-2);
    let orientation = filter
        .orientation
        .as_deref()
        .map(str::trim)
        .map(str::to_ascii_lowercase)
        .filter(|s| s == "landscape" || s == "portrait" || s == "square")
        .unwrap_or_default();
    let has_gps = match filter.has_gps {
        Some(true) => 1i64,
        Some(false) => 0i64,
        None => -1i64,
    };
    let format = filter
        .format
        .as_deref()
        .map(normalize_format_ext)
        .filter(|s| !s.is_empty())
        .unwrap_or_default();
    let hour_from = filter
        .hour_from
        .filter(|h| *h <= 23)
        .map(|h| h as i64)
        .unwrap_or(-1);
    let hour_to = filter
        .hour_to
        .filter(|h| *h <= 23)
        .map(|h| h as i64)
        .unwrap_or(-1);
    let min_megapixels = filter.min_megapixels.unwrap_or(-1.0);
    let min_duration = filter.min_duration.map(|v| v as i64).unwrap_or(-1);
    let max_duration = filter.max_duration.map(|v| v as i64).unwrap_or(-1);
    let undated = match filter.undated {
        Some(true) => 1i64,
        Some(false) => 0i64,
        None => -1i64,
    };
    // Album membership comes from the central album_items table; the set for
    // this drive is loaded once with the rest of the album query context.
    let album_membership = filter
        .album_membership
        .as_deref()
        .map(str::trim)
        .map(str::to_ascii_lowercase)
        .filter(|s| s == "none" || s == "any")
        .unwrap_or_default();
    let membership_paths = albums.membership.get(drive_id);
    let album_paths = albums
        .album_paths
        .as_ref()
        .and_then(|paths| paths.get(drive_id));
    let month_day = filter
        .month_day
        .as_deref()
        .map(str::trim)
        .filter(|s| valid_month_day(s))
        .unwrap_or_default();
    // Tokenize the free-text query into structured predicates (places,
    // dates, kinds, …) plus leftover LIKE terms. When it produced nothing
    // at all, fall back to the historical whole-`q` substring match.
    let parsed_q = plan.parsed.as_ref().filter(|p| !p.is_empty());
    if parsed_q.is_some() {
        q_pat.clear();
    }
    // Photo search and text read from photos widen what the free-text words
    // match: the words left over after dates, places and the like are
    // compared with what each photo shows, word by word and as a phrase.
    // The quick pass skips this entirely; every other filter still applies.
    let content = if !plan.quick && plan.ranked && !plan.leftover.is_empty() {
        crate::files::content::photos::content_matches(conn, drive_id, &plan.leftover)
    } else {
        crate::files::content::photos::PhotoContentMatches::default()
    };
    // Raw fallback queries keep the single `?32` widening list, requiring
    // every query word to match content.
    let widened = if plan.fallback.is_some() {
        serde_json::to_string(&content.all_words).unwrap_or_else(|_| "[]".into())
    } else {
        "[]".to_string()
    };
    // Overall content rank per path drives SQL ordering and LIMIT, so a
    // page boundary never drops a stronger match. Paths are JSON keys.
    let mut combined_rank: BTreeMap<&str, u64> = BTreeMap::new();
    if plan.ranked && !plan.quick {
        let total_words = content.words.len();
        for (path, m) in &content.matched {
            combined_rank.insert(path.as_str(), m.rank_key(total_words));
        }
    }
    let combined_rank_json = serde_json::to_string(&combined_rank).unwrap_or_else(|_| "{}".into());
    // One widening list per leftover LIKE term so each word is satisfied by
    // its own name match or its own content match (still strictly AND'd).
    let mut term_paths: Vec<String> = Vec::with_capacity(plan.like_terms.len());
    for term in &plan.like_terms {
        let key = crate::files::search_rank::normalize(term);
        let paths = content.by_word.get(&key).cloned().unwrap_or_default();
        term_paths.push(serde_json::to_string(&paths).unwrap_or_else(|_| "[]".into()));
    }

    let mut q_person_groups: Vec<String> = Vec::new();
    for person_groups in &filter.q_person_groups {
        for (drive, group) in person_groups {
            if drive == drive_id && !group.is_empty() {
                q_person_groups.push(group.clone());
            }
        }
    }
    q_person_groups.sort_unstable();
    q_person_groups.dedup();
    let mut q_person_binds: Vec<Value> = Vec::new();
    let q_person_match_sql: Option<String> = if q_person_groups.is_empty() {
        None
    } else {
        let mut placeholders = Vec::with_capacity(q_person_groups.len());
        let mut param = 33usize;
        for group_id in &q_person_groups {
            param += 1;
            placeholders.push(format!("?{param}"));
            q_person_binds.push(Value::Text(group_id.clone()));
        }
        Some(format!(
            "EXISTS (SELECT 1 FROM faces pf WHERE pf.path = p.path \
             AND pf.size = p.size AND pf.mtime = p.mtime \
             AND pf.version = {} AND pf.group_id IN ({}))",
            faces::FACE_VERSION,
            placeholders.join(",")
        ))
    };
    let q_person_or = q_person_match_sql
        .as_deref()
        .map(|pm| format!(" OR ({pm})"))
        .unwrap_or_default();
    let q_person_select = q_person_match_sql.as_deref().unwrap_or("0");
    let mut sql = format!(
        "SELECT p.path, p.name, p.size, COALESCE(NULLIF(p.taken_at, 0), p.mtime),
                p.width, p.height, p.kind, p.lat, p.lon, p.place_label, p.has_thumb,
                CASE WHEN f.path IS NOT NULL THEN 1 ELSE 0 END,
                COALESCE(p.duration_secs, 0),
                COALESCE(p.camera_make, ''), COALESCE(p.camera_model, ''),
                COALESCE(p.lens, ''), COALESCE(p.iso, 0), COALESCE(p.focal_mm, 0),
                COALESCE(p.flash, -1), p.taken_at = 0,
                COALESCE(p.place_city, ''), COALESCE(p.place_region, ''),
                COALESCE(p.place_country, ''),
                CASE WHEN {q_person_select} THEN 1 ELSE 0 END
         FROM photos p
         LEFT JOIN favorites f ON f.path = p.path AND f.user_id = ?1
         LEFT JOIN json_each(?33) cm ON cm.key = p.path
         WHERE (?2 = '' OR p.name LIKE ?2 COLLATE NOCASE OR p.path LIKE ?2 COLLATE NOCASE
                OR p.camera_make LIKE ?2 COLLATE NOCASE OR p.camera_model LIKE ?2 COLLATE NOCASE
                OR p.lens LIKE ?2 COLLATE NOCASE
                OR p.path IN (SELECT value FROM json_each(?32)){q_person_or})
           AND (?3 = 0 OR COALESCE(NULLIF(p.taken_at, 0), p.mtime) >= ?3)
           AND (?4 = 0 OR COALESCE(NULLIF(p.taken_at, 0), p.mtime) <= ?4)
           AND (?5 = '' OR (p.lat IS NOT NULL AND p.lon IS NOT NULL
                AND printf('%.1f,%.1f', p.lat, p.lon) = ?5))
           AND (?6 = 0 OR f.path IS NOT NULL)
           AND (?7 = 0 OR (p.lat IS NOT NULL AND p.lon IS NOT NULL
                AND p.lon >= ?8 AND p.lon <= ?9 AND p.lat >= ?10 AND p.lat <= ?11))
           AND (?12 = '' OR p.kind = ?12)
           AND (?13 = '' OR lower(p.camera_make) = lower(?13))
           AND (?14 = '' OR lower(p.camera_model) = lower(?14))
           AND (?15 = '' OR lower(p.lens) = lower(?15))
           AND (?16 < 0 OR (p.iso > 0 AND p.iso >= ?16))
           AND (?17 < 0 OR (p.iso > 0 AND p.iso <= ?17))
           AND (?18 < 0 OR (p.focal_mm > 0 AND p.focal_mm >= ?18))
           AND (?19 < 0 OR (p.focal_mm > 0 AND p.focal_mm <= ?19))
           AND (?20 < 0 OR p.flash = ?20)
           AND (?21 = '' OR (
                (?21 = 'landscape' AND p.width > p.height AND p.width > 0) OR
                (?21 = 'portrait' AND p.height > p.width AND p.height > 0) OR
                (?21 = 'square' AND p.width = p.height AND p.width > 0)
           ))
           AND (?22 < 0 OR (
                (?22 = 1 AND p.lat IS NOT NULL AND p.lon IS NOT NULL) OR
                (?22 = 0 AND (p.lat IS NULL OR p.lon IS NULL))
           ))
           AND (?23 < 0 OR ?24 < 0 OR (
                CASE
                  WHEN ?23 <= ?24 THEN
                    ((COALESCE(NULLIF(p.taken_at, 0), p.mtime) / 3600) % 24) BETWEEN ?23 AND ?24
                  ELSE
                    ((COALESCE(NULLIF(p.taken_at, 0), p.mtime) / 3600) % 24) >= ?23
                    OR ((COALESCE(NULLIF(p.taken_at, 0), p.mtime) / 3600) % 24) <= ?24
                END
           ))
           AND (?25 < 0 OR (p.width > 0 AND p.height > 0
                AND (CAST(p.width AS REAL) * CAST(p.height AS REAL) / 1000000.0) >= ?25))
           AND (?26 < 0 OR p.duration_secs >= ?26)
           AND (?27 < 0 OR p.duration_secs <= ?27)
           AND (?28 < 0 OR (
                (?28 = 1 AND p.taken_at = 0) OR
                (?28 = 0 AND p.taken_at != 0)
           ))
           -- Album membership is filtered in Rust from the central DB.
           AND (?29 = '' OR ?29 = 'any' OR ?29 = 'none')
           AND (?31 = '' OR strftime('%m-%d', COALESCE(NULLIF(p.taken_at, 0), p.mtime), 'unixepoch') = ?31)"
    );
    let mut binds: Vec<Value> = vec![
        uid.to_string().into(),
        q_pat.into(),
        from.into(),
        to.into(),
        place.into(),
        fav_only.into(),
        bbox_active.into(),
        bbox_min_lon.into(),
        bbox_max_lon.into(),
        bbox_min_lat.into(),
        bbox_max_lat.into(),
        kind.to_string().into(),
        camera_make.to_string().into(),
        camera_model.to_string().into(),
        lens.to_string().into(),
        iso_min.into(),
        iso_max.into(),
        focal_min.into(),
        focal_max.into(),
        flash.into(),
        orientation.into(),
        has_gps.into(),
        hour_from.into(),
        hour_to.into(),
        min_megapixels.into(),
        min_duration.into(),
        max_duration.into(),
        undated.into(),
        album_membership.clone().into(),
        // Keep ?30 present for the query's bind numbering even though the
        // drive id is only used by content helpers now.
        drive_id.to_string().into(),
        month_day.to_string().into(),
        widened.into(),
        combined_rank_json.into(),
    ];
    binds.extend(q_person_binds);
    let fallback_name_cond = plan.fallback.as_ref().map(|_| {
        let base = "p.name LIKE ?2 COLLATE NOCASE OR p.path LIKE ?2 COLLATE NOCASE \
         OR p.camera_make LIKE ?2 COLLATE NOCASE OR p.camera_model LIKE ?2 COLLATE NOCASE \
         OR p.lens LIKE ?2 COLLATE NOCASE";
        match q_person_match_sql.as_deref() {
            Some(pm) => format!("({base}) OR ({pm})"),
            None => base.to_string(),
        }
    });
    let album_names: HashMap<String, Vec<String>> =
        albums.names.get(drive_id).cloned().unwrap_or_default();
    let name_cond = if let Some(pq) = parsed_q {
        append_query_clauses(
            &mut sql,
            &mut binds,
            pq,
            &term_paths,
            &album_names,
            q_person_match_sql.as_deref(),
        )
    } else {
        fallback_name_cond
    };
    let mut next_param = binds.len();
    if !filter.person_groups.is_empty() {
        for person_groups in &filter.person_groups {
            let mut groups: Vec<&str> = person_groups
                .iter()
                .filter(|(drive, _)| drive == drive_id)
                .map(|(_, group)| group.as_str())
                .filter(|group| !group.is_empty())
                .collect();
            groups.sort_unstable();
            groups.dedup();
            if groups.is_empty() {
                sql.push_str(" AND 0");
                continue;
            }
            sql.push_str(&format!(
                " AND EXISTS (SELECT 1 FROM faces pf WHERE pf.path = p.path \
                 AND pf.size = p.size AND pf.mtime = p.mtime \
                 AND pf.version = {} AND pf.group_id IN (",
                faces::FACE_VERSION
            ));
            for (i, group_id) in groups.iter().enumerate() {
                if i > 0 {
                    sql.push(',');
                }
                next_param += 1;
                sql.push_str(&format!("?{next_param}"));
                binds.push(Value::Text((*group_id).to_string()));
            }
            sql.push_str("))");
        }
    }
    // Format filter: refine in Rust when a format was requested — the
    // `format` param and `q` format words ("heic", "raw") both apply.
    let mut allowed: HashSet<String> = format
        .split(',')
        .map(normalize_format_ext)
        .filter(|s| !s.is_empty())
        .collect();
    if let Some(pq) = parsed_q {
        allowed.extend(pq.formats.iter().cloned());
    }
    // This drive can contribute at most offset + limit + 1 matching photos
    // to the merged page. With a Rust-side filter, stop after that many
    // survivors instead of materializing every matching database row.
    if plan.ranked {
        let named = name_cond.unwrap_or_else(|| "0".into());
        sql.push_str(&format!(
            " ORDER BY CASE WHEN {named} THEN 0 WHEN cm.key IS NOT NULL THEN 1 ELSE 2 END, \
             CASE WHEN {named} THEN 0 WHEN cm.key IS NOT NULL \
                  THEN CAST(cm.value AS INTEGER) ELSE 0 END, \
             COALESCE(NULLIF(p.taken_at, 0), p.mtime) DESC, p.path"
        ));
    } else {
        sql.push_str(" ORDER BY COALESCE(NULLIF(p.taken_at, 0), p.mtime) DESC, p.path");
    }
    if album_paths.is_none() && album_membership.is_empty() && allowed.is_empty() {
        sql.push_str(" LIMIT ?");
        binds.push(cap.into());
    }
    let mut stmt = conn.prepare_cached(&sql)?;
    let mut rows = stmt.query(params_from_iter(binds))?;
    let mut photos = Vec::new();
    let has_q = filter.q.as_deref().is_some_and(|q| !q.trim().is_empty());
    let person_filter_active = !filter.person_groups.is_empty();
    while let Some(row) = rows.next()? {
        let path = row.get_ref(0)?.as_str()?;
        if album_paths.is_some_and(|paths| !paths.contains(path))
            || (!allowed.is_empty() && !allowed.contains(path_format(path).as_ref()))
        {
            continue;
        }
        if !album_membership.is_empty() {
            let in_album = membership_paths.is_some_and(|paths| paths.contains(path));
            if (album_membership == "any" && !in_album) || (album_membership == "none" && in_album)
            {
                continue;
            }
        }
        let has_thumb: i64 = row.get(10)?;
        let favorited: i64 = row.get(11)?;
        let place_label: String = row.get(9)?;
        let duration_secs: i64 = row.get(12)?;
        let camera_make: String = row.get(13)?;
        let camera_model: String = row.get(14)?;
        let lens: String = row.get(15)?;
        let iso: i64 = row.get(16)?;
        let focal_mm: f64 = row.get(17)?;
        let flash: i64 = row.get(18)?;
        let name: String = row.get(1)?;
        let place_city: String = row.get(20)?;
        let place_region: String = row.get(21)?;
        let place_country: String = row.get(22)?;
        let person_hit: bool = row.get::<_, i64>(23)? != 0;
        let search_match = if !has_q {
            person_filter_active.then_some(PhotoSearchMatch {
                kind: PhotoMatchKind::Filter,
                rank_key: FILTER_RANK_KEY,
                doc: None,
                passage: None,
                snippet_expr: None,
            })
        } else if !plan.ranked {
            if person_hit {
                Some(PhotoSearchMatch {
                    kind: PhotoMatchKind::Person,
                    rank_key: 0,
                    doc: None,
                    passage: None,
                    snippet_expr: None,
                })
            } else {
                Some(PhotoSearchMatch {
                    kind: PhotoMatchKind::Filter,
                    rank_key: FILTER_RANK_KEY,
                    doc: None,
                    passage: None,
                    snippet_expr: None,
                })
            }
        } else if person_hit {
            Some(PhotoSearchMatch {
                kind: PhotoMatchKind::Person,
                rank_key: 0,
                doc: None,
                passage: None,
                snippet_expr: None,
            })
        } else {
            let album_list = album_names.get(path).map(Vec::as_slice).unwrap_or(&[]);
            let name_hit = if !plan.like_terms.is_empty() {
                photo_text_matches(
                    &plan.like_terms,
                    &name,
                    path,
                    &camera_make,
                    &camera_model,
                    &lens,
                    &place_label,
                    &place_city,
                    &place_region,
                    &place_country,
                    album_list,
                )
            } else {
                plan.fallback.as_deref().is_some_and(|raw| {
                    let scrubbed: String = raw.chars().filter(|c| *c != '%' && *c != '_').collect();
                    let needle = scrubbed.to_lowercase();
                    [
                        name.as_str(),
                        path,
                        camera_make.as_str(),
                        camera_model.as_str(),
                        lens.as_str(),
                    ]
                    .iter()
                    .any(|field| field.to_lowercase().contains(&needle))
                })
            };
            if name_hit {
                Some(PhotoSearchMatch {
                    kind: PhotoMatchKind::Name,
                    rank_key: 0,
                    doc: None,
                    passage: None,
                    snippet_expr: None,
                })
            } else if let Some(m) = content.matched.get(path) {
                let kind = match m.kind {
                    crate::files::content::photos::ContentKind::Content => PhotoMatchKind::Content,
                    crate::files::content::photos::ContentKind::Meaning => PhotoMatchKind::Meaning,
                    crate::files::content::photos::ContentKind::Photo => PhotoMatchKind::Photo,
                };
                Some(PhotoSearchMatch {
                    kind,
                    rank_key: m.rank_key(content.words.len()),
                    doc: m.doc,
                    passage: m.passage,
                    snippet_expr: m.expr.clone(),
                })
            } else {
                Some(PhotoSearchMatch {
                    kind: PhotoMatchKind::Filter,
                    rank_key: FILTER_RANK_KEY,
                    doc: None,
                    passage: None,
                    snippet_expr: None,
                })
            }
        };
        photos.push(Photo {
            drive_id: drive_id.to_string(),
            path: path.to_owned(),
            name,
            size: row.get::<_, i64>(2)? as u64,
            taken_at: row.get(3)?,
            date_estimated: row.get(19)?,
            width: row.get::<_, i64>(4)? as u32,
            height: row.get::<_, i64>(5)? as u32,
            thumb: thumb_url_for(drive_id, path, has_thumb),
            kind: row.get(6)?,
            lat: row.get(7)?,
            lon: row.get(8)?,
            place_label: if place_label.is_empty() {
                None
            } else {
                Some(place_label)
            },
            camera_make,
            camera_model,
            lens,
            iso: iso.max(0) as u32,
            focal_mm,
            flash,
            duration_secs: duration_secs.max(0) as u32,
            favorited: favorited != 0,
            search_match,
        });
        if photos.len() as i64 >= cap {
            break;
        }
    }
    Ok(photos)
}

const FILTER_RANK_KEY: u64 = 4_000_000_000_000;

fn photo_text_matches(
    terms: &[String],
    name: &str,
    path: &str,
    camera_make: &str,
    camera_model: &str,
    lens: &str,
    place_label: &str,
    place_city: &str,
    place_region: &str,
    place_country: &str,
    albums: &[String],
) -> bool {
    let fields: Vec<String> = [
        name,
        path,
        camera_make,
        camera_model,
        lens,
        place_label,
        place_city,
        place_region,
        place_country,
    ]
    .iter()
    .map(|s| s.to_lowercase())
    .collect();
    let albums: Vec<String> = albums.iter().map(|a| a.to_lowercase()).collect();
    terms.iter().all(|term| {
        let t = term.to_lowercase();
        fields.iter().any(|f| f.contains(&t)) || albums.iter().any(|a| a.contains(&t))
    })
}

/// Append `q`-parser predicates to the base query. Binds continue after the
/// base statement's `?1..=?33` (`?30` is the drive id, `?31` the month-day
/// filter, `?32` the fallback content list, `?33` the content rank map),
/// including any `person_match_sql` binds already added, and each leftover
/// term gets its own text pattern plus content list. `person_match_sql`
/// widens each leftover term so a photo showing a named person also matches.
/// Returns the SQL condition for "all leftover words matched the photo's
/// own text/metadata" (or a person name match) so ORDER BY can rank name
/// hits above content hits. Values the parser produced as integers are
/// inlined — only user text goes through binds, so there is no injection
/// surface.
fn append_query_clauses(
    sql: &mut String,
    binds: &mut Vec<Value>,
    pq: &crate::search_query::ParsedQuery,
    term_paths: &[String],
    album_names: &HashMap<String, Vec<String>>,
    person_match_sql: Option<&str>,
) -> Option<String> {
    const EFF: &str = "COALESCE(NULLIF(p.taken_at, 0), p.mtime)";
    let like = |s: &str| -> Value {
        let t: String = s.chars().filter(|c| *c != '%' && *c != '_').collect();
        Value::Text(format!("%{t}%"))
    };
    // One shared text-match predicate for LIKE params: file/camera text,
    // every place column, and album names (precomputed from the central DB).
    let text_match = |p: &str, album_ph: &str| -> String {
        format!(
            "p.name LIKE {p} COLLATE NOCASE OR p.path LIKE {p} COLLATE NOCASE \
             OR p.camera_make LIKE {p} COLLATE NOCASE OR p.camera_model LIKE {p} COLLATE NOCASE \
             OR p.lens LIKE {p} COLLATE NOCASE OR p.place_label LIKE {p} COLLATE NOCASE \
             OR p.place_city LIKE {p} COLLATE NOCASE OR p.place_region LIKE {p} COLLATE NOCASE \
             OR p.place_country LIKE {p} COLLATE NOCASE \
             OR p.path IN (SELECT value FROM json_each({album_ph}))"
        )
    };
    let album_paths_matching = |needle: &str| -> Value {
        let t: String = needle
            .chars()
            .filter(|c| *c != '%' && *c != '_')
            .collect::<String>()
            .to_lowercase();
        let mut hits: Vec<String> = album_names
            .iter()
            .filter(|(_, names)| names.iter().any(|n| n.to_lowercase().contains(&t)))
            .map(|(path, _)| path.clone())
            .collect();
        hits.sort();
        Value::Text(serde_json::to_string(&hits).unwrap_or_else(|_| "[]".into()))
    };
    let mut n = binds.len();
    let person_or = person_match_sql
        .map(|pm| format!(" OR ({pm})"))
        .unwrap_or_default();
    let mut name_parts: Vec<String> = Vec::with_capacity(pq.like_terms.len());
    for (i, term) in pq.like_terms.iter().enumerate() {
        n += 1;
        let text_placeholder = format!("?{n}");
        binds.push(like(term));
        n += 1;
        let album_placeholder = format!("?{n}");
        binds.push(album_paths_matching(term));
        let text = text_match(&text_placeholder, &album_placeholder);
        name_parts.push(format!("({text})"));
        n += 1;
        sql.push_str(&format!(
            " AND (({text}) OR p.path IN (SELECT value FROM json_each(?{n})){person_or})"
        ));
        binds.push(Value::Text(
            term_paths
                .get(i)
                .cloned()
                .unwrap_or_else(|| "[]".to_string()),
        ));
    }
    // All place alternatives OR into one group — "paris london" means
    // either city (a photo can't be in both), not both at once. Each
    // resolved phrase still text-matches (a file named "portland-x.jpg"
    // must hit even when the photo is in Texas), plus canonical-name
    // equality on the derived place columns, plus a bbox around each
    // resolved city center for rows whose label differs.
    if !pq.places.is_empty() {
        let mut alts = Vec::new();
        for place in &pq.places {
            n += 1;
            let place_ph = format!("?{n}");
            binds.push(like(&place.raw));
            n += 1;
            let album_ph = format!("?{n}");
            binds.push(album_paths_matching(&place.raw));
            alts.push(text_match(&place_ph, &album_ph));
            for name in &place.names {
                n += 1;
                alts.push(format!(
                    "lower(p.place_city) = ?{n} OR lower(p.place_region) = ?{n} \
                     OR lower(p.place_country) = ?{n} OR lower(p.place_label) = ?{n}"
                ));
                binds.push(Value::Text(name.to_lowercase()));
            }
            for (lat, lon) in &place.centers {
                let dlat = crate::photos::places::CITY_QUERY_RADIUS_KM / 111.0;
                let dlon = dlat / lat.to_radians().cos().abs().max(0.3);
                n += 4;
                alts.push(format!(
                    "(p.lat BETWEEN ?{} AND ?{} AND p.lon BETWEEN ?{} AND ?{})",
                    n - 3,
                    n - 2,
                    n - 1,
                    n
                ));
                binds.extend([
                    Value::Real(lat - dlat),
                    Value::Real(lat + dlat),
                    Value::Real(lon - dlon),
                    Value::Real(lon + dlon),
                ]);
            }
        }
        sql.push_str(&format!(" AND ({})", alts.join(" OR ")));
    }
    if !pq.months.is_empty() {
        let list = pq
            .months
            .iter()
            .map(|m| m.to_string())
            .collect::<Vec<_>>()
            .join(",");
        sql.push_str(&format!(
            " AND CAST(strftime('%m', {EFF}, 'unixepoch') AS INTEGER) IN ({list})"
        ));
    }
    if !pq.years.is_empty() {
        let list = pq
            .years
            .iter()
            .map(|y| y.to_string())
            .collect::<Vec<_>>()
            .join(",");
        sql.push_str(&format!(
            " AND CAST(strftime('%Y', {EFF}, 'unixepoch') AS INTEGER) IN ({list})"
        ));
    }
    if !pq.weekdays.is_empty() {
        let list = pq
            .weekdays
            .iter()
            .map(|d| d.to_string())
            .collect::<Vec<_>>()
            .join(",");
        sql.push_str(&format!(
            " AND CAST(strftime('%w', {EFF}, 'unixepoch') AS INTEGER) IN ({list})"
        ));
    }
    if !pq.day_windows.is_empty() {
        let parts: Vec<String> = pq
            .day_windows
            .iter()
            .map(|w| {
                let mut s = format!(
                    "(CAST(strftime('%m', {EFF}, 'unixepoch') AS INTEGER) = {} \
                     AND CAST(strftime('%d', {EFF}, 'unixepoch') AS INTEGER) \
                     BETWEEN {} AND {})",
                    w.month, w.day_lo, w.day_hi
                );
                if let Some(wd) = w.weekday {
                    s.insert_str(
                        s.len() - 1,
                        &format!(" AND CAST(strftime('%w', {EFF}, 'unixepoch') AS INTEGER) = {wd}"),
                    );
                }
                s
            })
            .collect();
        sql.push_str(&format!(" AND ({})", parts.join(" OR ")));
    }
    if !pq.days.is_empty() {
        let list = pq
            .days
            .iter()
            .map(|d| d.to_string())
            .collect::<Vec<_>>()
            .join(",");
        sql.push_str(&format!(
            " AND CAST(strftime('%d', {EFF}, 'unixepoch') AS INTEGER) IN ({list})"
        ));
    }
    // Month+day ranges ("between sep 19 and oct 3") compare on the 'MM-DD'
    // string — zero-padded, so lexicographic order is calendar order.
    // Ranges wrapping the year boundary split into two arms.
    if !pq.md_ranges.is_empty() {
        let parts: Vec<String> = pq
            .md_ranges
            .iter()
            .map(|&((m1, d1), (m2, d2))| {
                let lo = format!("{m1:02}-{d1:02}");
                let hi = format!("{m2:02}-{d2:02}");
                let md = format!("strftime('%m-%d', {EFF}, 'unixepoch')");
                if lo <= hi {
                    format!("({md} BETWEEN '{lo}' AND '{hi}')")
                } else {
                    format!("({md} >= '{lo}' OR {md} <= '{hi}')")
                }
            })
            .collect();
        sql.push_str(&format!(" AND ({})", parts.join(" OR ")));
    }
    if !pq.any_ranges.is_empty() {
        let mut parts = Vec::with_capacity(pq.any_ranges.len());
        for (lo, hi) in &pq.any_ranges {
            n += 2;
            parts.push(format!("({EFF} >= ?{} AND {EFF} < ?{})", n - 1, n));
            binds.push(Value::Integer(*lo));
            binds.push(Value::Integer(*hi));
        }
        sql.push_str(&format!(" AND ({})", parts.join(" OR ")));
    }
    for (lo, hi) in &pq.ranges {
        n += 2;
        sql.push_str(&format!(" AND ({EFF} >= ?{} AND {EFF} < ?{})", n - 1, n));
        binds.push(Value::Integer(*lo));
        binds.push(Value::Integer(*hi));
    }
    if !pq.hours.is_empty() {
        let parts: Vec<String> = pq
            .hours
            .iter()
            .map(|(lo, hi)| {
                if lo <= hi {
                    format!("(({EFF} / 3600) % 24) BETWEEN {lo} AND {hi}")
                } else {
                    format!("(({EFF} / 3600) % 24) >= {lo} OR (({EFF} / 3600) % 24) <= {hi}")
                }
            })
            .collect();
        sql.push_str(&format!(" AND ({})", parts.join(" OR ")));
    }
    if let Some(kind) = pq.kind {
        n += 1;
        sql.push_str(&format!(" AND p.kind = ?{n}"));
        binds.push(Value::Text(kind.to_string()));
    }
    if let Some(o) = pq.orientation {
        n += 1;
        sql.push_str(&format!(
            " AND ((?{n} = 'landscape' AND p.width > p.height AND p.width > 0) OR \
                  (?{n} = 'portrait' AND p.height > p.width AND p.height > 0) OR \
                  (?{n} = 'square' AND p.width = p.height AND p.width > 0) OR \
                  (?{n} = 'pano' AND p.width >= 2 * p.height AND p.height > 0))"
        ));
        binds.push(Value::Text(o.to_string()));
    }
    if let Some(f) = pq.flash {
        n += 1;
        sql.push_str(&format!(" AND p.flash = ?{n}"));
        binds.push(Value::Integer(f));
    }
    if pq.favorites_only {
        sql.push_str(" AND f.path IS NOT NULL");
    }
    if pq.favorites_none {
        sql.push_str(" AND f.path IS NULL");
    }
    if pq.undated {
        sql.push_str(" AND p.taken_at = 0");
    }
    if pq.no_gps {
        sql.push_str(" AND (p.lat IS NULL OR p.lon IS NULL)");
    }
    if pq.has_gps {
        sql.push_str(" AND p.lat IS NOT NULL AND p.lon IS NOT NULL");
    }
    if name_parts.is_empty() {
        None
    } else {
        let joined = name_parts.join(" AND ");
        Some(match person_match_sql {
            Some(pm) => format!("({joined}) OR ({pm})"),
            None => joined,
        })
    }
}

pub fn list_places(mounts: &[(String, PathBuf)]) -> anyhow::Result<Vec<PlaceCluster>> {
    use std::collections::HashMap;
    let mut map: HashMap<String, PlaceCluster> = HashMap::new();
    for (drive_id, root) in mounts {
        let conn = match open_drive_db(root) {
            Ok(c) => c,
            Err(_) => continue,
        };
        let mut stmt = conn.prepare(
            "SELECT lat, lon, place_label, path, has_thumb FROM photos
             WHERE lat IS NOT NULL AND lon IS NOT NULL",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok((
                row.get::<_, f64>(0)?,
                row.get::<_, f64>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, i64>(4)?,
            ))
        })?;
        for row in rows.flatten() {
            let (lat, lon, label, path, has_thumb) = row;
            let key = format!("{lat:.1},{lon:.1}");
            let entry = map.entry(key.clone()).or_insert_with(|| PlaceCluster {
                key: key.clone(),
                label: if label.is_empty() {
                    "Photos from this place".into()
                } else {
                    label.clone()
                },
                count: 0,
                lat,
                lon,
                cover_thumb: String::new(),
            });
            entry.count += 1;
            if !label.is_empty() && entry.label == "Photos from this place" {
                entry.label = label;
            }
            if entry.cover_thumb.is_empty() {
                entry.cover_thumb = thumb_url_for(drive_id, &path, has_thumb);
            }
        }
    }
    let mut out: Vec<_> = map.into_values().collect();
    out.sort_by_key(|b| std::cmp::Reverse(b.count));
    Ok(out)
}

pub fn list_place_markers(mounts: &[(String, PathBuf)]) -> anyhow::Result<Vec<PlaceMarker>> {
    let mut out = Vec::new();
    for (drive_id, root) in mounts {
        let conn = match open_drive_db(root) {
            Ok(c) => c,
            Err(_) => continue,
        };
        let mut stmt = conn.prepare(
            "SELECT lat, lon, place_label, path, has_thumb FROM photos
             WHERE lat IS NOT NULL AND lon IS NOT NULL
             ORDER BY taken_at DESC, mtime DESC, path",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok((
                row.get::<_, f64>(0)?,
                row.get::<_, f64>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, i64>(4)?,
            ))
        })?;
        for row in rows.flatten() {
            let (lat, lon, label, path, has_thumb) = row;
            let key = place_key(lat, lon);
            out.push(PlaceMarker {
                key: key.clone(),
                id: format!("{drive_id}:{path}"),
                label: if label.is_empty() {
                    "Photos from this place".into()
                } else {
                    label
                },
                lat,
                lon,
                cover_thumb: thumb_url_for(drive_id, &path, has_thumb),
            });
        }
    }
    Ok(out)
}

/// Distinct non-empty camera make/model pairs across mounts, ordered by count desc.
///
/// When `path_grants` is `Some`, only photos under those grant prefixes (per drive)
/// are counted — Members must not learn cameras from folders they cannot open.
/// A drive missing from the map is denied (empty grant), not treated as Admin.
/// `None` means unrestricted (Admin).
pub fn list_cameras(
    mounts: &[(String, PathBuf)],
    path_grants: Option<&std::collections::HashMap<String, Vec<String>>>,
    visible: &dyn Fn(&str, &str) -> bool,
) -> anyhow::Result<Vec<CameraCount>> {
    use std::collections::HashMap;
    let mut map: HashMap<(String, String), u64> = HashMap::new();
    for (drive_id, root) in mounts {
        let conn = match open_drive_db(root) {
            Ok(c) => c,
            Err(_) => continue,
        };
        let mut stmt = conn.prepare(
            "SELECT COALESCE(camera_make, ''), COALESCE(camera_model, ''), path
             FROM photos
             WHERE COALESCE(camera_make, '') != '' OR COALESCE(camera_model, '') != ''",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
            ))
        })?;
        for row in rows.flatten() {
            let (make, model, path) = row;
            if !path_allowed_by_grants(path_grants, visible, drive_id, &path) {
                continue;
            }
            *map.entry((make, model)).or_insert(0) += 1;
        }
    }
    let mut out: Vec<CameraCount> = map
        .into_iter()
        .map(|((make, model), count)| CameraCount { make, model, count })
        .collect();
    out.sort_by(|a, b| {
        b.count
            .cmp(&a.count)
            .then_with(|| a.make.cmp(&b.make))
            .then_with(|| a.model.cmp(&b.model))
    });
    Ok(out)
}

/// `path_grants = None` -> Admin (allow all).
/// `path_grants = Some(map)` -> Member: only paths under that drive's prefixes;
/// a missing drive key denies every path on that drive (never “allow all”).
fn path_allowed_by_grants(
    path_grants: Option<&std::collections::HashMap<String, Vec<String>>>,
    visible: &dyn Fn(&str, &str) -> bool,
    drive_id: &str,
    path: &str,
) -> bool {
    visible(drive_id, path)
        && match path_grants {
            None => true,
            Some(grants) => match grants.get(drive_id) {
                None => false,
                Some(prefs) => prefs.iter().any(|p| crate::access::path_contains(p, path)),
            },
        }
}

/// Aggregate filter facet values (cameras, lenses, formats, ISO/focal ranges).
///
/// See [`list_cameras`] for `path_grants` semantics.
pub fn list_filter_facets(
    mounts: &[(String, PathBuf)],
    path_grants: Option<&std::collections::HashMap<String, Vec<String>>>,
    visible: &dyn Fn(&str, &str) -> bool,
) -> anyhow::Result<FilterFacets> {
    use std::collections::HashMap;
    let cameras = list_cameras(mounts, path_grants, visible)?;
    let mut lenses: HashMap<String, u64> = HashMap::new();
    let mut formats: HashMap<String, u64> = HashMap::new();
    let mut iso_min: Option<u32> = None;
    let mut iso_max: Option<u32> = None;
    let mut focal_min: Option<f64> = None;
    let mut focal_max: Option<f64> = None;

    for (drive_id, root) in mounts {
        let conn = match open_drive_db(root) {
            Ok(c) => c,
            Err(_) => continue,
        };
        {
            let mut stmt = conn.prepare(
                "SELECT COALESCE(lens, ''), path FROM photos
                 WHERE COALESCE(lens, '') != ''",
            )?;
            let rows = stmt.query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })?;
            for row in rows.flatten() {
                let (lens, path) = row;
                if !path_allowed_by_grants(path_grants, visible, drive_id, &path) {
                    continue;
                }
                *lenses.entry(lens).or_insert(0) += 1;
            }
        }
        {
            let mut stmt = conn.prepare("SELECT path FROM photos")?;
            let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
            for path in rows.flatten() {
                if !path_allowed_by_grants(path_grants, visible, drive_id, &path) {
                    continue;
                }
                let ext = path_format(&path).into_owned();
                if ext.is_empty() {
                    continue;
                }
                *formats.entry(ext).or_insert(0) += 1;
            }
        }
        {
            let mut stmt = conn.prepare("SELECT iso, path FROM photos WHERE iso > 0")?;
            let rows = stmt.query_map([], |row| {
                Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?))
            })?;
            for row in rows.flatten() {
                let (iso, path) = row;
                if !path_allowed_by_grants(path_grants, visible, drive_id, &path) {
                    continue;
                }
                let iso = iso.max(0) as u32;
                iso_min = Some(iso_min.map_or(iso, |v| v.min(iso)));
                iso_max = Some(iso_max.map_or(iso, |v| v.max(iso)));
            }
        }
        {
            let mut stmt = conn.prepare("SELECT focal_mm, path FROM photos WHERE focal_mm > 0")?;
            let rows = stmt.query_map([], |row| {
                Ok((row.get::<_, f64>(0)?, row.get::<_, String>(1)?))
            })?;
            for row in rows.flatten() {
                let (focal, path) = row;
                if !path_allowed_by_grants(path_grants, visible, drive_id, &path) {
                    continue;
                }
                focal_min = Some(focal_min.map_or(focal, |v| v.min(focal)));
                focal_max = Some(focal_max.map_or(focal, |v| v.max(focal)));
            }
        }
    }

    let mut lenses: Vec<LensCount> = lenses
        .into_iter()
        .map(|(lens, count)| LensCount { lens, count })
        .collect();
    lenses.sort_by(|a, b| b.count.cmp(&a.count).then_with(|| a.lens.cmp(&b.lens)));

    let mut formats: Vec<FormatCount> = formats
        .into_iter()
        .map(|(ext, count)| FormatCount { ext, count })
        .collect();
    formats.sort_by(|a, b| b.count.cmp(&a.count).then_with(|| a.ext.cmp(&b.ext)));

    let iso_range = match (iso_min, iso_max) {
        (Some(min), Some(max)) => Some(NumRange {
            min: min as f64,
            max: max as f64,
        }),
        _ => None,
    };
    let focal_range = match (focal_min, focal_max) {
        (Some(min), Some(max)) => Some(NumRange { min, max }),
        _ => None,
    };

    Ok(FilterFacets {
        cameras,
        lenses,
        formats,
        iso_range,
        focal_range,
    })
}

pub fn place_key(lat: f64, lon: f64) -> String {
    format!("{lat:.1},{lon:.1}")
}

/// Coarse offline place label: nearest gazetteer city (~150 km), else its
/// region or country, else raw coordinates.
pub fn place_label_for(lat: f64, lon: f64) -> String {
    crate::photos::places::label_for(lat, lon)
}

// --- Favorites / albums (on-drive library) ---

pub fn set_favorite(root: &Path, user_id: &str, path: &str, on: bool) -> anyhow::Result<()> {
    let conn = open_drive_db(root)?;
    if on {
        let now = now_unix();
        conn.execute(
            "INSERT INTO favorites (user_id, path, created_at) VALUES (?1, ?2, ?3)
             ON CONFLICT(user_id, path) DO NOTHING",
            params![user_id, path, now],
        )?;
    } else {
        conn.execute(
            "DELETE FROM favorites WHERE user_id = ?1 AND path = ?2",
            params![user_id, path],
        )?;
    }
    Ok(())
}

#[derive(Debug, Clone, Serialize)]
pub struct Album {
    pub id: String,
    pub home_drive_id: String,
    pub owner_user_id: String,
    pub name: String,
    pub created_at: i64,
    pub cover_path: String,
    pub cover_drive_id: String,
    pub cover_thumb: String,
    /// Folder (relative to the home drive) where guest/contributor uploads land.
    pub contrib_path: String,
    pub item_count: u64,
}

/// What a non-manager sees of an album: everything the UI needs to render
/// and address it, without the on-disk layout (`contrib_path`,
/// `cover_path`/`cover_drive_id`) or the owner's user id. `cover_thumb`
/// stays — it is a display URL, and album viewers can already reach every
/// item's thumbnail through album membership.
#[derive(Debug, Clone, Serialize)]
pub struct AlbumPublic {
    pub id: String,
    pub home_drive_id: String,
    pub name: String,
    pub created_at: i64,
    pub cover_thumb: String,
    pub item_count: u64,
}

impl Album {
    /// Strip the internal fields for viewers who do not manage the album.
    /// `cover_thumb` becomes an album-scoped URL instead of the item's
    /// `?drive_id=&path=` thumb URL — album viewers get the same image
    /// without learning where the cover file lives on the drive.
    pub fn public_view(&self) -> AlbumPublic {
        AlbumPublic {
            id: self.id.clone(),
            home_drive_id: self.home_drive_id.clone(),
            name: self.name.clone(),
            created_at: self.created_at,
            cover_thumb: if self.cover_thumb.is_empty() {
                String::new()
            } else {
                format!(
                    "/api/v1/photos/albums/{}/{}/cover",
                    self.home_drive_id, self.id
                )
            },
            item_count: self.item_count,
        }
    }
}

fn album_cover_thumb(home_drive_id: &str, cover_drive_id: &str, cover_path: &str) -> String {
    if cover_path.is_empty() {
        return String::new();
    }
    let drive = if cover_drive_id.is_empty() {
        home_drive_id
    } else {
        cover_drive_id
    };
    thumb_url(drive, cover_path)
}

/// List albums from the central database. `member_ids` maps each home drive id
/// to the album ids the user is an access-member of (universal access model);
/// an admin (`include_all`) sees every album regardless.
pub fn list_albums(
    conn: &Connection,
    user_id: &str,
    member_ids: &std::collections::HashMap<String, std::collections::HashSet<String>>,
    include_all: bool,
) -> anyhow::Result<Vec<Album>> {
    let mut stmt = conn.prepare(
        "SELECT a.id, a.home_drive_id, a.owner_user_id, a.name, a.created_at,
                a.cover_path, a.cover_drive_id, a.contrib_path,
                (SELECT COUNT(*) FROM album_items i WHERE i.album_id = a.id)
         FROM albums a
         ORDER BY a.created_at DESC",
    )?;
    let rows = stmt.query_map([], |row: &rusqlite::Row<'_>| {
        let home_drive_id: String = row.get(1)?;
        let cover_path: String = row.get(5)?;
        let cover_drive_id: String = row.get(6)?;
        Ok(Album {
            id: row.get(0)?,
            cover_thumb: album_cover_thumb(&home_drive_id, &cover_drive_id, &cover_path),
            home_drive_id,
            owner_user_id: row.get(2)?,
            name: row.get(3)?,
            created_at: row.get(4)?,
            cover_path,
            cover_drive_id,
            contrib_path: row.get(7)?,
            item_count: row.get::<_, i64>(8)? as u64,
        })
    })?;
    let mut out = Vec::new();
    for row in rows {
        let album = row?;
        let member = member_ids
            .get(&album.home_drive_id)
            .is_some_and(|ids| ids.contains(&album.id));
        if !include_all && album.owner_user_id != user_id && !member {
            continue;
        }
        out.push(album);
    }
    out.sort_by_key(|b| std::cmp::Reverse(b.created_at));
    Ok(out)
}

pub fn create_album(
    conn: &Connection,
    home_drive_id: &str,
    owner_user_id: &str,
    name: &str,
) -> anyhow::Result<Album> {
    let id = uuid_v4();
    let now = now_unix();
    conn.execute(
        "INSERT INTO albums
         (id, home_drive_id, owner_user_id, name, created_at, contrib_path, cover_drive_id)
         VALUES (?1, ?2, ?3, ?4, ?5, '', '')",
        params![id, home_drive_id, owner_user_id, name, now],
    )?;
    Ok(Album {
        id,
        home_drive_id: home_drive_id.to_string(),
        owner_user_id: owner_user_id.to_string(),
        name: name.to_string(),
        created_at: now,
        cover_path: String::new(),
        cover_drive_id: String::new(),
        cover_thumb: String::new(),
        contrib_path: String::new(),
        item_count: 0,
    })
}

/// Allocate and create a user-accessible upload folder for a shared album.
///
/// Ensures we never write into an existing user folder that wasn't created for
/// this album. Tries:
///   1. "Shared Photos/{Album Name}"
///   2. "Shared Photos/{Album Name} (2)" .. "(50)"
///   3. "Shared Photos/{Album Name} - {uuid}" (loop until free)
///
/// Persists the selected path in SQLite (`albums.contrib_path` in luna.db) and
/// creates the directory on disk.
pub fn allocate_contrib_dir(
    root: &Path,
    conn: &Connection,
    album_id: &str,
    album_name: &str,
) -> anyhow::Result<String> {
    // If already allocated for this album, verify it exists and return it.
    let existing: Option<String> = conn
        .query_row(
            "SELECT contrib_path FROM albums WHERE id = ?1",
            params![album_id],
            |row| row.get(0),
        )
        .optional()?;
    if let Some(path) = existing
        && !path.trim().is_empty()
    {
        // The stored folder must be real directories all the way down — a
        // symlink swapped in afterwards must never steer contributor uploads
        // into a different folder on (or off) the drive.
        match luna_core::path::resolve_child_nofollow(root, &path) {
            Ok(target) if target.is_dir() => return Ok(path),
            Ok(_) => anyhow::bail!("the album's upload folder is blocked by a file"),
            Err(luna_core::path::PathError::NotFound(_)) => {
                create_dir_all_locked(root, &path)?;
            }
            Err(e) => return Err(e.into()),
        }
        return Ok(path);
    }

    // Clean and sanitize the album name for the filesystem.
    let sanitized: String = album_name
        .chars()
        .map(|c| {
            if c.is_control() || matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|') {
                ' '
            } else {
                c
            }
        })
        .collect();
    let sanitized: String = sanitized.split_whitespace().collect::<Vec<_>>().join(" ");
    let base_name = if sanitized.is_empty() {
        "Album".to_string()
    } else {
        sanitized.chars().take(60).collect()
    };

    let check_collision = |cand: &str| -> anyhow::Result<bool> {
        let p = root.join(cand);
        // `symlink_metadata` so a dangling symlink also counts as taken —
        // Luna must not write through a planted link.
        if std::fs::symlink_metadata(&p).is_ok() {
            return Ok(true);
        }
        let count: i64 = conn.query_row(
            "SELECT COUNT(*) FROM albums WHERE contrib_path = ?1 AND id != ?2",
            params![cand, album_id],
            |row| row.get(0),
        )?;
        Ok(count > 0)
    };

    let base_cand = format!("{USER_SHARED_ALBUMS_DIR}/{base_name}");
    let mut chosen = None;

    if !check_collision(&base_cand)? {
        chosen = Some(base_cand);
    } else {
        for i in 2..=50 {
            let cand = format!("{USER_SHARED_ALBUMS_DIR}/{base_name} ({i})");
            if !check_collision(&cand)? {
                chosen = Some(cand);
                break;
            }
        }
    }

    let chosen_path = match chosen {
        Some(c) => c,
        None => loop {
            let short_id = &uuid_v4().replace('-', "")[..8];
            let cand = format!("{USER_SHARED_ALBUMS_DIR}/{base_name} - {short_id}");
            if !check_collision(&cand)? {
                break cand;
            }
        },
    };

    create_dir_all_locked(root, &chosen_path)?;
    conn.execute(
        "UPDATE albums SET contrib_path = ?1 WHERE id = ?2",
        params![chosen_path, album_id],
    )?;

    Ok(chosen_path)
}

/// Create `rel` (and every missing parent) under `root` without following
/// any symlink component. Mirrors `files::dest_dir_create`'s per-prefix
/// walk: each existing component must be a real directory, each new one is
/// re-verified right after creation, and the finished path is canonicalized
/// once more before callers write into it — a symlink planted between steps
/// can never steer creation outside the drive root.
fn create_dir_all_locked(root: &Path, rel: &str) -> anyhow::Result<PathBuf> {
    let mut prefix = String::new();
    for part in rel.split('/').filter(|s| !s.is_empty()) {
        if !prefix.is_empty() {
            prefix.push('/');
        }
        prefix.push_str(part);
        let p = luna_core::path::resolve_for_create_nofollow(root, &prefix)?;
        match std::fs::symlink_metadata(&p) {
            Ok(m) if m.is_dir() && !m.file_type().is_symlink() => {}
            Ok(_) => {
                anyhow::bail!("a file is in the way of the album's upload folder");
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                match std::fs::create_dir(&p) {
                    Ok(()) => {}
                    // A concurrent create won the race — fine, as long as
                    // what exists now is a real directory.
                    Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
                    Err(e) => return Err(e.into()),
                }
                match std::fs::symlink_metadata(&p) {
                    Ok(m) if m.is_dir() && !m.file_type().is_symlink() => {}
                    _ => {
                        anyhow::bail!("a file is in the way of the album's upload folder");
                    }
                }
            }
            Err(e) => return Err(e.into()),
        }
    }
    Ok(luna_core::path::resolve_child(root, rel)?)
}

pub fn get_album(
    conn: &Connection,
    home_drive_id: &str,
    album_id: &str,
) -> anyhow::Result<Option<Album>> {
    conn.query_row(
        "SELECT id, owner_user_id, name, created_at, cover_path, cover_drive_id,
                contrib_path,
                (SELECT COUNT(*) FROM album_items i WHERE i.album_id = albums.id)
         FROM albums WHERE id = ?1 AND home_drive_id = ?2",
        params![album_id, home_drive_id],
        |row| {
            let cover_path: String = row.get(4)?;
            let cover_drive_id: String = row.get(5)?;
            Ok(Album {
                id: row.get(0)?,
                home_drive_id: home_drive_id.to_string(),
                owner_user_id: row.get(1)?,
                name: row.get(2)?,
                created_at: row.get(3)?,
                cover_thumb: album_cover_thumb(home_drive_id, &cover_drive_id, &cover_path),
                cover_path,
                cover_drive_id,
                contrib_path: row.get(6)?,
                item_count: row.get::<_, i64>(7)? as u64,
            })
        },
    )
    .optional()
    .map_err(Into::into)
}

/// Remove every access row (members + links) that points at this album.
/// Called when the album is deleted so the universal model stays clean.
pub fn delete_access_for_album(
    central: &rusqlite::Connection,
    home_drive_id: &str,
    album_id: &str,
) -> anyhow::Result<()> {
    central.execute(
        "DELETE FROM access_members WHERE subject_kind = 'album' AND drive_id = ?1 AND album_id = ?2",
        params![home_drive_id, album_id],
    )?;
    central.execute(
        "DELETE FROM access_links WHERE subject_kind = 'album' AND drive_id = ?1 AND album_id = ?2",
        params![home_drive_id, album_id],
    )?;
    Ok(())
}

pub fn update_album(
    conn: &Connection,
    album_id: &str,
    name: Option<&str>,
    cover: Option<(String, String)>,
) -> anyhow::Result<()> {
    if let Some(name) = name {
        conn.execute(
            "UPDATE albums SET name = ?1 WHERE id = ?2",
            params![name, album_id],
        )?;
    }
    if let Some((drive_id, path)) = cover {
        conn.execute(
            "UPDATE albums SET cover_path = ?1, cover_drive_id = ?2 WHERE id = ?3",
            params![path, drive_id, album_id],
        )?;
    }
    Ok(())
}

pub fn delete_album(conn: &Connection, album_id: &str) -> anyhow::Result<()> {
    let tx = conn.unchecked_transaction()?;
    tx.execute(
        "DELETE FROM album_items WHERE album_id = ?1",
        params![album_id],
    )?;
    tx.execute("DELETE FROM albums WHERE id = ?1", params![album_id])?;
    tx.commit()?;
    Ok(())
}

pub fn add_album_items(
    conn: &Connection,
    album_id: &str,
    items: &[(String, String)],
) -> anyhow::Result<()> {
    let now = now_unix();
    let tx = conn.unchecked_transaction()?;
    for (drive_id, path) in items {
        tx.execute(
            "INSERT INTO album_items (album_id, drive_id, path, added_at)
             VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT DO NOTHING",
            params![album_id, drive_id, path, now],
        )?;
    }
    // Set cover if empty.
    let cover: String = tx
        .query_row(
            "SELECT cover_path FROM albums WHERE id = ?1",
            params![album_id],
            |row| row.get(0),
        )
        .unwrap_or_default();
    if cover.is_empty()
        && let Some((drive_id, path)) = items.first()
    {
        tx.execute(
            "UPDATE albums SET cover_path = ?1, cover_drive_id = ?2 WHERE id = ?3",
            params![path, drive_id, album_id],
        )?;
    }
    tx.commit()?;
    Ok(())
}

pub fn remove_album_item(
    conn: &Connection,
    album_id: &str,
    drive_id: &str,
    path: &str,
) -> anyhow::Result<()> {
    let (cover_path, cover_drive_id): (String, String) = conn
        .query_row(
            "SELECT cover_path, cover_drive_id FROM albums WHERE id = ?1",
            params![album_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap_or_default();
    conn.execute(
        "DELETE FROM album_items WHERE album_id = ?1 AND drive_id = ?2 AND path = ?3",
        params![album_id, drive_id, path],
    )?;
    let was_cover = cover_path == path && (cover_drive_id.is_empty() || cover_drive_id == drive_id);
    if was_cover {
        let next: Option<(String, String)> = conn
            .query_row(
                "SELECT drive_id, path FROM album_items
                 WHERE album_id = ?1
                 ORDER BY added_at ASC, path ASC
                 LIMIT 1",
                params![album_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?;
        match next {
            Some((next_drive, next_path)) => {
                conn.execute(
                    "UPDATE albums SET cover_path = ?1, cover_drive_id = ?2 WHERE id = ?3",
                    params![next_path, next_drive, album_id],
                )?;
            }
            None => {
                conn.execute(
                    "UPDATE albums SET cover_path = '', cover_drive_id = '' WHERE id = ?1",
                    params![album_id],
                )?;
            }
        }
    }
    Ok(())
}

/// Delete album_items that reference `path` on `drive_id` in the central
/// database, refreshing any album covers that pointed at it.
pub fn remove_album_items_for_path(
    conn: &Connection,
    drive_id: &str,
    path: &str,
) -> anyhow::Result<()> {
    let albums: Vec<String> = {
        let mut stmt = conn.prepare(
            "SELECT id FROM albums
             WHERE cover_path = ?1 AND (cover_drive_id = ?2 OR cover_drive_id = '')",
        )?;
        let rows = stmt.query_map(params![path, drive_id], |row| row.get(0))?;
        rows.filter_map(|r| r.ok()).collect()
    };
    conn.execute(
        "DELETE FROM album_items WHERE drive_id = ?1 AND path = ?2",
        params![drive_id, path],
    )?;
    for album_id in albums {
        let next: Option<(String, String)> = conn
            .query_row(
                "SELECT drive_id, path FROM album_items
                 WHERE album_id = ?1
                 ORDER BY added_at ASC, path ASC
                 LIMIT 1",
                params![album_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?;
        match next {
            Some((next_drive, next_path)) => {
                conn.execute(
                    "UPDATE albums SET cover_path = ?1, cover_drive_id = ?2 WHERE id = ?3",
                    params![next_path, next_drive, album_id],
                )?;
            }
            None => {
                conn.execute(
                    "UPDATE albums SET cover_path = '', cover_drive_id = '' WHERE id = ?1",
                    params![album_id],
                )?;
            }
        }
    }
    Ok(())
}

/// Retarget album items after a same-drive rename or move in the central DB.
pub fn rename_album_items_for_path(
    conn: &Connection,
    drive_id: &str,
    from: &str,
    to: &str,
) -> anyhow::Result<()> {
    conn.execute(
        "UPDATE album_items SET path = ?1 WHERE drive_id = ?2 AND path = ?3",
        params![to, drive_id, from],
    )?;
    Ok(())
}

/// List `(drive_id, path)` rows for an album in the central database.
pub fn list_album_item_refs(
    conn: &Connection,
    album_id: &str,
) -> anyhow::Result<Vec<(String, String)>> {
    let mut stmt = conn.prepare(
        "SELECT drive_id, path FROM album_items WHERE album_id = ?1 ORDER BY added_at ASC, path ASC",
    )?;
    let rows = stmt.query_map(params![album_id], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
    })?;
    Ok(rows.filter_map(|r| r.ok()).collect())
}

/// True when no browser we target can show the original (HEIC, TIFF, camera
/// RAW), so the viewer gets a JPEG made on the server instead.
pub fn needs_browser_preview(path: &Path) -> bool {
    formats::for_path(path).is_some_and(|f| !f.browser_native)
}

/// Minimum JPEG thumb size (bytes) we treat as a usable browser preview.
const PREVIEW_THUMB_MIN_BYTES: u64 = 2048;

/// Ensure a browser-safe JPEG exists for a HEIC original (reuse thumb when large enough).
pub fn ensure_browser_preview_jpeg(src: &Path, thumb_dest: &Path) -> anyhow::Result<PathBuf> {
    if thumb_dest.exists()
        && let Ok(meta) = std::fs::metadata(thumb_dest)
        && meta.len() >= PREVIEW_THUMB_MIN_BYTES
    {
        return Ok(thumb_dest.to_path_buf());
    }
    ensure_thumb(src, thumb_dest, "image")?;
    if thumb_dest.exists() {
        return Ok(thumb_dest.to_path_buf());
    }
    anyhow::bail!("could not build a preview")
}

/// Write a zip of absolute files. `entries` is `(archive_path, absolute_file)`.
/// Caps at `max_files` (returns Err on overflow). Files living inside Luna's
/// own namespace (thumbs, trash, the microdb) are never
/// packed, and duplicate archive names are made unique with ` (n)` suffixes.
pub fn write_items_zip(
    entries: &[(String, PathBuf)],
    writer: impl std::io::Write + std::io::Seek,
    max_files: usize,
) -> anyhow::Result<usize> {
    use std::io::{Read, Write};
    use zip::write::SimpleFileOptions;
    use zip::{CompressionMethod, ZipWriter};

    if entries.len() > max_files {
        anyhow::bail!("too many files for zip (max {max_files})");
    }
    let mut zip = ZipWriter::new(writer);
    let options = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
    let mut file_count = 0usize;
    let mut buf = vec![0u8; 64 * 1024];
    let mut used_names: HashSet<String> = HashSet::new();
    for (archive_name, abs) in entries {
        let meta = std::fs::symlink_metadata(abs)?;
        if meta.file_type().is_symlink() || !meta.is_file() {
            continue;
        }
        // Entry paths arrive canonicalized — a `.luna-*` segment means a
        // symlinked item or contrib row resolved onto Luna bookkeeping
        // (thumbs, trash, the drive's microdb). Never ship those.
        if crate::files::is_internal_abs(&abs.to_string_lossy()) {
            continue;
        }
        let name = unique_zip_name(&mut used_names, archive_name);
        zip.start_file(&name, options)?;
        let mut input = open_verified_abs(abs)?;
        loop {
            let n = input.read(&mut buf)?;
            if n == 0 {
                break;
            }
            zip.write_all(&buf[..n])?;
        }
        file_count += 1;
    }
    zip.finish()?;
    Ok(file_count)
}

/// `archive_name` or `archive_name (n)` — never two identical entry names in
/// one zip (basenames collide when items come from different folders).
fn unique_zip_name(used: &mut HashSet<String>, archive_name: &str) -> String {
    if used.insert(archive_name.to_string()) {
        return archive_name.to_string();
    }
    let (stem, ext) = match archive_name.rsplit_once('.') {
        Some((s, e)) if !s.is_empty() => (s.to_string(), format!(".{e}")),
        _ => (archive_name.to_string(), String::new()),
    };
    for n in 2.. {
        let cand = format!("{stem} ({n}){ext}");
        if used.insert(cand.clone()) {
            return cand;
        }
    }
    unreachable!()
}

/// Open `abs` for reading, refusing a last-minute symlink swap and proving
/// via `/proc/self/fd` that the descriptor really is the canonical path the
/// caller resolved (check-then-open TOCTOU guard).
fn open_verified_abs(abs: &Path) -> std::io::Result<std::fs::File> {
    let mut opts = std::fs::OpenOptions::new();
    opts.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.custom_flags(libc::O_NOFOLLOW);
    }
    let file = opts.open(abs)?;
    #[cfg(target_os = "linux")]
    {
        use std::os::unix::io::AsRawFd;
        let canonical = abs.canonicalize()?;
        let link = std::fs::read_link(format!("/proc/self/fd/{}", file.as_raw_fd()))?;
        if link != canonical {
            return Err(std::io::Error::new(
                std::io::ErrorKind::PermissionDenied,
                "path changed between check and open",
            ));
        }
    }
    Ok(file)
}

fn now_unix() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

fn uuid_v4() -> String {
    uuid::Uuid::new_v4().to_string()
}

#[cfg(test)]
mod tests;

pub mod exif;
pub mod faces;
pub mod formats;
pub mod heif;
pub mod photos_indexer;
pub mod places;
mod preview;
pub mod raw;
pub mod video;
