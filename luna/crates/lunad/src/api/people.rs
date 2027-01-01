//! People in photos HTTP API: listing, naming, merging, splitting, hiding,
//! per-photo faces, suggestions and Admin settings.
//!
//! Names and group links live in `luna.db`; faces, boxes and embeddings stay
//! in each drive's microdb. Every count, cover and label is computed only from
//! photos the caller can view.

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;

use axum::extract::{Extension, Path as AxumPath, Query, State};
use axum::http::StatusCode;
use axum::routing::{get, post, put};
use axum::{Json, Router};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::AppState;
use crate::access::CAP_EDIT;
use crate::api::photos::{accessible_mounts, all_mounted, can_view_photos_path};
use crate::api::response::json_error;
use crate::auth::CurrentUser;
use crate::photos::faces::{self, FACE_VERSION, FaceRef, PersonLink};
use crate::photos::{self, faces::GroupRow};

type ApiError = (StatusCode, Json<Value>);

fn busy() -> ApiError {
    json_error(
        StatusCode::INTERNAL_SERVER_ERROR,
        "Luna's index is busy. Try again.",
    )
}

fn internal(message: &str) -> ApiError {
    json_error(StatusCode::INTERNAL_SERVER_ERROR, message)
}

fn bad_request(message: &str) -> ApiError {
    json_error(StatusCode::BAD_REQUEST, message)
}

fn forbidden(message: &str) -> ApiError {
    json_error(StatusCode::FORBIDDEN, message)
}

fn not_found(message: &str) -> ApiError {
    json_error(StatusCode::NOT_FOUND, message)
}

fn is_admin(user: &CurrentUser) -> bool {
    user.role == "admin"
}

fn query_flag(value: Option<&str>) -> bool {
    matches!(value.map(str::trim), Some("1" | "true" | "TRUE" | "True"))
}

fn house_error() -> ApiError {
    internal("Luna couldn't load people. Try again.")
}

fn save_error(message: &str) -> ApiError {
    internal(message)
}

// --- Opaque tokens ---------------------------------------------------------

/// Opaque face id: domain-separated hash of the drive, path and face uid.
/// Raw paths never leave the server inside a face id or cover URL.
pub(crate) fn face_token(drive_id: &str, path: &str, face_uid: &str) -> String {
    let mut hash = blake3::Hasher::new();
    hash.update(b"luna-face-v1\0");
    hash.update(drive_id.as_bytes());
    hash.update(b"\0");
    hash.update(path.as_bytes());
    hash.update(b"\0");
    hash.update(face_uid.as_bytes());
    hash.finalize().to_hex().to_string()
}

fn normalize_face_hash(raw: &str) -> Option<String> {
    let raw = raw.trim();
    let hash = raw.strip_prefix("f:").unwrap_or(raw).trim();
    (!hash.is_empty()).then(|| hash.to_string())
}

#[derive(Debug, Clone)]
enum Token {
    Person(String),
    Group { drive_id: String, group_id: String },
    Face(String),
}

fn parse_token(raw: &str) -> Option<Token> {
    let raw = raw.trim();
    if let Some(id) = raw.strip_prefix("p:") {
        let id = id.trim();
        (!id.is_empty()).then(|| Token::Person(id.to_string()))
    } else if let Some(rest) = raw.strip_prefix("g:") {
        let (drive_id, group_id) = rest.trim().split_once(':')?;
        if drive_id.is_empty() || group_id.is_empty() {
            None
        } else {
            Some(Token::Group {
                drive_id: drive_id.to_string(),
                group_id: group_id.to_string(),
            })
        }
    } else {
        raw.strip_prefix("f:")
            .map(str::trim)
            .filter(|hash| !hash.is_empty())
            .map(|hash| Token::Face(hash.to_string()))
    }
}

// --- Public JSON shapes ----------------------------------------------------

#[derive(Debug, Clone, Serialize)]
pub(crate) struct Cover {
    pub thumb: String,
    pub x1: f32,
    pub y1: f32,
    pub x2: f32,
    pub y2: f32,
    pub width: u32,
    pub height: u32,
    pub face: String,
}

#[derive(Debug, Clone, Serialize)]
pub(crate) struct PersonEntry {
    pub id: String,
    pub kind: &'static str,
    pub name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hidden: Option<bool>,
    pub count: u64,
    pub can_edit: bool,
    pub cover: Option<Cover>,
}

#[derive(Debug, Clone, Serialize)]
pub(crate) struct FilterPerson {
    pub id: String,
    pub name: String,
    pub count: u64,
    pub cover: Option<Cover>,
}

fn cover_thumb_url(drive_id: &str, path: &str, has_thumb: i64) -> String {
    let mut url = photos::thumb_url(drive_id, path);
    if has_thumb == photos::THUMB_PREVIEW {
        url.push_str("&q=preview");
    }
    url
}

#[allow(clippy::too_many_arguments)]
fn build_cover(
    drive_id: &str,
    path: &str,
    face_uid: &str,
    x1: f32,
    y1: f32,
    x2: f32,
    y2: f32,
    width: u32,
    height: u32,
    has_thumb: i64,
) -> Cover {
    Cover {
        thumb: cover_thumb_url(drive_id, path, has_thumb),
        x1,
        y1,
        x2,
        y2,
        width,
        height,
        face: face_token(drive_id, path, face_uid),
    }
}

// --- Visibility cache ------------------------------------------------------

struct Visibility<'a> {
    state: &'a AppState,
    user: &'a CurrentUser,
    view: HashMap<(String, String), bool>,
    edit: HashMap<(String, String), bool>,
}

impl<'a> Visibility<'a> {
    fn new(state: &'a AppState, user: &'a CurrentUser) -> Self {
        Self {
            state,
            user,
            view: HashMap::new(),
            edit: HashMap::new(),
        }
    }

    fn can_view(&mut self, drive_id: &str, path: &str) -> bool {
        let key = (drive_id.to_string(), path.to_string());
        if let Some(value) = self.view.get(&key) {
            return *value;
        }
        let value = can_view_photos_path(self.state, self.user, drive_id, path).unwrap_or(false);
        self.view.insert(key, value);
        value
    }

    fn can_edit(&mut self, drive_id: &str, path: &str) -> bool {
        let key = (drive_id.to_string(), path.to_string());
        if let Some(value) = self.edit.get(&key) {
            return *value;
        }
        let value = self
            .state
            .db
            .lock()
            .is_ok_and(|conn| crate::auth::has_cap(self.user, &conn, drive_id, path, CAP_EDIT));
        self.edit.insert(key, value);
        value
    }
}

// --- House data and group aggregation --------------------------------------

struct HouseData {
    people: Vec<faces::PersonRow>,
    people_by_id: HashMap<String, faces::PersonRow>,
    links_by_person: HashMap<String, Vec<PersonLink>>,
    all_links: Vec<PersonLink>,
    group_owners: HashMap<(String, String), String>,
    hidden: HashSet<String>,
}

fn load_house_data(state: &AppState, user: &CurrentUser) -> Result<HouseData, ApiError> {
    let conn = state.db.lock().map_err(|_| busy())?;
    faces::ensure_house_schema(&conn).map_err(|_| house_error())?;
    let people = faces::house_people(&conn).map_err(|_| house_error())?;
    let all_links = faces::all_person_links(&conn).map_err(|_| house_error())?;
    let hidden: HashSet<String> = faces::person_hidden_for(&conn, &user.id)
        .map_err(|_| house_error())?
        .into_iter()
        .collect();
    drop(conn);
    let mut people_by_id = HashMap::new();
    for person in &people {
        people_by_id.insert(person.id.clone(), person.clone());
    }
    let mut links_by_person: HashMap<String, Vec<PersonLink>> = HashMap::new();
    let mut group_owners: HashMap<(String, String), String> = HashMap::new();
    for link in &all_links {
        links_by_person
            .entry(link.person_id.clone())
            .or_default()
            .push(link.clone());
        group_owners
            .entry((link.drive_id.clone(), link.group_id.clone()))
            .or_insert_with(|| link.person_id.clone());
    }
    Ok(HouseData {
        people,
        people_by_id,
        links_by_person,
        all_links,
        group_owners,
        hidden,
    })
}

struct FacePhotoRow {
    path: String,
    face_uid: String,
    x1: f32,
    y1: f32,
    x2: f32,
    y2: f32,
    width: u32,
    height: u32,
    has_thumb: i64,
    group_id: Option<String>,
}

const FACE_PHOTO_COLS: &str =
    "f.path, f.face_uid, f.x1, f.y1, f.x2, f.y2, p.width, p.height, p.has_thumb, f.group_id";

fn read_face_photo_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<FacePhotoRow> {
    Ok(FacePhotoRow {
        path: row.get(0)?,
        face_uid: row.get(1)?,
        x1: row.get::<_, f64>(2)? as f32,
        y1: row.get::<_, f64>(3)? as f32,
        x2: row.get::<_, f64>(4)? as f32,
        y2: row.get::<_, f64>(5)? as f32,
        width: row.get::<_, i64>(6)?.max(0) as u32,
        height: row.get::<_, i64>(7)?.max(0) as u32,
        has_thumb: row.get(8)?,
        group_id: row.get(9)?,
    })
}

#[derive(Default)]
struct GroupAgg {
    drive_id: String,
    group_id: String,
    total_faces: u64,
    cover_path: String,
    cover_uid: String,
    visible_paths: HashSet<String>,
    can_edit: bool,
    preferred_cover: Option<Cover>,
    first_cover: Option<Cover>,
}

impl GroupAgg {
    fn new(
        drive_id: String,
        group_id: String,
        total_faces: u64,
        cover_path: String,
        cover_uid: String,
    ) -> Self {
        Self {
            drive_id,
            group_id,
            total_faces,
            cover_path,
            cover_uid,
            ..Default::default()
        }
    }

    fn add_row(&mut self, vis: &mut Visibility<'_>, row: FacePhotoRow) {
        if !vis.can_view(&self.drive_id, &row.path) {
            return;
        }
        self.visible_paths.insert(row.path.clone());
        if !self.can_edit && vis.can_edit(&self.drive_id, &row.path) {
            self.can_edit = true;
        }
        let want_preferred = self.preferred_cover.is_none()
            && row.path == self.cover_path
            && row.face_uid == self.cover_uid;
        let want_first = self.first_cover.is_none();
        if want_preferred || want_first {
            let cover = build_cover(
                &self.drive_id,
                &row.path,
                &row.face_uid,
                row.x1,
                row.y1,
                row.x2,
                row.y2,
                row.width,
                row.height,
                row.has_thumb,
            );
            if want_preferred {
                self.preferred_cover = Some(cover.clone());
            }
            if want_first {
                self.first_cover = Some(cover);
            }
        }
    }

    fn cover(&self) -> Option<Cover> {
        self.preferred_cover
            .clone()
            .or_else(|| self.first_cover.clone())
    }
}

struct NamedCandidate {
    person_id: String,
    name: String,
    hidden: bool,
    can_edit: bool,
    cover: Option<Cover>,
    visible_photos: HashSet<(String, String)>,
    links: Vec<PersonLink>,
}

struct UnnamedGroup {
    drive_id: String,
    group_id: String,
    total_faces: u64,
    visible_count: u64,
    can_edit: bool,
    cover: Option<Cover>,
}

struct Directory {
    named: Vec<NamedCandidate>,
    unnamed_groups: Vec<UnnamedGroup>,
    lone_faces: Vec<PersonEntry>,
}

fn group_meta(
    conn: &Connection,
    group_id: &str,
) -> rusqlite::Result<Option<(u64, String, String)>> {
    conn.query_row(
        "SELECT (SELECT COUNT(*) FROM faces WHERE group_id = g.id), g.cover_path, g.cover_uid
         FROM face_groups g WHERE g.id = ?1",
        params![group_id],
        |row| {
            Ok((
                row.get::<_, i64>(0)?.max(0) as u64,
                row.get(1)?,
                row.get(2)?,
            ))
        },
    )
    .optional()
}

fn aggregate_named_candidates(
    house: &HouseData,
    group_aggs: &HashMap<(String, String), GroupAgg>,
    selected: Option<&HashSet<String>>,
) -> Vec<NamedCandidate> {
    let mut out = Vec::new();
    for person in &house.people {
        if selected.is_some_and(|ids| !ids.contains(&person.id)) {
            continue;
        }
        let links = house
            .links_by_person
            .get(&person.id)
            .cloned()
            .unwrap_or_default();
        let mut visible_photos: HashSet<(String, String)> = HashSet::new();
        let mut can_edit = false;
        let mut cover: Option<Cover> = None;
        for link in &links {
            let key = (link.drive_id.clone(), link.group_id.clone());
            if let Some(agg) = group_aggs.get(&key) {
                if cover.is_none() {
                    cover = agg.cover();
                }
                can_edit |= agg.can_edit;
                for path in &agg.visible_paths {
                    visible_photos.insert((link.drive_id.clone(), path.clone()));
                }
            }
        }
        if visible_photos.is_empty() {
            continue;
        }
        out.push(NamedCandidate {
            person_id: person.id.clone(),
            name: person.name.clone(),
            hidden: house.hidden.contains(&person.id),
            can_edit,
            cover,
            visible_photos,
            links,
        });
    }
    out
}

fn build_named_subset(
    state: &AppState,
    user: &CurrentUser,
    mounts: &[(String, PathBuf)],
    house: &HouseData,
    selected: Option<&HashSet<String>>,
) -> Result<Vec<NamedCandidate>, ApiError> {
    let mount_ids: HashSet<&str> = mounts.iter().map(|(id, _)| id.as_str()).collect();
    let mut needed: HashMap<String, HashSet<String>> = HashMap::new();
    for (person_id, links) in &house.links_by_person {
        if selected.is_some_and(|ids| !ids.contains(person_id)) {
            continue;
        }
        for link in links {
            if mount_ids.contains(link.drive_id.as_str()) {
                needed
                    .entry(link.drive_id.clone())
                    .or_default()
                    .insert(link.group_id.clone());
            }
        }
    }
    let mut vis = Visibility::new(state, user);
    let mut group_aggs: HashMap<(String, String), GroupAgg> = HashMap::new();
    let sql = format!(
        "SELECT {FACE_PHOTO_COLS}
         FROM faces f JOIN photos p ON p.path = f.path
         WHERE f.group_id = ?1 AND f.version = ?2
           AND f.size = p.size AND f.mtime = p.mtime
         ORDER BY f.path ASC, f.idx ASC, f.face_uid ASC"
    );
    for (drive_id, root) in mounts {
        let Some(groups) = needed.get(drive_id) else {
            continue;
        };
        let Ok(conn) = photos::open_drive_db(root) else {
            continue;
        };
        let Ok(mut stmt) = conn.prepare(&sql) else {
            continue;
        };
        let mut group_ids: Vec<&String> = groups.iter().collect();
        group_ids.sort();
        for group_id in group_ids {
            let Ok(Some((total_faces, cover_path, cover_uid))) = group_meta(&conn, group_id) else {
                continue;
            };
            let mut agg = GroupAgg::new(
                drive_id.clone(),
                group_id.clone(),
                total_faces,
                cover_path,
                cover_uid,
            );
            if let Ok(rows) = stmt.query_map(params![group_id, FACE_VERSION], read_face_photo_row) {
                for row in rows.flatten() {
                    agg.add_row(&mut vis, row);
                }
            }
            group_aggs.insert((drive_id.clone(), group_id.clone()), agg);
        }
    }
    Ok(aggregate_named_candidates(house, &group_aggs, selected))
}

fn build_full_directory(
    state: &AppState,
    user: &CurrentUser,
    mounts: &[(String, PathBuf)],
    house: &HouseData,
    include_lone: bool,
) -> Result<Directory, ApiError> {
    let owned_groups: HashSet<(String, String)> = house
        .all_links
        .iter()
        .map(|link| (link.drive_id.clone(), link.group_id.clone()))
        .collect();
    let mut vis = Visibility::new(state, user);
    let mut group_aggs: HashMap<(String, String), GroupAgg> = HashMap::new();
    let mut lone_faces: Vec<PersonEntry> = Vec::new();
    let all_sql = format!(
        "SELECT {FACE_PHOTO_COLS}
         FROM faces f JOIN photos p ON p.path = f.path
         WHERE f.version = ?1 AND f.size = p.size AND f.mtime = p.mtime
         ORDER BY f.path ASC, f.idx ASC, f.face_uid ASC"
    );
    for (drive_id, root) in mounts {
        let Ok(conn) = photos::open_drive_db(root) else {
            continue;
        };
        let local_groups: Vec<GroupRow> = match faces::local_groups(&conn, drive_id) {
            Ok(groups) => groups,
            Err(_) => continue,
        };
        for group in &local_groups {
            group_aggs.insert(
                (drive_id.clone(), group.id.clone()),
                GroupAgg::new(
                    drive_id.clone(),
                    group.id.clone(),
                    group.face_count,
                    group.cover_path.clone(),
                    group.cover_uid.clone(),
                ),
            );
        }
        let Ok(mut stmt) = conn.prepare(&all_sql) else {
            continue;
        };
        let Ok(rows) = stmt.query_map(params![FACE_VERSION], read_face_photo_row) else {
            continue;
        };
        for row in rows.flatten() {
            match row.group_id.clone() {
                Some(group_id) => {
                    if let Some(agg) = group_aggs.get_mut(&(drive_id.clone(), group_id)) {
                        agg.add_row(&mut vis, row);
                    }
                }
                None => {
                    if include_lone && vis.can_view(drive_id, &row.path) {
                        let cover = build_cover(
                            drive_id,
                            &row.path,
                            &row.face_uid,
                            row.x1,
                            row.y1,
                            row.x2,
                            row.y2,
                            row.width,
                            row.height,
                            row.has_thumb,
                        );
                        let token = face_token(drive_id, &row.path, &row.face_uid);
                        let can_edit = vis.can_edit(drive_id, &row.path);
                        lone_faces.push(PersonEntry {
                            id: format!("f:{token}"),
                            kind: "face",
                            name: None,
                            hidden: None,
                            count: 1,
                            can_edit,
                            cover: Some(cover),
                        });
                    }
                }
            }
        }
    }
    let named = aggregate_named_candidates(house, &group_aggs, None);
    let mut unnamed_groups = Vec::new();
    for (key, agg) in &group_aggs {
        if owned_groups.contains(key) || agg.visible_paths.is_empty() {
            continue;
        }
        unnamed_groups.push(UnnamedGroup {
            drive_id: agg.drive_id.clone(),
            group_id: agg.group_id.clone(),
            total_faces: agg.total_faces,
            visible_count: agg.visible_paths.len() as u64,
            can_edit: agg.can_edit,
            cover: agg.cover(),
        });
    }
    Ok(Directory {
        named,
        unnamed_groups,
        lone_faces,
    })
}

// --- Feature checks and shared helpers -------------------------------------

fn people_feature_on(state: &AppState) -> Result<bool, ApiError> {
    if !faces::memory_supports_scan() {
        return Ok(false);
    }
    let conn = state.db.lock().map_err(|_| busy())?;
    Ok(faces::enabled_in_db(&conn))
}

fn name_matches(name: &str, needle: &str) -> bool {
    let needle = needle.trim();
    if needle.is_empty() {
        return false;
    }
    if name.to_lowercase().contains(&needle.to_lowercase()) {
        return true;
    }
    let normalized_name = crate::files::search_rank::normalize(name);
    let normalized_needle = crate::files::search_rank::normalize(needle);
    !normalized_needle.is_empty() && normalized_name.contains(&normalized_needle)
}

fn photo_search_needles(q: &str) -> Vec<String> {
    let raw = q.trim().to_lowercase();
    if raw.is_empty() {
        return Vec::new();
    }
    let mut needles = vec![raw.clone()];
    let parsed = crate::search_query::parse(q, crate::db::now_unix());
    if !parsed.like_terms.is_empty() {
        let joined = parsed.like_terms.join(" ").to_lowercase();
        if !joined.is_empty() && !needles.contains(&joined) {
            needles.push(joined);
        }
    }
    needles
}

/// Visible, non-hidden named people for the Photos filter sheet.
pub(crate) fn visible_people_for_filter(
    state: &AppState,
    user: &CurrentUser,
    mounts: &[(String, PathBuf)],
) -> Result<Vec<FilterPerson>, ApiError> {
    if !people_feature_on(state)? {
        return Ok(Vec::new());
    }
    let house = load_house_data(state, user)?;
    let mut named = build_named_subset(state, user, mounts, &house, None)?;
    named.retain(|candidate| !candidate.hidden);
    named.sort_by(|a, b| {
        b.visible_photos
            .len()
            .cmp(&a.visible_photos.len())
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
            .then_with(|| a.name.cmp(&b.name))
    });
    Ok(named
        .into_iter()
        .map(|candidate| FilterPerson {
            id: format!("p:{}", candidate.person_id),
            name: candidate.name,
            count: candidate.visible_photos.len() as u64,
            cover: candidate.cover,
        })
        .collect())
}

/// Resolve person names matching the Photos free-text query to local group
/// pairs for the gallery `q` search.
pub(crate) fn q_person_groups(
    state: &AppState,
    user: &CurrentUser,
    q: &str,
) -> Result<Vec<Vec<(String, String)>>, ApiError> {
    if !people_feature_on(state)? {
        return Ok(Vec::new());
    }
    let needles = photo_search_needles(q);
    if needles.is_empty() {
        return Ok(Vec::new());
    }
    let house = load_house_data(state, user)?;
    let matched_ids: HashSet<String> = house
        .people
        .iter()
        .filter(|person| {
            !house.hidden.contains(&person.id)
                && needles
                    .iter()
                    .any(|needle| name_matches(&person.name, needle))
        })
        .map(|person| person.id.clone())
        .collect();
    if matched_ids.is_empty() {
        return Ok(Vec::new());
    }
    let mounts = accessible_mounts(state, user, None)?;
    let mount_ids: HashSet<&str> = mounts.iter().map(|(id, _)| id.as_str()).collect();
    let named = build_named_subset(state, user, &mounts, &house, Some(&matched_ids))?;
    let mut out = Vec::new();
    for candidate in named {
        let mut seen: HashSet<(String, String)> = HashSet::new();
        let pairs: Vec<(String, String)> = candidate
            .links
            .iter()
            .filter(|link| mount_ids.contains(link.drive_id.as_str()))
            .map(|link| (link.drive_id.clone(), link.group_id.clone()))
            .filter(|pair| seen.insert(pair.clone()))
            .collect();
        if !pairs.is_empty() {
            out.push(pairs);
        }
    }
    Ok(out)
}

/// A visible photo hit for the main search bar's person-name matching.
pub(crate) struct PersonPhotoHit {
    pub drive_id: String,
    pub path: String,
    pub name: String,
    pub size: u64,
    pub modified: i64,
}

/// Visible photos of visible non-hidden people whose name matches `query`
/// (case-insensitive substring). Used by the main search bar.
pub(crate) fn matching_people_photo_hits(
    state: &AppState,
    user: &CurrentUser,
    query: &str,
) -> Result<Vec<PersonPhotoHit>, ApiError> {
    if !people_feature_on(state)? {
        return Ok(Vec::new());
    }
    let needle = query.trim();
    if needle.is_empty() {
        return Ok(Vec::new());
    }
    let house = load_house_data(state, user)?;
    let matched_ids: HashSet<String> = house
        .people
        .iter()
        .filter(|person| !house.hidden.contains(&person.id) && name_matches(&person.name, needle))
        .map(|person| person.id.clone())
        .collect();
    if matched_ids.is_empty() {
        return Ok(Vec::new());
    }
    let mounts = accessible_mounts(state, user, None)?;
    let named = build_named_subset(state, user, &mounts, &house, Some(&matched_ids))?;
    let mut paths_by_drive: HashMap<String, HashSet<String>> = HashMap::new();
    for candidate in &named {
        for (drive_id, path) in &candidate.visible_photos {
            paths_by_drive
                .entry(drive_id.clone())
                .or_default()
                .insert(path.clone());
        }
    }
    let mut hits = Vec::new();
    for (drive_id, root) in &mounts {
        let Some(paths) = paths_by_drive.get(drive_id) else {
            continue;
        };
        let Ok(conn) = photos::open_drive_db(root) else {
            continue;
        };
        let Ok(mut stmt) = conn.prepare("SELECT name, size, mtime FROM photos WHERE path = ?1")
        else {
            continue;
        };
        let mut sorted: Vec<&String> = paths.iter().collect();
        sorted.sort();
        for path in sorted {
            if crate::photos::excluded_from(root, path, photos::IndexPart::Search) {
                continue;
            }
            let row: rusqlite::Result<Option<(String, i64, i64)>> = stmt
                .query_row(params![path], |row| {
                    Ok((row.get(0)?, row.get(1)?, row.get(2)?))
                })
                .optional();
            if let Ok(Some((name, size, modified))) = row {
                hits.push(PersonPhotoHit {
                    drive_id: drive_id.clone(),
                    path: path.clone(),
                    name,
                    size: size.max(0) as u64,
                    modified,
                });
            }
        }
    }
    hits.sort_by(|a, b| {
        b.modified
            .cmp(&a.modified)
            .then_with(|| a.path.cmp(&b.path))
            .then_with(|| a.drive_id.cmp(&b.drive_id))
    });
    Ok(hits)
}

// --- Edit permission helpers -----------------------------------------------

fn group_exists(conn: &Connection, group_id: &str) -> rusqlite::Result<bool> {
    let exists: i64 = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM face_groups WHERE id = ?1)",
        params![group_id],
        |row| row.get(0),
    )?;
    Ok(exists != 0)
}

fn group_current_paths(conn: &Connection, group_id: &str) -> rusqlite::Result<Vec<String>> {
    let mut stmt = conn.prepare(
        "SELECT DISTINCT f.path
         FROM faces f JOIN photos p ON p.path = f.path
         WHERE f.group_id = ?1 AND f.version = ?2
           AND f.size = p.size AND f.mtime = p.mtime
         ORDER BY f.path ASC",
    )?;
    let rows = stmt.query_map(params![group_id, FACE_VERSION], |row| row.get(0))?;
    rows.collect()
}

/// A person can be changed only when every mounted group linked to them has
/// at least one photo the caller may edit, and at least one mounted group
/// exists.
fn person_edit_allowed(
    vis: &mut Visibility<'_>,
    mounts: &[(String, PathBuf)],
    links: &[PersonLink],
) -> Result<bool, ApiError> {
    if links.is_empty() {
        return Ok(false);
    }
    let mount_roots: HashMap<&str, &PathBuf> = mounts
        .iter()
        .map(|(id, root)| (id.as_str(), root))
        .collect();
    let mut checked = 0usize;
    for link in links {
        let Some(root) = mount_roots.get(link.drive_id.as_str()) else {
            continue;
        };
        let Ok(conn) = photos::open_drive_db(root) else {
            return Ok(false);
        };
        let Ok(exists) = group_exists(&conn, &link.group_id) else {
            return Ok(false);
        };
        if !exists {
            continue;
        }
        checked += 1;
        let Ok(paths) = group_current_paths(&conn, &link.group_id) else {
            return Ok(false);
        };
        if !paths.iter().any(|path| vis.can_edit(&link.drive_id, path)) {
            return Ok(false);
        }
    }
    Ok(checked > 0)
}

// --- Face token resolution -------------------------------------------------

struct FoundFace {
    drive_id: String,
    path: String,
    face_uid: String,
    group_id: Option<String>,
    x1: f32,
    y1: f32,
    x2: f32,
    y2: f32,
    width: u32,
    height: u32,
    has_thumb: i64,
}

fn resolve_faces(
    mounts: &[(String, PathBuf)],
    wanted: &HashSet<String>,
) -> HashMap<String, FoundFace> {
    let mut found = HashMap::new();
    if wanted.is_empty() {
        return found;
    }
    let sql = "SELECT f.path, f.face_uid, f.group_id, f.x1, f.y1, f.x2, f.y2,
                      p.width, p.height, p.has_thumb
               FROM faces f JOIN photos p ON p.path = f.path
               WHERE f.version = ?1 AND f.size = p.size AND f.mtime = p.mtime
               ORDER BY f.path ASC, f.idx ASC, f.face_uid ASC";
    for (drive_id, root) in mounts {
        let Ok(conn) = photos::open_drive_db(root) else {
            continue;
        };
        let Ok(mut stmt) = conn.prepare(sql) else {
            continue;
        };
        let Ok(rows) = stmt.query_map(params![FACE_VERSION], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, Option<String>>(2)?,
                row.get::<_, f64>(3)? as f32,
                row.get::<_, f64>(4)? as f32,
                row.get::<_, f64>(5)? as f32,
                row.get::<_, f64>(6)? as f32,
                row.get::<_, i64>(7)?.max(0) as u32,
                row.get::<_, i64>(8)?.max(0) as u32,
                row.get::<_, i64>(9)?,
            ))
        }) else {
            continue;
        };
        for row in rows.flatten() {
            let (path, face_uid, group_id, x1, y1, x2, y2, width, height, has_thumb) = row;
            let hash = face_token(drive_id, &path, &face_uid);
            if wanted.contains(&hash) && !found.contains_key(&hash) {
                found.insert(
                    hash,
                    FoundFace {
                        drive_id: drive_id.clone(),
                        path,
                        face_uid,
                        group_id,
                        x1,
                        y1,
                        x2,
                        y2,
                        width,
                        height,
                        has_thumb,
                    },
                );
            }
        }
    }
    found
}

// --- Embedding helpers (suggestions) ---------------------------------------

fn decode_embedding(blob: &[u8], scale: f32) -> Vec<f32> {
    let scale = if scale.is_finite() && scale != 0.0 {
        scale
    } else {
        1.0
    };
    blob.chunks_exact(4)
        .map(|chunk| f32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]) * scale)
        .collect()
}

fn unit_embedding(blob: &[u8], scale: f32) -> Option<Vec<f32>> {
    let mut vector = decode_embedding(blob, scale);
    if vector.is_empty() {
        return None;
    }
    for value in &mut vector {
        if !value.is_finite() {
            *value = 0.0;
        }
    }
    let norm = vector.iter().map(|v| v * v).sum::<f32>().sqrt();
    if !norm.is_finite() || norm <= 1e-12 {
        return None;
    }
    for value in &mut vector {
        *value /= norm;
    }
    Some(vector)
}

fn add_vector(sum: &mut Vec<f32>, vector: &[f32]) {
    if sum.is_empty() {
        *sum = vector.to_vec();
    } else if sum.len() == vector.len() {
        for (target, value) in sum.iter_mut().zip(vector) {
            *target += *value;
        }
    }
}

fn sums_to_centroid<'a>(sums: impl Iterator<Item = &'a Vec<f32>>) -> Option<Vec<f32>> {
    let mut acc: Vec<f32> = Vec::new();
    for sum in sums {
        if sum.is_empty() {
            continue;
        }
        add_vector(&mut acc, sum);
    }
    if acc.is_empty() {
        return None;
    }
    for value in &mut acc {
        if !value.is_finite() {
            *value = 0.0;
        }
    }
    let norm = acc.iter().map(|v| v * v).sum::<f32>().sqrt();
    if !norm.is_finite() || norm <= 1e-12 {
        return None;
    }
    for value in &mut acc {
        *value /= norm;
    }
    Some(acc)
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

fn group_embedding_sums(
    mounts: &[(String, PathBuf)],
    keys: &HashSet<(String, String)>,
    vis: &mut Visibility<'_>,
) -> HashMap<(String, String), Vec<f32>> {
    let mut by_drive: HashMap<String, Vec<String>> = HashMap::new();
    let mount_ids: HashSet<&str> = mounts.iter().map(|(id, _)| id.as_str()).collect();
    for (drive_id, group_id) in keys {
        if mount_ids.contains(drive_id.as_str()) {
            by_drive
                .entry(drive_id.clone())
                .or_default()
                .push(group_id.clone());
        }
    }
    let mut sums: HashMap<(String, String), Vec<f32>> = HashMap::new();
    for (drive_id, root) in mounts {
        let Some(groups) = by_drive.get(drive_id) else {
            continue;
        };
        let Ok(conn) = photos::open_drive_db(root) else {
            continue;
        };
        let Ok(mut stmt) = conn.prepare(
            "SELECT f.path, f.embedding, f.embedding_scale
             FROM faces f JOIN photos p ON p.path = f.path
             WHERE f.group_id = ?1 AND f.version = ?2
               AND f.size = p.size AND f.mtime = p.mtime
             ORDER BY f.path ASC, f.idx ASC, f.face_uid ASC",
        ) else {
            continue;
        };
        let mut group_ids = groups.clone();
        group_ids.sort();
        group_ids.dedup();
        for group_id in group_ids {
            let mut sum: Vec<f32> = Vec::new();
            let Ok(rows) = stmt.query_map(params![group_id, FACE_VERSION], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, Vec<u8>>(1)?,
                    row.get::<_, f64>(2)? as f32,
                ))
            }) else {
                continue;
            };
            for row in rows.flatten() {
                let (path, blob, scale) = row;
                if !vis.can_view(drive_id, &path) {
                    continue;
                }
                if let Some(vector) = unit_embedding(&blob, scale) {
                    add_vector(&mut sum, &vector);
                }
            }
            if !sum.is_empty() {
                sums.insert((drive_id.clone(), group_id), sum);
            }
        }
    }
    sums
}

// --- Handlers: listing -----------------------------------------------------

#[derive(Deserialize, Default)]
pub(crate) struct PeopleQuery {
    #[serde(default)]
    all: Option<String>,
    #[serde(default)]
    hidden: Option<String>,
}

async fn list_people(
    State(state): State<AppState>,
    Extension(user): Extension<CurrentUser>,
    Query(query): Query<PeopleQuery>,
) -> Result<Json<Value>, ApiError> {
    let include_all = query_flag(query.all.as_deref());
    let include_hidden = query_flag(query.hidden.as_deref());
    crate::api::files::blocking(move || {
        let mounts = accessible_mounts(&state, &user, None)?;
        let (enabled, memory_ok) = {
            let conn = state.db.lock().map_err(|_| busy())?;
            faces::ensure_house_schema(&conn).map_err(|_| house_error())?;
            (faces::enabled_in_db(&conn), faces::memory_supports_scan())
        };
        if !enabled || !memory_ok {
            return Ok(Json(json!({
                "enabled": enabled,
                "memory_ok": memory_ok,
                "scanning": false,
                "left": 0,
                "people": [],
                "hidden_people": [],
            })));
        }
        let mut pending: u64 = 0;
        for (_, root) in &mounts {
            if let Ok(conn) = photos::open_drive_db(root)
                && let Ok(left) = faces::pending_count(&conn)
            {
                pending = pending.saturating_add(left);
            }
        }
        let admin = is_admin(&user);
        let scanning = pending > 0 && crate::files::content::face_worker::installed();
        let left = if admin { pending } else { 0 };
        let house = load_house_data(&state, &user)?;
        let directory = build_full_directory(&state, &user, &mounts, &house, include_all)?;
        let mut named_entries: Vec<PersonEntry> = Vec::new();
        let mut hidden_entries: Vec<PersonEntry> = Vec::new();
        for candidate in &directory.named {
            let entry = PersonEntry {
                id: format!("p:{}", candidate.person_id),
                kind: "person",
                name: Some(candidate.name.clone()),
                hidden: candidate.hidden.then_some(true),
                count: candidate.visible_photos.len() as u64,
                can_edit: candidate.can_edit,
                cover: candidate.cover.clone(),
            };
            if candidate.hidden {
                if include_hidden {
                    hidden_entries.push(entry);
                }
            } else {
                named_entries.push(entry);
            }
        }
        named_entries.sort_by(|a, b| {
            b.count
                .cmp(&a.count)
                .then_with(|| {
                    a.name
                        .as_deref()
                        .unwrap_or("")
                        .to_lowercase()
                        .cmp(&b.name.as_deref().unwrap_or("").to_lowercase())
                })
                .then_with(|| a.name.cmp(&b.name))
        });
        hidden_entries.sort_by(|a, b| {
            a.name
                .as_deref()
                .unwrap_or("")
                .to_lowercase()
                .cmp(&b.name.as_deref().unwrap_or("").to_lowercase())
                .then_with(|| a.name.cmp(&b.name))
        });
        let mut group_entries: Vec<PersonEntry> = Vec::new();
        let mut face_entries: Vec<PersonEntry> = directory.lone_faces.clone();
        for group in &directory.unnamed_groups {
            let is_group = group.total_faces >= 2;
            if !is_group && !include_all {
                continue;
            }
            let entry = PersonEntry {
                id: format!("g:{}:{}", group.drive_id, group.group_id),
                kind: if is_group { "group" } else { "face" },
                name: None,
                hidden: None,
                count: group.visible_count,
                can_edit: group.can_edit,
                cover: group.cover.clone(),
            };
            if is_group {
                group_entries.push(entry);
            } else {
                face_entries.push(entry);
            }
        }
        group_entries.sort_by(|a, b| b.count.cmp(&a.count).then_with(|| a.id.cmp(&b.id)));
        face_entries.sort_by(|a, b| b.count.cmp(&a.count).then_with(|| a.id.cmp(&b.id)));
        let mut people =
            Vec::with_capacity(named_entries.len() + group_entries.len() + face_entries.len());
        people.extend(named_entries);
        people.extend(group_entries);
        people.extend(face_entries);
        Ok(Json(json!({
            "enabled": true,
            "memory_ok": true,
            "scanning": scanning,
            "left": left,
            "people": people,
            "hidden_people": hidden_entries,
        })))
    })
    .await
}

// --- Handlers: photo faces ------------------------------------------------

#[derive(Deserialize)]
struct PhotoFacesQuery {
    drive_id: String,
    path: String,
}

async fn photo_faces(
    State(state): State<AppState>,
    Extension(user): Extension<CurrentUser>,
    Query(query): Query<PhotoFacesQuery>,
) -> Result<Json<Value>, ApiError> {
    crate::api::files::blocking(move || {
        if !can_view_photos_path(&state, &user, &query.drive_id, &query.path)? {
            return Err(forbidden("You don't have permission to view this."));
        }
        let root = crate::api::photos::resolve_mount(&state, &query.drive_id)?;
        let drive_conn = photos::open_drive_db(&root)
            .map_err(|_| internal("Luna couldn't open this drive. Try again."))?;
        let row = faces::photo_faces(&drive_conn, &query.path)
            .map_err(|_| internal("Luna couldn't load faces for this photo. Try again."))?;
        if row.is_empty() {
            let can_edit = {
                let conn = state.db.lock().map_err(|_| busy())?;
                crate::auth::has_cap(&user, &conn, &query.drive_id, &query.path, CAP_EDIT)
            };
            return Ok(Json(json!({ "faces": [], "can_edit": can_edit })));
        }
        let conn = state.db.lock().map_err(|_| busy())?;
        faces::ensure_house_schema(&conn).map_err(|_| house_error())?;
        let can_edit = crate::auth::has_cap(&user, &conn, &query.drive_id, &query.path, CAP_EDIT);
        let mut faces_json = Vec::new();
        for face in row {
            if face.version != FACE_VERSION {
                continue;
            }
            let mut person_json: Option<Value> = None;
            if let Some(group_id) = face.group_id.as_deref()
                && let Some(owner) = faces::find_group_owner(&conn, &query.drive_id, group_id)
                    .map_err(|_| house_error())?
            {
                if faces::person_hidden(&conn, &user.id, &owner).unwrap_or(true) {
                    continue;
                }
                if let Some(person) = faces::get_person(&conn, &owner).map_err(|_| house_error())? {
                    person_json = Some(json!({
                        "id": format!("p:{}", person.id),
                        "name": person.name,
                    }));
                }
            }
            faces_json.push(json!({
                "id": face_token(&query.drive_id, &face.path, &face.face_uid),
                "box": {
                    "x1": face.x1,
                    "y1": face.y1,
                    "x2": face.x2,
                    "y2": face.y2,
                },
                "person": person_json,
                "can_edit": can_edit,
            }));
        }
        Ok(Json(json!({ "faces": faces_json, "can_edit": can_edit })))
    })
    .await
}

// --- Handlers: naming and merging -----------------------------------------

#[derive(Deserialize)]
struct NameBody {
    name: String,
}

async fn name_person(
    State(state): State<AppState>,
    Extension(user): Extension<CurrentUser>,
    AxumPath(id): AxumPath<String>,
    Json(body): Json<NameBody>,
) -> Result<Json<Value>, ApiError> {
    let name = body.name.trim().to_string();
    if name.is_empty() {
        return Err(bad_request("Type a name for this person."));
    }
    if name.chars().count() > 80 {
        return Err(bad_request(
            "That name is too long. Use 80 characters or fewer.",
        ));
    }
    crate::api::files::blocking(move || {
        let mut token = parse_token(&id)
            .ok_or_else(|| bad_request("Luna doesn't recognize that person."))?;
        let all_mounts = all_mounted(&state)?;
        let mut vis = Visibility::new(&state, &user);
        if let Token::Face(hash) = token.clone() {
            let mounts = accessible_mounts(&state, &user, None)?;
            let wanted: HashSet<String> = HashSet::from([hash.clone()]);
            let found = resolve_faces(&mounts, &wanted);
            let Some(face) = found.get(&hash) else {
                return Err(not_found("Luna can't find that face."));
            };
            if !vis.can_edit(&face.drive_id, &face.path) {
                return Err(forbidden(
                    "You need edit access to that photo to name this person.",
                ));
            }
            if let Some(group_id) = face.group_id.clone() {
                token = Token::Group {
                    drive_id: face.drive_id.clone(),
                    group_id,
                };
            } else {
                let Some(root) = mounts
                    .iter()
                    .find(|(drive, _)| *drive == face.drive_id)
                    .map(|(_, root)| root)
                else {
                    return Err(not_found("Luna can't find that face."));
                };
                let conn = photos::open_drive_db(root)
                    .map_err(|_| internal("Luna couldn't open this drive. Try again."))?;
                let group_id = uuid::Uuid::new_v4().to_string();
                let now = crate::db::now_unix();
                let tx = conn.unchecked_transaction().map_err(|_| {
                    save_error("Luna couldn't name this person. Try again.")
                })?;
                tx.execute(
                    "INSERT INTO face_groups
                       (id, pinned, created_at, updated_at, cover_path, cover_uid)
                     VALUES (?1, 1, ?2, ?2, ?3, ?4)",
                    params![group_id, now, face.path, face.face_uid],
                )
                .map_err(|_| save_error("Luna couldn't name this person. Try again."))?;
                tx.execute(
                    "UPDATE faces SET group_id = ?1 WHERE path = ?2 AND face_uid = ?3",
                    params![group_id, face.path, face.face_uid],
                )
                .map_err(|_| save_error("Luna couldn't name this person. Try again."))?;
                tx.commit().map_err(|_| {
                    save_error("Luna couldn't name this person. Try again.")
                })?;
                faces::invalidate_centroid_cache();
                token = Token::Group {
                    drive_id: face.drive_id.clone(),
                    group_id,
                };
            }
        }
        match token {
            Token::Person(person_id) => {
                let (exists, links) = {
                    let conn = state.db.lock().map_err(|_| busy())?;
                    faces::ensure_house_schema(&conn).map_err(|_| house_error())?;
                    let exists = faces::get_person(&conn, &person_id)
                        .map_err(|_| house_error())?
                        .is_some();
                    let links = if exists {
                        faces::person_links(&conn, &person_id).map_err(|_| house_error())?
                    } else {
                        Vec::new()
                    };
                    (exists, links)
                };
                if !exists {
                    return Err(not_found("Luna can't find that person."));
                }
                if !person_edit_allowed(&mut vis, &all_mounts, &links)? {
                    return Err(forbidden(
                        "You need edit access to at least one photo in every group for this person.",
                    ));
                }
                let conn = state.db.lock().map_err(|_| busy())?;
                faces::rename_person(&conn, &person_id, &name).map_err(|_| {
                    save_error("Luna couldn't rename this person. Try again.")
                })?;
                faces::invalidate_centroid_cache();
                Ok(Json(json!({ "ok": true })))
            }
            Token::Group { drive_id, group_id } => {
                let accessible = accessible_mounts(&state, &user, Some(&drive_id))?;
                let Some((_, root)) = accessible.into_iter().next() else {
                    return Err(not_found("Luna can't find that group."));
                };
                let drive_conn = photos::open_drive_db(&root)
                    .map_err(|_| internal("Luna couldn't open this drive. Try again."))?;
                if !group_exists(&drive_conn, &group_id).unwrap_or(false) {
                    return Err(not_found("Luna can't find that group."));
                }
                let paths = group_current_paths(&drive_conn, &group_id).unwrap_or_default();
                if !paths.iter().any(|path| vis.can_edit(&drive_id, path)) {
                    return Err(forbidden(
                        "You need edit access to a photo of this group to name it.",
                    ));
                }
                drop(drive_conn);
                let (owner, owner_exists, owner_links) = {
                    let conn = state.db.lock().map_err(|_| busy())?;
                    faces::ensure_house_schema(&conn).map_err(|_| house_error())?;
                    let owner = faces::find_group_owner(&conn, &drive_id, &group_id)
                        .map_err(|_| house_error())?;
                    let (owner_exists, owner_links) = match &owner {
                        Some(owner_id) => {
                            let exists = faces::get_person(&conn, owner_id)
                                .map_err(|_| house_error())?
                                .is_some();
                            let links = if exists {
                                faces::person_links(&conn, owner_id)
                                    .map_err(|_| house_error())?
                            } else {
                                Vec::new()
                            };
                            (exists, links)
                        }
                        None => (false, Vec::new()),
                    };
                    (owner, owner_exists, owner_links)
                };
                if let Some(owner_id) = owner
                    && owner_exists
                {
                    if !person_edit_allowed(&mut vis, &all_mounts, &owner_links)? {
                        return Err(forbidden(
                            "You need edit access to at least one photo in every group for this person.",
                        ));
                    }
                    let conn = state.db.lock().map_err(|_| busy())?;
                    faces::rename_person(&conn, &owner_id, &name).map_err(|_| {
                        save_error("Luna couldn't rename this person. Try again.")
                    })?;
                    faces::invalidate_centroid_cache();
                    return Ok(Json(json!({ "ok": true })));
                }
                let conn = state.db.lock().map_err(|_| busy())?;
                faces::create_person_for_group(&conn, &drive_id, &root, &group_id, &name)
                    .map_err(|_| save_error("Luna couldn't name this person. Try again."))?;
                faces::invalidate_centroid_cache();
                Ok(Json(json!({ "ok": true })))
            }
            Token::Face(_) => Err(bad_request(
                "This face needs to be in a group before it can be named.",
            )),
        }
    })
    .await
}

#[derive(Deserialize)]
struct MergeBody {
    source_id: String,
    target_id: String,
}

enum MergeTarget {
    Person(String),
    Group {
        drive_id: String,
        root: PathBuf,
        group_id: String,
    },
}

fn resolve_merge_target(
    state: &AppState,
    user: &CurrentUser,
    vis: &mut Visibility<'_>,
    all_mounts: &[(String, PathBuf)],
    token: &Token,
) -> Result<MergeTarget, ApiError> {
    match token {
        Token::Person(person_id) => {
            let links = {
                let conn = state.db.lock().map_err(|_| busy())?;
                faces::ensure_house_schema(&conn).map_err(|_| house_error())?;
                if faces::get_person(&conn, person_id)
                    .map_err(|_| house_error())?
                    .is_none()
                {
                    return Err(not_found("Luna can't find that person."));
                }
                faces::person_links(&conn, person_id).map_err(|_| house_error())?
            };
            if !person_edit_allowed(vis, all_mounts, &links)? {
                return Err(forbidden(
                    "You need edit access to at least one photo in every group for this person.",
                ));
            }
            Ok(MergeTarget::Person(person_id.clone()))
        }
        Token::Group { drive_id, group_id } => {
            let accessible = accessible_mounts(state, user, Some(drive_id))?;
            let Some((_, root)) = accessible.into_iter().next() else {
                return Err(not_found("Luna can't find that group."));
            };
            let paths = {
                let conn = photos::open_drive_db(&root)
                    .map_err(|_| internal("Luna couldn't open this drive. Try again."))?;
                if !group_exists(&conn, group_id).unwrap_or(false) {
                    return Err(not_found("Luna can't find that group."));
                }
                group_current_paths(&conn, group_id).unwrap_or_default()
            };
            if !paths.iter().any(|path| vis.can_edit(drive_id, path)) {
                return Err(forbidden(
                    "You need edit access to a photo of this group to merge it.",
                ));
            }
            let (owner, owner_exists, owner_links) = {
                let conn = state.db.lock().map_err(|_| busy())?;
                faces::ensure_house_schema(&conn).map_err(|_| house_error())?;
                let owner = faces::find_group_owner(&conn, drive_id, group_id)
                    .map_err(|_| house_error())?;
                let (owner_exists, owner_links) = match &owner {
                    Some(owner_id) => {
                        let exists = faces::get_person(&conn, owner_id)
                            .map_err(|_| house_error())?
                            .is_some();
                        let links = if exists {
                            faces::person_links(&conn, owner_id).map_err(|_| house_error())?
                        } else {
                            Vec::new()
                        };
                        (exists, links)
                    }
                    None => (false, Vec::new()),
                };
                (owner, owner_exists, owner_links)
            };
            if let Some(owner_id) = owner
                && owner_exists
            {
                if !person_edit_allowed(vis, all_mounts, &owner_links)? {
                    return Err(forbidden(
                        "You need edit access to at least one photo in every group for this person.",
                    ));
                }
                return Ok(MergeTarget::Person(owner_id));
            }
            Ok(MergeTarget::Group {
                drive_id: drive_id.clone(),
                root,
                group_id: group_id.clone(),
            })
        }
        Token::Face(_) => Err(bad_request("Pick a person or a group to merge.")),
    }
}

fn merge_face_into_target(
    state: &AppState,
    user: &CurrentUser,
    vis: &mut Visibility<'_>,
    target: MergeTarget,
    hash: &str,
) -> Result<Json<Value>, ApiError> {
    let mounts = accessible_mounts(state, user, None)?;
    let wanted: HashSet<String> = HashSet::from([hash.to_string()]);
    let found = resolve_faces(&mounts, &wanted);
    let Some(face) = found.get(hash) else {
        return Err(not_found("Luna can't find that face."));
    };
    if !vis.can_edit(&face.drive_id, &face.path) {
        return Err(forbidden("You need edit access to that photo."));
    }
    let Some(root) = mounts
        .iter()
        .find(|(drive, _)| *drive == face.drive_id)
        .map(|(_, root)| root)
    else {
        return Err(not_found("Luna can't find that face."));
    };
    let now = crate::db::now_unix();
    match target {
        MergeTarget::Person(person_id) => {
            let links = {
                let conn = state.db.lock().map_err(|_| busy())?;
                faces::ensure_house_schema(&conn).map_err(|_| house_error())?;
                if faces::get_person(&conn, &person_id)
                    .map_err(|_| house_error())?
                    .is_none()
                {
                    return Err(not_found("Luna can't find that person."));
                }
                faces::person_links(&conn, &person_id).map_err(|_| house_error())?
            };
            if let Some(group_id) = face.group_id.as_deref()
                && links
                    .iter()
                    .any(|link| link.drive_id == face.drive_id && link.group_id == group_id)
            {
                return Ok(Json(json!({ "ok": true })));
            }
            let drive_conn = photos::open_drive_db(root)
                .map_err(|_| internal("Luna couldn't open this drive. Try again."))?;
            let mut target_group = None;
            for link in links.iter().filter(|link| link.drive_id == face.drive_id) {
                if group_exists(&drive_conn, &link.group_id).unwrap_or(false) {
                    target_group = Some(link.group_id.clone());
                    break;
                }
            }
            let new_group = if target_group.is_none() {
                Some(uuid::Uuid::new_v4().to_string())
            } else {
                None
            };
            let Some(group_id) = target_group.or_else(|| new_group.clone()) else {
                return Err(save_error("Luna couldn't merge that face. Try again."));
            };
            let tx = drive_conn
                .unchecked_transaction()
                .map_err(|_| save_error("Luna couldn't merge that face. Try again."))?;
            if new_group.is_some() {
                tx.execute(
                    "INSERT INTO face_groups
                       (id, pinned, created_at, updated_at, cover_path, cover_uid)
                     VALUES (?1, 1, ?2, ?2, '', '')",
                    params![group_id, now],
                )
                .map_err(|_| save_error("Luna couldn't merge that face. Try again."))?;
            }
            tx.execute(
                "UPDATE faces SET group_id = ?1 WHERE path = ?2 AND face_uid = ?3",
                params![group_id, face.path, face.face_uid],
            )
            .map_err(|_| save_error("Luna couldn't merge that face. Try again."))?;
            tx.execute(
                "UPDATE face_groups
                 SET pinned = 1, updated_at = ?1,
                     cover_path = CASE WHEN cover_path = '' THEN ?2 ELSE cover_path END,
                     cover_uid = CASE WHEN cover_uid = '' THEN ?3 ELSE cover_uid END
                 WHERE id = ?4",
                params![now, face.path, face.face_uid, group_id],
            )
            .map_err(|_| save_error("Luna couldn't merge that face. Try again."))?;
            tx.commit()
                .map_err(|_| save_error("Luna couldn't merge that face. Try again."))?;
            if let Some(new_group) = new_group {
                let conn = state.db.lock().map_err(|_| busy())?;
                faces::ensure_house_schema(&conn).map_err(|_| house_error())?;
                conn.execute(
                    "INSERT OR IGNORE INTO person_links (person_id, drive_id, group_id)
                     VALUES (?1, ?2, ?3)",
                    params![person_id, face.drive_id, new_group],
                )
                .map_err(|_| save_error("Luna couldn't merge that face. Try again."))?;
            }
            faces::invalidate_centroid_cache();
            Ok(Json(json!({ "ok": true })))
        }
        MergeTarget::Group {
            drive_id,
            root: target_root,
            group_id,
        } => {
            if drive_id != face.drive_id {
                return Err(bad_request(
                    "Faces can only merge into a group on the same drive.",
                ));
            }
            let conn = photos::open_drive_db(&target_root)
                .map_err(|_| internal("Luna couldn't open this drive. Try again."))?;
            let old_group = face.group_id.clone();
            let tx = conn
                .unchecked_transaction()
                .map_err(|_| save_error("Luna couldn't merge that face. Try again."))?;
            tx.execute(
                "UPDATE faces SET group_id = ?1 WHERE path = ?2 AND face_uid = ?3",
                params![group_id, face.path, face.face_uid],
            )
            .map_err(|_| save_error("Luna couldn't merge that face. Try again."))?;
            tx.execute(
                "UPDATE face_groups
                 SET pinned = 1, updated_at = ?1,
                     cover_path = CASE WHEN cover_path = '' THEN ?2 ELSE cover_path END,
                     cover_uid = CASE WHEN cover_uid = '' THEN ?3 ELSE cover_uid END
                 WHERE id = ?4",
                params![now, face.path, face.face_uid, group_id],
            )
            .map_err(|_| save_error("Luna couldn't merge that face. Try again."))?;
            tx.commit()
                .map_err(|_| save_error("Luna couldn't merge that face. Try again."))?;
            if let Some(old_group) = old_group
                && old_group != group_id
            {
                let has_faces: bool = conn
                    .query_row(
                        "SELECT EXISTS(SELECT 1 FROM faces WHERE group_id = ?1)",
                        params![old_group],
                        |row| row.get::<_, i64>(0).map(|value| value != 0),
                    )
                    .unwrap_or(true);
                if !has_faces {
                    let _ =
                        conn.execute("DELETE FROM face_groups WHERE id = ?1", params![old_group]);
                    if let Ok(house) = state.db.lock() {
                        let _ = house.execute(
                            "DELETE FROM person_links WHERE drive_id = ?1 AND group_id = ?2",
                            params![face.drive_id, old_group],
                        );
                    }
                }
            }
            faces::invalidate_centroid_cache();
            Ok(Json(json!({ "ok": true })))
        }
    }
}

async fn merge_people(
    State(state): State<AppState>,
    Extension(user): Extension<CurrentUser>,
    Json(body): Json<MergeBody>,
) -> Result<Json<Value>, ApiError> {
    if body.source_id.trim() == body.target_id.trim() {
        return Ok(Json(json!({ "ok": true })));
    }
    crate::api::files::blocking(move || {
        let source_token = parse_token(&body.source_id)
            .ok_or_else(|| bad_request("Luna doesn't recognize the person to merge."))?;
        let target_token = parse_token(&body.target_id)
            .ok_or_else(|| bad_request("Luna doesn't recognize the person to merge into."))?;
        let all_mounts = all_mounted(&state)?;
        let mut vis = Visibility::new(&state, &user);
        let target = resolve_merge_target(&state, &user, &mut vis, &all_mounts, &target_token)?;
        if let Token::Face(hash) = &source_token {
            return merge_face_into_target(&state, &user, &mut vis, target, hash);
        }
        let source = resolve_merge_target(&state, &user, &mut vis, &all_mounts, &source_token)?;
        match (target, source) {
            (MergeTarget::Person(target_id), MergeTarget::Person(source_id)) => {
                if target_id == source_id {
                    return Ok(Json(json!({ "ok": true })));
                }
                let conn = state.db.lock().map_err(|_| busy())?;
                faces::ensure_house_schema(&conn).map_err(|_| house_error())?;
                if let Err(err) = faces::merge_people(
                    &conn,
                    &all_mounts,
                    &target_id,
                    std::slice::from_ref(&source_id),
                ) {
                    let message = err.to_string();
                    if message.contains("not connected") {
                        return Err(bad_request(
                            "Connect every drive that holds this person's photos, then try again.",
                        ));
                    }
                    return Err(save_error("Luna couldn't merge these people. Try again."));
                }
                faces::invalidate_centroid_cache();
                Ok(Json(json!({ "ok": true })))
            }
            (
                MergeTarget::Person(target_id),
                MergeTarget::Group {
                    drive_id,
                    root,
                    group_id,
                },
            ) => {
                let conn = state.db.lock().map_err(|_| busy())?;
                faces::ensure_house_schema(&conn).map_err(|_| house_error())?;
                faces::link_group_to_person(&conn, &drive_id, &root, &group_id, &target_id)
                    .map_err(|_| {
                        save_error("Luna couldn't merge this group into that person. Try again.")
                    })?;
                faces::invalidate_centroid_cache();
                Ok(Json(json!({ "ok": true })))
            }
            (
                MergeTarget::Group {
                    drive_id: target_drive,
                    root: target_root,
                    group_id: target_group,
                },
                MergeTarget::Group {
                    drive_id: source_drive,
                    group_id: source_group,
                    ..
                },
            ) => {
                if target_drive != source_drive {
                    return Err(bad_request(
                        "To merge unnamed groups on different drives, name one of them first.",
                    ));
                }
                let conn = photos::open_drive_db(&target_root)
                    .map_err(|_| internal("Luna couldn't open this drive. Try again."))?;
                faces::merge_local_groups(&conn, &target_group, &source_group)
                    .map_err(|_| save_error("Luna couldn't merge these groups. Try again."))?;
                faces::invalidate_centroid_cache();
                Ok(Json(json!({ "ok": true })))
            }
            (MergeTarget::Group { .. }, MergeTarget::Person(_)) => {
                Err(bad_request("Name the group first, then merge the people."))
            }
        }
    })
    .await
}

// --- Handlers: suggestions -------------------------------------------------

async fn suggestions(
    State(state): State<AppState>,
    Extension(user): Extension<CurrentUser>,
    AxumPath(id): AxumPath<String>,
) -> Result<Json<Value>, ApiError> {
    crate::api::files::blocking(move || {
        let Some(token) = parse_token(&id) else {
            return Ok(Json(json!({ "suggestions": [] })));
        };
        let mounts = accessible_mounts(&state, &user, None)?;
        let house = load_house_data(&state, &user)?;
        let mut vis = Visibility::new(&state, &user);
        let directory = build_full_directory(&state, &user, &mounts, &house, false)?;
        let mount_ids: HashSet<&str> = mounts.iter().map(|(drive, _)| drive.as_str()).collect();

        let mut self_person: Option<String> = None;
        let mut self_groups: HashSet<(String, String)> = HashSet::new();
        let mut target_groups: HashSet<(String, String)> = HashSet::new();
        let mut target_face: Option<Vec<f32>> = None;
        let mut target_is_unnamed_group = false;
        let mut target_drive: Option<String> = None;

        match token {
            Token::Person(person_id) => {
                if !house.people_by_id.contains_key(&person_id) {
                    return Ok(Json(json!({ "suggestions": [] })));
                }
                self_person = Some(person_id.clone());
                if let Some(links) = house.links_by_person.get(&person_id) {
                    for link in links {
                        if mount_ids.contains(link.drive_id.as_str()) {
                            target_groups.insert((link.drive_id.clone(), link.group_id.clone()));
                        }
                    }
                }
                self_groups = target_groups.clone();
            }
            Token::Group { drive_id, group_id } => {
                if !mount_ids.contains(drive_id.as_str()) {
                    return Ok(Json(json!({ "suggestions": [] })));
                }
                let owner = house
                    .group_owners
                    .get(&(drive_id.clone(), group_id.clone()))
                    .cloned();
                if let Some(owner_id) = owner
                    && house.people_by_id.contains_key(&owner_id)
                {
                    self_person = Some(owner_id.clone());
                    if let Some(links) = house.links_by_person.get(&owner_id) {
                        for link in links {
                            if mount_ids.contains(link.drive_id.as_str()) {
                                target_groups
                                    .insert((link.drive_id.clone(), link.group_id.clone()));
                            }
                        }
                    }
                    self_groups = target_groups.clone();
                } else {
                    target_is_unnamed_group = true;
                    target_drive = Some(drive_id.clone());
                    let key = (drive_id.clone(), group_id.clone());
                    target_groups.insert(key.clone());
                    self_groups.insert(key);
                }
            }
            Token::Face(hash) => {
                let wanted: HashSet<String> = HashSet::from([hash.clone()]);
                let found = resolve_faces(&mounts, &wanted);
                let Some(face) = found.get(&hash) else {
                    return Ok(Json(json!({ "suggestions": [] })));
                };
                if !vis.can_view(&face.drive_id, &face.path) {
                    return Ok(Json(json!({ "suggestions": [] })));
                }
                if let Some(group_id) = face.group_id.clone() {
                    let owner = house
                        .group_owners
                        .get(&(face.drive_id.clone(), group_id.clone()))
                        .cloned();
                    if let Some(owner_id) = owner
                        && house.people_by_id.contains_key(&owner_id)
                    {
                        self_person = Some(owner_id.clone());
                        if let Some(links) = house.links_by_person.get(&owner_id) {
                            for link in links {
                                if mount_ids.contains(link.drive_id.as_str()) {
                                    target_groups
                                        .insert((link.drive_id.clone(), link.group_id.clone()));
                                }
                            }
                        }
                        self_groups = target_groups.clone();
                    } else {
                        target_is_unnamed_group = true;
                        target_drive = Some(face.drive_id.clone());
                        let key = (face.drive_id.clone(), group_id);
                        target_groups.insert(key.clone());
                        self_groups.insert(key);
                    }
                } else {
                    let root = mounts
                        .iter()
                        .find(|(drive, _)| *drive == face.drive_id)
                        .map(|(_, root)| root);
                    let embedding = root
                        .and_then(|root| photos::open_drive_db(root).ok())
                        .and_then(|conn| {
                            conn.query_row(
                                "SELECT embedding, embedding_scale FROM faces
                                 WHERE path = ?1 AND face_uid = ?2",
                                params![face.path, face.face_uid],
                                |row| Ok((row.get::<_, Vec<u8>>(0)?, row.get::<_, f64>(1)? as f32)),
                            )
                            .ok()
                        })
                        .and_then(|(blob, scale)| unit_embedding(&blob, scale));
                    target_face = embedding;
                }
            }
        }

        // Other named people not hidden for this caller.
        struct Candidate {
            entry: PersonEntry,
            groups: HashSet<(String, String)>,
        }
        let mut candidates: Vec<Candidate> = Vec::new();
        for named in &directory.named {
            if named.hidden {
                continue;
            }
            if self_person.as_deref() == Some(named.person_id.as_str()) {
                continue;
            }
            let keys: HashSet<(String, String)> = named
                .links
                .iter()
                .filter(|link| mount_ids.contains(link.drive_id.as_str()))
                .map(|link| (link.drive_id.clone(), link.group_id.clone()))
                .collect();
            if keys.is_empty() {
                continue;
            }
            candidates.push(Candidate {
                entry: PersonEntry {
                    id: format!("p:{}", named.person_id),
                    kind: "person",
                    name: Some(named.name.clone()),
                    hidden: None,
                    count: named.visible_photos.len() as u64,
                    can_edit: named.can_edit,
                    cover: named.cover.clone(),
                },
                groups: keys,
            });
        }
        if target_is_unnamed_group {
            for group in &directory.unnamed_groups {
                if target_drive.as_deref() != Some(group.drive_id.as_str()) {
                    continue;
                }
                let key = (group.drive_id.clone(), group.group_id.clone());
                if self_groups.contains(&key) {
                    continue;
                }
                candidates.push(Candidate {
                    entry: PersonEntry {
                        id: format!("g:{}:{}", group.drive_id, group.group_id),
                        kind: if group.total_faces >= 2 {
                            "group"
                        } else {
                            "face"
                        },
                        name: None,
                        hidden: None,
                        count: group.visible_count,
                        can_edit: group.can_edit,
                        cover: group.cover.clone(),
                    },
                    groups: HashSet::from([key]),
                });
            }
        }
        if candidates.is_empty() && target_face.is_none() && target_groups.is_empty() {
            return Ok(Json(json!({ "suggestions": [] })));
        }

        let mut needed: HashSet<(String, String)> = target_groups.clone();
        for candidate in &candidates {
            for key in &candidate.groups {
                if mount_ids.contains(key.0.as_str()) {
                    needed.insert(key.clone());
                }
            }
        }
        let sums = group_embedding_sums(&mounts, &needed, &mut vis);
        let target_centroid = if let Some(face_vec) = target_face {
            sums_to_centroid(std::iter::once(&face_vec))
        } else {
            sums_to_centroid(target_groups.iter().filter_map(|key| sums.get(key)))
        };
        let Some(target_centroid) = target_centroid else {
            return Ok(Json(json!({ "suggestions": [] })));
        };
        let mut scored: Vec<(f32, PersonEntry)> = Vec::new();
        for candidate in candidates {
            let Some(centroid) =
                sums_to_centroid(candidate.groups.iter().filter_map(|key| sums.get(key)))
            else {
                continue;
            };
            let similarity = cosine(&target_centroid, &centroid);
            if similarity >= faces::SUGGEST_MIN {
                scored.push((similarity, candidate.entry));
            }
        }
        scored.sort_by(|a, b| b.0.total_cmp(&a.0).then_with(|| a.1.id.cmp(&b.1.id)));
        scored.truncate(3);
        let suggestions: Vec<PersonEntry> = scored.into_iter().map(|(_, entry)| entry).collect();
        Ok(Json(json!({ "suggestions": suggestions })))
    })
    .await
}

// --- Handlers: person faces and edits -------------------------------------

async fn person_faces(
    State(state): State<AppState>,
    Extension(user): Extension<CurrentUser>,
    AxumPath(id): AxumPath<String>,
) -> Result<Json<Value>, ApiError> {
    crate::api::files::blocking(move || {
        let Some(token) = parse_token(&id) else {
            return Ok(Json(json!({ "faces": [] })));
        };
        let mounts = accessible_mounts(&state, &user, None)?;
        let mount_roots: HashMap<&str, &PathBuf> = mounts
            .iter()
            .map(|(drive, root)| (drive.as_str(), root))
            .collect();
        let mut vis = Visibility::new(&state, &user);
        let mut group_keys: Vec<(String, String)> = Vec::new();
        let mut single_faces: Vec<Value> = Vec::new();
        match token {
            Token::Person(person_id) => {
                let links = {
                    let conn = state.db.lock().map_err(|_| busy())?;
                    faces::ensure_house_schema(&conn).map_err(|_| house_error())?;
                    if faces::get_person(&conn, &person_id)
                        .map_err(|_| house_error())?
                        .is_none()
                    {
                        return Ok(Json(json!({ "faces": [] })));
                    }
                    faces::person_links(&conn, &person_id).map_err(|_| house_error())?
                };
                for link in links {
                    if mount_roots.contains_key(link.drive_id.as_str()) {
                        group_keys.push((link.drive_id, link.group_id));
                    }
                }
            }
            Token::Group { drive_id, group_id } => {
                if !mount_roots.contains_key(drive_id.as_str()) {
                    return Ok(Json(json!({ "faces": [] })));
                }
                group_keys.push((drive_id, group_id));
            }
            Token::Face(hash) => {
                let wanted: HashSet<String> = HashSet::from([hash.clone()]);
                let found = resolve_faces(&mounts, &wanted);
                if let Some(face) = found.get(&hash)
                    && vis.can_view(&face.drive_id, &face.path)
                    && vis.can_edit(&face.drive_id, &face.path)
                {
                    let cover = build_cover(
                        &face.drive_id,
                        &face.path,
                        &face.face_uid,
                        face.x1,
                        face.y1,
                        face.x2,
                        face.y2,
                        face.width,
                        face.height,
                        face.has_thumb,
                    );
                    single_faces.push(json!({
                        "id": face_token(&face.drive_id, &face.path, &face.face_uid),
                        "cover": cover,
                    }));
                }
                return Ok(Json(json!({ "faces": single_faces })));
            }
        }
        let mut seen_groups: HashSet<(String, String)> = HashSet::new();
        group_keys.retain(|key| seen_groups.insert(key.clone()));
        group_keys.sort();
        let mut faces_json: Vec<Value> = Vec::new();
        for (drive_id, group_id) in group_keys {
            let Some(root) = mount_roots.get(drive_id.as_str()) else {
                continue;
            };
            let Ok(conn) = photos::open_drive_db(root) else {
                continue;
            };
            let Ok(rows) = faces::group_faces(&conn, &group_id, None) else {
                continue;
            };
            let Ok(mut photo_stmt) = conn.prepare(
                "SELECT size, mtime, width, height, has_thumb FROM photos WHERE path = ?1",
            ) else {
                continue;
            };
            for face in rows {
                if face.version != FACE_VERSION {
                    continue;
                }
                let photo: Option<(i64, i64, i64, i64, i64)> = photo_stmt
                    .query_row(params![face.path], |row| {
                        Ok((
                            row.get(0)?,
                            row.get(1)?,
                            row.get(2)?,
                            row.get(3)?,
                            row.get(4)?,
                        ))
                    })
                    .optional()
                    .ok()
                    .flatten();
                let Some((size, mtime, width, height, has_thumb)) = photo else {
                    continue;
                };
                if size != face.size || mtime != face.mtime {
                    continue;
                }
                if !vis.can_view(&drive_id, &face.path) || !vis.can_edit(&drive_id, &face.path) {
                    continue;
                }
                let cover = build_cover(
                    &drive_id,
                    &face.path,
                    &face.face_uid,
                    face.x1,
                    face.y1,
                    face.x2,
                    face.y2,
                    width.max(0) as u32,
                    height.max(0) as u32,
                    has_thumb,
                );
                faces_json.push(json!({
                    "id": face_token(&drive_id, &face.path, &face.face_uid),
                    "cover": cover,
                }));
                if faces_json.len() >= 200 {
                    break;
                }
            }
            if faces_json.len() >= 200 {
                break;
            }
        }
        Ok(Json(json!({ "faces": faces_json })))
    })
    .await
}

#[derive(Deserialize)]
struct SplitBody {
    #[serde(default)]
    faces: Vec<String>,
}

async fn split_faces(
    State(state): State<AppState>,
    Extension(user): Extension<CurrentUser>,
    AxumPath(id): AxumPath<String>,
    Json(body): Json<SplitBody>,
) -> Result<Json<Value>, ApiError> {
    let mut hashes: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for raw in &body.faces {
        let Some(hash) = normalize_face_hash(raw) else {
            continue;
        };
        if seen.insert(hash.clone()) {
            hashes.push(hash);
        }
    }
    if hashes.is_empty() {
        return Err(bad_request("Pick at least one face to remove."));
    }
    crate::api::files::blocking(move || {
        let token =
            parse_token(&id).ok_or_else(|| bad_request("Luna doesn't recognize that person."))?;
        let mounts = accessible_mounts(&state, &user, None)?;
        let mount_roots: HashMap<&str, &PathBuf> = mounts
            .iter()
            .map(|(drive, root)| (drive.as_str(), root))
            .collect();
        enum TargetGroups {
            Person(Vec<PersonLink>),
            Group(String, String),
        }
        let target = match token {
            Token::Person(person_id) => {
                let conn = state.db.lock().map_err(|_| busy())?;
                faces::ensure_house_schema(&conn).map_err(|_| house_error())?;
                if faces::get_person(&conn, &person_id)
                    .map_err(|_| house_error())?
                    .is_none()
                {
                    return Err(not_found("Luna can't find that person."));
                }
                let links = faces::person_links(&conn, &person_id).map_err(|_| house_error())?;
                TargetGroups::Person(links)
            }
            Token::Group { drive_id, group_id } => {
                let Some(root) = mount_roots.get(drive_id.as_str()) else {
                    return Err(not_found("Luna can't find that group."));
                };
                let conn = photos::open_drive_db(root)
                    .map_err(|_| internal("Luna couldn't open this drive. Try again."))?;
                if !group_exists(&conn, &group_id).unwrap_or(false) {
                    return Err(not_found("Luna can't find that group."));
                }
                TargetGroups::Group(drive_id, group_id)
            }
            Token::Face(_) => {
                return Err(bad_request("Pick a person or a group to split faces from."));
            }
        };
        let belongs_to_target = |drive_id: &str, group_id: &str| -> bool {
            match &target {
                TargetGroups::Person(links) => links
                    .iter()
                    .any(|link| link.drive_id == drive_id && link.group_id == group_id),
                TargetGroups::Group(drive, group) => drive == drive_id && group == group_id,
            }
        };
        let wanted: HashSet<String> = hashes.iter().cloned().collect();
        let found = resolve_faces(&mounts, &wanted);
        if found.len() != hashes.len() {
            return Err(not_found("Luna can't find one of those faces."));
        }
        let mut vis = Visibility::new(&state, &user);
        let mut refs: Vec<FaceRef> = Vec::new();
        for hash in &hashes {
            let Some(face) = found.get(hash) else {
                return Err(not_found("Luna can't find one of those faces."));
            };
            if !vis.can_edit(&face.drive_id, &face.path) {
                return Err(forbidden(
                    "You need edit access to the photos with those faces.",
                ));
            }
            let Some(group_id) = face.group_id.as_deref() else {
                return Err(not_found("One of those faces isn't part of this person."));
            };
            if !belongs_to_target(&face.drive_id, group_id) {
                return Err(not_found("One of those faces isn't part of this person."));
            }
            refs.push(FaceRef {
                drive_id: face.drive_id.clone(),
                path: face.path.clone(),
                face_uid: face.face_uid.clone(),
            });
        }
        faces::split_faces_across_mounts(&mounts, &refs)
            .map_err(|_| save_error("Luna couldn't remove those faces. Try again."))?;
        faces::invalidate_centroid_cache();
        Ok(Json(json!({ "ok": true })))
    })
    .await
}

#[derive(Deserialize)]
struct NotPersonBody {
    person_id: String,
}

async fn not_person(
    State(state): State<AppState>,
    Extension(user): Extension<CurrentUser>,
    AxumPath(face_id): AxumPath<String>,
    Json(body): Json<NotPersonBody>,
) -> Result<Json<Value>, ApiError> {
    let Some(hash) = normalize_face_hash(&face_id) else {
        return Err(not_found("Luna can't find that face."));
    };
    let Some(Token::Person(person_id)) = parse_token(&body.person_id) else {
        return Err(bad_request("Luna doesn't recognize that person."));
    };
    crate::api::files::blocking(move || {
        let mounts = accessible_mounts(&state, &user, None)?;
        let mount_roots: HashMap<&str, &PathBuf> = mounts
            .iter()
            .map(|(drive, root)| (drive.as_str(), root))
            .collect();
        let wanted: HashSet<String> = HashSet::from([hash.clone()]);
        let found = resolve_faces(&mounts, &wanted);
        let Some(face) = found.get(&hash) else {
            return Err(not_found("Luna can't find that face."));
        };
        let mut vis = Visibility::new(&state, &user);
        if !vis.can_edit(&face.drive_id, &face.path) {
            return Err(forbidden("You need edit access to that photo."));
        }
        let Some(group_id) = face.group_id.clone() else {
            return Err(not_found("That face doesn't belong to this person."));
        };
        {
            let conn = state.db.lock().map_err(|_| busy())?;
            faces::ensure_house_schema(&conn).map_err(|_| house_error())?;
            if faces::get_person(&conn, &person_id)
                .map_err(|_| house_error())?
                .is_none()
            {
                return Err(not_found("Luna can't find that person."));
            }
            let links = faces::person_links(&conn, &person_id).map_err(|_| house_error())?;
            let linked = links
                .iter()
                .any(|link| link.drive_id == face.drive_id && link.group_id == group_id);
            if !linked {
                return Err(not_found("That face doesn't belong to this person."));
            }
        }
        let Some(root) = mount_roots.get(face.drive_id.as_str()) else {
            return Err(not_found("Luna can't find that face."));
        };
        let drive_conn = photos::open_drive_db(root)
            .map_err(|_| internal("Luna couldn't open this drive. Try again."))?;
        faces::detach_face_from_person(&drive_conn, &person_id, &face.path, &face.face_uid)
            .map_err(|_| {
                save_error("Luna couldn't remove that face from this person. Try again.")
            })?;
        faces::invalidate_centroid_cache();
        Ok(Json(json!({ "ok": true })))
    })
    .await
}

// --- Handlers: hiding ------------------------------------------------------

#[derive(Deserialize)]
struct HiddenBody {
    hidden: bool,
}

async fn set_hidden(
    State(state): State<AppState>,
    Extension(user): Extension<CurrentUser>,
    AxumPath(id): AxumPath<String>,
    Json(body): Json<HiddenBody>,
) -> Result<Json<Value>, ApiError> {
    let Some(Token::Person(person_id)) = parse_token(&id) else {
        return Err(bad_request("That isn't a named person."));
    };
    crate::api::files::blocking(move || {
        let links = {
            let conn = state.db.lock().map_err(|_| busy())?;
            faces::ensure_house_schema(&conn).map_err(|_| house_error())?;
            if faces::get_person(&conn, &person_id)
                .map_err(|_| house_error())?
                .is_none()
            {
                return Err(not_found("Luna can't find that person."));
            }
            faces::person_links(&conn, &person_id).map_err(|_| house_error())?
        };
        let mounts = accessible_mounts(&state, &user, None)?;
        let mount_roots: HashMap<&str, &PathBuf> = mounts
            .iter()
            .map(|(drive, root)| (drive.as_str(), root))
            .collect();
        let mut vis = Visibility::new(&state, &user);
        let mut visible = false;
        'links: for link in &links {
            let Some(root) = mount_roots.get(link.drive_id.as_str()) else {
                continue;
            };
            let Ok(conn) = photos::open_drive_db(root) else {
                continue;
            };
            let Ok(paths) = group_current_paths(&conn, &link.group_id) else {
                continue;
            };
            for path in paths {
                if vis.can_view(&link.drive_id, &path) {
                    visible = true;
                    break 'links;
                }
            }
        }
        if !visible {
            return Err(not_found("Luna can't find that person."));
        }
        let conn = state.db.lock().map_err(|_| busy())?;
        faces::set_person_hidden(&conn, &user.id, &person_id, body.hidden)
            .map_err(|_| save_error("Luna couldn't save that choice. Try again."))?;
        Ok(Json(json!({ "ok": true })))
    })
    .await
}

// --- Handlers: Admin settings and delete ----------------------------------

async fn get_settings(
    State(state): State<AppState>,
    Extension(user): Extension<CurrentUser>,
) -> Result<Json<Value>, ApiError> {
    if !is_admin(&user) {
        return Err(forbidden("Only an Admin can change people in photos."));
    }
    crate::api::files::blocking(move || {
        let mounts = all_mounted(&state)?;
        let conn = state.db.lock().map_err(|_| busy())?;
        faces::ensure_house_schema(&conn).map_err(|_| house_error())?;
        let enabled = faces::enabled_in_db(&conn);
        let memory_ok = faces::memory_supports_scan();
        let _ = faces::run_pending_wipes(&conn, &mounts);
        let pending_ids = faces::pending_wipes(&conn).unwrap_or_default();
        let house_has_data: bool = conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM people) OR EXISTS(SELECT 1 FROM person_links)",
                [],
                |row| row.get(0),
            )
            .unwrap_or(false);
        let drive_labels: HashMap<String, String> = crate::db::list_drives(&conn)
            .unwrap_or_default()
            .into_iter()
            .map(|drive| (drive.id, drive.label))
            .collect();
        let pending_drives: Vec<String> = pending_ids
            .into_iter()
            .map(|id| {
                drive_labels
                    .get(&id)
                    .filter(|label| !label.is_empty())
                    .cloned()
                    .unwrap_or(id)
            })
            .collect();
        drop(conn);
        let mut has_data = house_has_data;
        let mut left: u64 = 0;
        for (_, root) in &mounts {
            if let Ok(drive_conn) = photos::open_drive_db(root) {
                let data: bool = drive_conn
                    .query_row(
                        "SELECT EXISTS(SELECT 1 FROM faces)
                             OR EXISTS(SELECT 1 FROM face_scans)
                             OR EXISTS(SELECT 1 FROM face_groups)",
                        [],
                        |row| row.get::<_, i64>(0).map(|value| value != 0),
                    )
                    .unwrap_or(false);
                if data {
                    has_data = true;
                }
                if let Ok(pending) = faces::pending_count(&drive_conn) {
                    left = left.saturating_add(pending);
                }
            }
        }
        let paused: Option<&str> = if !enabled {
            Some("People are off")
        } else if !memory_ok {
            Some("Needs at least 1 GB of memory")
        } else if !crate::files::content::face_worker::installed() {
            Some("Luna can't find people until its face models are installed.")
        } else if crate::files::content::face_worker::off_reason() == Some("failing") {
            Some("Finding people is paused after errors.")
        } else {
            None
        };
        Ok(Json(json!({
            "enabled": enabled,
            "memory_ok": memory_ok,
            "has_data": has_data,
            "pending_drives": pending_drives,
            "scan": {
                "left": left,
                "paused": paused,
            },
        })))
    })
    .await
}

#[derive(Deserialize)]
struct PeopleSettingsBody {
    enabled: bool,
}

async fn set_settings(
    State(state): State<AppState>,
    Extension(user): Extension<CurrentUser>,
    Json(body): Json<PeopleSettingsBody>,
) -> Result<Json<Value>, ApiError> {
    if !is_admin(&user) {
        return Err(forbidden("Only an Admin can change people in photos."));
    }
    crate::api::files::blocking(move || {
        let mounts = all_mounted(&state)?;
        {
            let conn = state.db.lock().map_err(|_| busy())?;
            faces::set_enabled_in_db(&conn, body.enabled)
                .map_err(|_| save_error("Luna couldn't save that setting. Try again."))?;
            faces::set_runtime_enabled(body.enabled);
            if !body.enabled {
                faces::invalidate_centroid_cache();
            }
        }
        if body.enabled {
            for (drive_id, _) in &mounts {
                crate::files::content::indexer::nudge_drive(drive_id);
            }
        }
        Ok(Json(json!({ "ok": true, "enabled": body.enabled })))
    })
    .await
}

async fn delete_all(
    State(state): State<AppState>,
    Extension(user): Extension<CurrentUser>,
) -> Result<Json<Value>, ApiError> {
    if !is_admin(&user) {
        return Err(forbidden("Only an Admin can delete face data."));
    }
    crate::api::files::blocking(move || {
        let mounts = all_mounted(&state)?;
        let conn = state.db.lock().map_err(|_| busy())?;
        faces::ensure_house_schema(&conn).map_err(|_| house_error())?;
        let pending_ids = faces::delete_all_face_data(&conn, &mounts)
            .map_err(|_| save_error("Luna couldn't delete face data. Try again."))?;
        let _ = faces::set_enabled_in_db(&conn, false);
        faces::set_runtime_enabled(false);
        faces::invalidate_centroid_cache();
        let pending_drives: Vec<String> = pending_ids
            .into_iter()
            .map(|drive_id| {
                crate::db::get_drive(&conn, &drive_id)
                    .ok()
                    .flatten()
                    .map(|drive| drive.label)
                    .filter(|label| !label.is_empty())
                    .unwrap_or(drive_id)
            })
            .collect();
        Ok(Json(json!({ "pending_drives": pending_drives })))
    })
    .await
}

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/photos/people", get(list_people).delete(delete_all))
        .route(
            "/api/v1/photos/people/settings",
            get(get_settings).put(set_settings),
        )
        .route("/api/v1/photos/people/merge", post(merge_people))
        .route("/api/v1/photos/people/{id}/name", put(name_person))
        .route("/api/v1/photos/people/{id}/suggestions", get(suggestions))
        .route("/api/v1/photos/people/{id}/faces", get(person_faces))
        .route("/api/v1/photos/people/{id}/split", post(split_faces))
        .route("/api/v1/photos/people/{id}/hidden", put(set_hidden))
        .route("/api/v1/photos/faces", get(photo_faces))
        .route(
            "/api/v1/photos/faces/{face_id}/not-person",
            post(not_person),
        )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn face_tokens_are_opaque_and_include_the_drive_path_and_uid() {
        let one = face_token("d1", "photos/a.jpg", "uid-1");
        let two = face_token("d2", "photos/a.jpg", "uid-1");
        let three = face_token("d1", "photos/b.jpg", "uid-1");
        let four = face_token("d1", "photos/a.jpg", "uid-2");
        assert_eq!(one.len(), 64);
        assert_ne!(one, two);
        assert_ne!(one, three);
        assert_ne!(one, four);
        assert!(!one.contains("photos"));
    }

    #[test]
    fn tokens_parse_people_groups_and_faces_only() {
        assert!(matches!(parse_token("p:p1"), Some(Token::Person(id)) if id == "p1"));
        assert!(matches!(
            parse_token("g:d1:g1"),
            Some(Token::Group { drive_id, group_id }) if drive_id == "d1" && group_id == "g1"
        ));
        assert!(matches!(parse_token("f:abc"), Some(Token::Face(hash)) if hash == "abc"));
        assert!(parse_token("p:").is_none());
        assert!(parse_token("g:d1").is_none());
        assert!(parse_token("random").is_none());
    }

    #[test]
    fn name_matching_folds_case_and_accents() {
        assert!(name_matches("Emma Stone", "emm"));
        assert!(name_matches("José", "jose"));
        assert!(!name_matches("Emma", "liam"));
    }

    #[test]
    fn face_hash_normalizer_accepts_optional_prefix() {
        assert_eq!(normalize_face_hash(" f:abc ").as_deref(), Some("abc"));
        assert_eq!(normalize_face_hash("abc").as_deref(), Some("abc"));
        assert!(normalize_face_hash("  ").is_none());
    }

    #[test]
    fn cover_thumb_urls_are_built_for_lazy_photos() {
        let lazy = cover_thumb_url("d1", "Trips/a.jpg", photos::THUMB_NONE);
        let full = cover_thumb_url("d1", "Trips/a.jpg", photos::THUMB_FULL);
        let preview = cover_thumb_url("d1", "Trips/a.jpg", photos::THUMB_PREVIEW);
        assert!(lazy.starts_with("/api/v1/photos/thumb?drive_id=d1&path=Trips/a.jpg"));
        assert!(!lazy.contains("q=preview"));
        assert_eq!(lazy, full);
        assert_eq!(preview, format!("{full}&q=preview"));
    }
}
