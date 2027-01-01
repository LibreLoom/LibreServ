use std::path::{Path as FsPath, PathBuf};

use axum::body::Body;
use axum::extract::{Extension, Path, Query, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post, put};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncSeekExt};
use tokio_util::io::ReaderStream;

use crate::AppState;
use crate::api::response::json_error;
use crate::photos::{self, ListFilter};

const THUMB_CACHE_CONTROL: &str = "private, max-age=3600, must-revalidate";
const PHOTOS_DOWNLOAD_ZIP_MAX: usize = 200;

type ApiError = (StatusCode, Json<Value>);
pub(crate) type DriveMounts = Vec<(String, PathBuf)>;

fn is_admin(user: &crate::auth::CurrentUser) -> bool {
    user.role == "admin"
}

/// The capabilities `user` holds on this album through the universal access
/// model: everything for admins and the owner, member rows otherwise.
fn album_caps(
    state: &AppState,
    user: &crate::auth::CurrentUser,
    home: &str,
    album: &photos::Album,
) -> crate::access::Caps {
    if is_admin(user) || album.owner_user_id == user.id {
        return crate::access::CAP_ALL;
    }
    let Ok(conn) = state.db.lock() else {
        return 0;
    };
    let Ok(rows) = crate::db::list_access_members_for_user(&conn, &user.id) else {
        return 0;
    };
    crate::access::member_caps_on_album(&rows, home, &album.id)
}

fn can_manage_album(user: &crate::auth::CurrentUser, album: &photos::Album) -> bool {
    is_admin(user) || album.owner_user_id == user.id
}

fn can_view_album(
    state: &AppState,
    user: &crate::auth::CurrentUser,
    home: &str,
    album: &photos::Album,
) -> bool {
    album_caps(state, user, home, album) & crate::access::CAP_VIEW != 0
}

fn can_contribute_album(
    state: &AppState,
    user: &crate::auth::CurrentUser,
    home: &str,
    album: &photos::Album,
) -> bool {
    album_caps(state, user, home, album) & crate::access::CAP_UPLOAD != 0
}

/// Viewable path prefixes per drive for Members. `None` means Admin
/// (unrestricted); a missing drive key denies every path on that drive.
fn path_grants_for_user(
    state: &AppState,
    user: &crate::auth::CurrentUser,
) -> Result<Option<std::collections::HashMap<String, Vec<String>>>, ApiError> {
    if is_admin(user) {
        return Ok(None);
    }
    let conn = state.db.lock().map_err(|_| {
        json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Luna's index is busy. Try again.",
        )
    })?;
    let rows = crate::db::list_access_members_for_user(&conn, &user.id).map_err(|_| {
        json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Luna couldn't check your folder access.",
        )
    })?;
    let mut map: std::collections::HashMap<String, Vec<String>> = std::collections::HashMap::new();
    for r in rows {
        if r.subject_kind == crate::access::KIND_PATH && r.caps & crate::access::CAP_VIEW != 0 {
            map.entry(r.drive_id).or_default().push(r.path);
        }
    }
    for drive in crate::db::list_drives(&conn).map_err(|_| {
        json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Luna couldn't check your folder access.",
        )
    })? {
        map.entry(drive.id.clone())
            .or_default()
            .extend(crate::auth::owned_private_paths(&conn, &user.id, &drive.id));
    }
    Ok(Some(map))
}

/// Path access, Admin, or album membership (for viewing shared album photos).
pub(crate) fn can_view_photos_path(
    state: &AppState,
    user: &crate::auth::CurrentUser,
    drive_id: &str,
    path: &str,
) -> Result<bool, ApiError> {
    let conn = state.db.lock().map_err(|_| {
        json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Luna's index is busy. Try again.",
        )
    })?;
    if crate::auth::has_cap(user, &conn, drive_id, path, crate::access::CAP_VIEW) {
        return Ok(true);
    }
    // Album members see items (and contribution folders) through the album
    // even without a filesystem grant — the album itself is the access.
    Ok(crate::access::path_visible_via_album(
        &conn,
        &user.id,
        drive_id,
        path,
        |home, album_id| {
            let Ok(Some(drive)) = crate::db::get_drive(&conn, home) else {
                return false;
            };
            if drive.mount_point.is_empty() {
                return false;
            }
            let root = PathBuf::from(&drive.mount_point);
            let Ok(Some(album)) = photos::get_album(&conn, home, album_id) else {
                return false;
            };
            // Album membership grants the album, not another person's
            // private photos. The ordinary path check above already lifted
            // the wall for this item's owner; a member reaching it only
            // through the album must still be stopped.
            if album_item_is_private(&conn, drive_id, path) {
                return false;
            }
            if !album_item_allowed(&conn, home, Some(&root), &album, drive_id, path) {
                return false;
            }
            // Items stored on a different drive than the album home can't
            // be checked against the home root — re-verify on the item's
            // own mount that no symlink component stands in for the bytes.
            if drive_id != home {
                let Ok(Some(item_drive)) = crate::db::get_drive(&conn, drive_id) else {
                    return false;
                };
                if item_drive.mount_point.is_empty()
                    || luna_core::path::resolve_child_nofollow(
                        FsPath::new(&item_drive.mount_point),
                        path,
                    )
                    .is_err()
                {
                    return false;
                }
            }
            true
        },
    ))
}

#[derive(Deserialize, Default)]
struct PhotosQuery {
    #[serde(default)]
    drive_id: Option<String>,
    limit: Option<u32>,
    offset: Option<u32>,
    #[serde(default)]
    q: Option<String>,
    from: Option<i64>,
    to: Option<i64>,
    #[serde(default)]
    favorites: Option<bool>,
    #[serde(default)]
    album_id: Option<String>,
    #[serde(default)]
    album_home: Option<String>,
    #[serde(default)]
    place: Option<String>,
    /// Comma-separated west,south,east,north bounds for map cluster selection.
    #[serde(default)]
    place_bbox: Option<String>,
    /// Restrict to `"image"` or `"video"`.
    #[serde(default)]
    kind: Option<String>,
    #[serde(default)]
    camera_make: Option<String>,
    #[serde(default)]
    camera_model: Option<String>,
    #[serde(default)]
    lens: Option<String>,
    iso_min: Option<u32>,
    iso_max: Option<u32>,
    focal_min: Option<f64>,
    focal_max: Option<f64>,
    /// `0` = flash off, `1` = flash on.
    flash: Option<i64>,
    #[serde(default)]
    orientation: Option<String>,
    #[serde(default)]
    has_gps: Option<bool>,
    #[serde(default)]
    format: Option<String>,
    hour_from: Option<u32>,
    hour_to: Option<u32>,
    min_megapixels: Option<f64>,
    min_duration: Option<u32>,
    max_duration: Option<u32>,
    #[serde(default)]
    undated: Option<bool>,
    /// `"none"` | `"any"` — album membership on the same drive DB only.
    #[serde(default)]
    album_membership: Option<String>,
    /// `MM-DD` match on the capture date — "on this day" across years. Pair
    /// with `to` to keep today's own photos out.
    #[serde(default)]
    month_day: Option<String>,
    /// Comma-separated person/group tokens; a photo must show every one.
    #[serde(default)]
    person: Option<String>,
    /// `1` / `true`: names, dates, places and filters only — no photo
    /// content, OCR text, or meaning matching (the fast pass while typing).
    #[serde(default)]
    quick: Option<String>,
}

fn parse_place_bbox(raw: &str) -> Option<[f64; 4]> {
    let parts: Vec<f64> = raw
        .split(',')
        .filter_map(|s| s.trim().parse().ok())
        .collect();
    if parts.len() != 4 {
        return None;
    }
    Some([parts[0], parts[1], parts[2], parts[3]])
}

#[derive(Deserialize)]
struct ThumbQuery {
    drive_id: String,
    path: String,
    /// `s`: the grid-sized variant (see `small_thumb`). Anything else, or
    /// none, is the regular 640 px thumbnail.
    #[serde(default)]
    size: Option<String>,
}

#[derive(Deserialize)]
struct FavoriteBody {
    drive_id: String,
    path: String,
}

#[derive(Deserialize)]
struct CreateAlbumBody {
    name: String,
    #[serde(default)]
    home_drive_id: Option<String>,
}

#[derive(Deserialize)]
struct PatchAlbumBody {
    #[serde(default)]
    name: Option<String>,
    /// Optional album cover path (relative to the cover drive).
    #[serde(default)]
    cover_path: Option<String>,
    /// Drive that holds `cover_path`. Defaults to the album home when omitted with cover_path.
    #[serde(default)]
    cover_drive_id: Option<String>,
}

#[derive(Deserialize)]
struct AlbumItemsBody {
    items: Vec<AlbumItemRef>,
}

#[derive(Deserialize)]
struct AlbumItemRef {
    drive_id: String,
    path: String,
}

#[derive(Deserialize)]
struct PhotosDownloadBody {
    items: Vec<AlbumItemRef>,
}

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/photos", get(timeline))
        .route("/api/v1/photos/places", get(places))
        .route("/api/v1/photos/cameras", get(cameras))
        .route("/api/v1/photos/filter-facets", get(filter_facets))
        .route("/api/v1/photos/duplicates", get(duplicates))
        .route("/api/v1/photos/thumb", get(thumb))
        .route("/api/v1/photos/preview", get(preview))
        .route("/api/v1/photos/download", post(download_zip))
        .route("/api/v1/photos/status", get(status))
        .route(
            "/api/v1/photos/favorites",
            put(put_favorite).delete(delete_favorite),
        )
        .route("/api/v1/photos/albums", get(list_albums).post(create_album))
        .route(
            "/api/v1/photos/albums/{home}/{id}",
            get(get_album).patch(patch_album).delete(delete_album),
        )
        .route("/api/v1/photos/albums/{home}/{id}/cover", get(cover))
        .route(
            "/api/v1/photos/albums/{home}/{id}/items",
            get(list_items).post(add_items).delete(remove_item),
        )
}

pub(crate) fn accessible_mounts(
    state: &AppState,
    user: &crate::auth::CurrentUser,
    only: Option<&str>,
) -> Result<DriveMounts, ApiError> {
    let conn = state.db.lock().map_err(|_| {
        json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Luna's index is busy. Try again.",
        )
    })?;
    let drives = crate::db::list_drives(&conn).map_err(|_| {
        json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Luna couldn't list your drives.",
        )
    })?;
    let mut out = Vec::new();
    for drive in drives {
        if let Some(id) = only
            && drive.id != id
        {
            continue;
        }
        if drive.state != "as_is" || drive.mount_point.is_empty() {
            continue;
        }
        if !crate::auth::has_drive_access(user, &conn, &drive.id) {
            continue;
        }
        out.push((drive.id, PathBuf::from(drive.mount_point)));
    }
    Ok(out)
}

fn writable_mounts(
    state: &AppState,
    user: &crate::auth::CurrentUser,
    only: Option<&str>,
) -> Result<DriveMounts, ApiError> {
    let conn = state.db.lock().map_err(|_| {
        json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Luna's index is busy. Try again.",
        )
    })?;
    let drives = crate::db::list_drives(&conn).map_err(|_| {
        json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Luna couldn't list your drives.",
        )
    })?;
    let mut out = Vec::new();
    for drive in drives {
        if let Some(id) = only
            && drive.id != id
        {
            continue;
        }
        if drive.state != "as_is" || drive.mount_point.is_empty() {
            continue;
        }
        if !crate::auth::has_write_on_drive(user, &conn, &drive.id) {
            continue;
        }
        out.push((drive.id, PathBuf::from(drive.mount_point)));
    }
    Ok(out)
}

pub(crate) fn all_mounted(state: &AppState) -> Result<DriveMounts, ApiError> {
    let conn = state.db.lock().map_err(|_| {
        json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Luna's index is busy. Try again.",
        )
    })?;
    let drives = crate::db::list_drives(&conn).map_err(|_| {
        json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Luna couldn't list your drives.",
        )
    })?;
    Ok(drives
        .into_iter()
        .filter(|d| d.state == "as_is" && !d.mount_point.is_empty())
        .map(|d| (d.id, PathBuf::from(d.mount_point)))
        .collect())
}

pub(crate) fn resolve_mount(
    state: &AppState,
    drive_id: &str,
) -> Result<PathBuf, (StatusCode, Json<Value>)> {
    let conn = state.db.lock().map_err(|_| {
        json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Luna's index is busy. Try again.",
        )
    })?;
    let drive = crate::db::get_drive(&conn, drive_id)
        .map_err(|_| {
            json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Luna couldn't open this drive.",
            )
        })?
        .ok_or_else(|| json_error(StatusCode::NOT_FOUND, "Luna can't find that drive."))?;
    if drive.mount_point.is_empty() {
        return Err(json_error(
            StatusCode::NOT_FOUND,
            "This drive isn't mounted.",
        ));
    }
    Ok(PathBuf::from(drive.mount_point))
}

/// Member-facing photo JSON: the guest-safe projection plus `drive_id` and
/// `path`, which the member UI needs to address media and diff album
/// selections. Anonymous album links serialize `Photo` directly (see
/// `api::access::public_items`) and never get these coordinates.
/// Is this photo a private item, or inside one?
fn photo_is_private(mounts: &[(String, PathBuf)], p: &photos::Photo) -> bool {
    mounts
        .iter()
        .find(|(id, _)| *id == p.drive_id)
        .is_some_and(|(_, root)| crate::private::boundary_for(root, &p.path).is_some())
}

fn member_photo_json(p: &photos::Photo, private: bool) -> Value {
    let mut v = serde_json::to_value(p).unwrap_or_else(|_| json!({}));
    if let Some(obj) = v.as_object_mut() {
        obj.insert("drive_id".into(), json!(p.drive_id));
        obj.insert("path".into(), json!(p.path));
        if private {
            obj.insert("private".into(), json!(true));
        }
    }
    v
}

fn resolve_person_groups(
    state: &AppState,
    raw: Option<&str>,
) -> Result<Vec<Vec<(String, String)>>, ApiError> {
    let Some(raw) = raw else {
        return Ok(Vec::new());
    };
    let mut tokens: Vec<String> = Vec::new();
    for part in raw.split(',') {
        let token = part.trim();
        if !token.is_empty() && !tokens.iter().any(|seen| seen == token) {
            tokens.push(token.to_string());
        }
    }
    if tokens.is_empty() {
        return Ok(Vec::new());
    }
    let busy = || {
        json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Luna's index is busy. Try again.",
        )
    };
    let failed = || {
        json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Luna couldn't load people filters.",
        )
    };
    let conn = state.db.lock().map_err(|_| busy())?;
    crate::photos::faces::ensure_house_schema(&conn).map_err(|_| failed())?;
    let mut out = Vec::new();
    for token in tokens {
        if let Some(person_id) = token.strip_prefix("p:") {
            let person_id = person_id.trim();
            if person_id.is_empty() {
                continue;
            }
            if crate::photos::faces::get_person(&conn, person_id)
                .map_err(|_| failed())?
                .is_none()
            {
                // A saved filter for a deleted person drops out quietly.
                continue;
            }
            let links =
                crate::photos::faces::person_links(&conn, person_id).map_err(|_| failed())?;
            let mut seen: std::collections::HashSet<(String, String)> =
                std::collections::HashSet::new();
            let pairs: Vec<(String, String)> = links
                .into_iter()
                .map(|link| (link.drive_id, link.group_id))
                .filter(|pair| seen.insert(pair.clone()))
                .collect();
            out.push(pairs);
        } else if let Some(rest) = token.strip_prefix("g:")
            && let Some((drive_id, group_id)) = rest.split_once(':')
        {
            let drive_id = drive_id.trim();
            let group_id = group_id.trim();
            if !drive_id.is_empty() && !group_id.is_empty() {
                out.push(vec![(drive_id.to_string(), group_id.to_string())]);
            }
        }
    }
    Ok(out)
}

fn list_filter(
    state: &AppState,
    query: &PhotosQuery,
    user: &crate::auth::CurrentUser,
) -> Result<ListFilter, ApiError> {
    let q = query.q.clone().filter(|s| !s.trim().is_empty());
    let person_groups = resolve_person_groups(state, query.person.as_deref())?;
    let q_person_groups = match q.as_deref() {
        Some(text) => crate::api::people::q_person_groups(state, user, text)?,
        None => Vec::new(),
    };
    Ok(ListFilter {
        q,
        from: query.from,
        to: query.to,
        favorites_user: if query.favorites.unwrap_or(false) {
            Some(user.id.clone())
        } else {
            None
        },
        album_id: query.album_id.clone(),
        album_home_drive: query.album_home.clone(),
        place: query.place.clone(),
        place_bbox: query.place_bbox.as_deref().and_then(parse_place_bbox),
        user_id: Some(user.id.clone()),
        kind: query
            .kind
            .as_deref()
            .map(str::trim)
            .filter(|s| *s == "image" || *s == "video")
            .map(str::to_string),
        camera_make: query.camera_make.clone().filter(|s| !s.trim().is_empty()),
        camera_model: query.camera_model.clone().filter(|s| !s.trim().is_empty()),
        lens: query.lens.clone().filter(|s| !s.trim().is_empty()),
        iso_min: query.iso_min,
        iso_max: query.iso_max,
        focal_min: query.focal_min,
        focal_max: query.focal_max,
        flash: query.flash.filter(|v| *v == 0 || *v == 1),
        orientation: query
            .orientation
            .as_deref()
            .map(str::trim)
            .map(str::to_ascii_lowercase)
            .filter(|s| s == "landscape" || s == "portrait" || s == "square"),
        has_gps: query.has_gps,
        format: query.format.clone().filter(|s| !s.trim().is_empty()),
        hour_from: query.hour_from.filter(|h| *h <= 23),
        hour_to: query.hour_to.filter(|h| *h <= 23),
        min_megapixels: query.min_megapixels.filter(|v| *v > 0.0),
        min_duration: query.min_duration,
        max_duration: query.max_duration,
        undated: query.undated,
        album_membership: query
            .album_membership
            .as_deref()
            .map(str::trim)
            .map(str::to_ascii_lowercase)
            .filter(|s| s == "none" || s == "any"),
        month_day: query.month_day.clone().filter(|s| !s.trim().is_empty()),
        person_groups,
        q_person_groups,
        quick: matches!(
            query.quick.as_deref().map(str::trim),
            Some("1" | "true" | "TRUE" | "True")
        ),
    })
}

async fn timeline(
    State(state): State<AppState>,
    Extension(user): Extension<crate::auth::CurrentUser>,
    Query(query): Query<PhotosQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let album_id = query
        .album_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let album_home = query
        .album_home
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());

    // Album view needs both ids before we widen mounts or skip folder grants.
    // A lone album_id used to mount every drive and skip can_access — refuse that.
    let viewing_album = match (album_id, album_home) {
        (None, None) => false,
        (Some(album_id), Some(home)) => {
            let conn = state.db.lock().map_err(|_| {
                json_error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "Luna's index is busy. Try again.",
                )
            })?;
            let album = photos::get_album(&conn, home, album_id)
                .map_err(|_| {
                    json_error(
                        StatusCode::INTERNAL_SERVER_ERROR,
                        "Luna couldn't open that album.",
                    )
                })?
                .ok_or_else(|| json_error(StatusCode::NOT_FOUND, "Luna can't find that album."))?;
            drop(conn);
            if !can_view_album(&state, &user, home, &album) {
                return Err(json_error(
                    StatusCode::FORBIDDEN,
                    "You don't have permission to view this album.",
                ));
            }
            true
        }
        _ => {
            return Err(json_error(
                StatusCode::BAD_REQUEST,
                "To open an album, Luna needs both the album and which drive keeps it.",
            ));
        }
    };

    if let Some(drive_id) = query.drive_id.as_deref() {
        // Album view authorizes via album membership above; library still needs a drive grant.
        if !viewing_album {
            let conn = state.db.lock().map_err(|_| {
                json_error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "Luna's index is busy. Try again.",
                )
            })?;
            if !crate::auth::has_drive_access(&user, &conn, drive_id) {
                return Err(json_error(
                    StatusCode::FORBIDDEN,
                    "You don't have permission to view this drive.",
                ));
            }
        }
    }
    // Album view: include every mounted drive so Members can see album items
    // without a folder grant. Library view stays grant-scoped.
    let mounts = if viewing_album {
        all_mounted(&state)?
    } else {
        accessible_mounts(&state, &user, None)?
    };
    let limit = query.limit.unwrap_or(80).clamp(1, 500);
    let offset = query.offset.unwrap_or(0);
    let filter = list_filter(&state, &query, &user)?;
    let drive_filter = query.drive_id.clone();

    // Reading every drive's photo index and the per-photo access checks are
    // disk and lock work: off the async workers.
    crate::api::files::blocking(move || {
        timeline_page(
            &state,
            &user,
            &mounts,
            drive_filter.as_deref(),
            &filter,
            viewing_album,
            limit,
            offset,
        )
    })
    .await
}

#[allow(clippy::too_many_arguments)]
fn timeline_page(
    state: &AppState,
    user: &crate::auth::CurrentUser,
    mounts: &[(String, PathBuf)],
    drive_filter: Option<&str>,
    filter: &ListFilter,
    viewing_album: bool,
    limit: u32,
    offset: u32,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    // Load album data from the central DB once, then release the lock before
    // opening any drive microdb.
    let album_query = {
        let conn = state.db.lock().map_err(|_| {
            json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Luna's index is busy. Try again.",
            )
        })?;
        photos::load_album_query(&conn, filter).map_err(|_| {
            json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Luna couldn't open Photos.",
            )
        })?
    };
    // Keep fetching until we fill `limit` ACL-visible items or run out of pages.
    let mut items = Vec::new();
    let mut has_more = false;
    let mut next_offset = offset;
    let mut cur = offset;
    for _ in 0..5 {
        let page =
            photos::list_photos_with_albums(mounts, drive_filter, filter, limit, cur, &album_query)
                .map_err(|_| {
                    json_error(
                        StatusCode::INTERNAL_SERVER_ERROR,
                        "Luna couldn't open Photos.",
                    )
                })?;
        let conn = state.db.lock().map_err(|_| {
            json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Luna's index is busy. Try again.",
            )
        })?;
        // One drive row and grant-row read per drive, not per photo.
        let ctxs: std::collections::HashMap<&str, crate::auth::InspectCtx<'_>> = if viewing_album {
            Default::default()
        } else {
            mounts
                .iter()
                .map(|(id, _)| {
                    (
                        id.as_str(),
                        crate::auth::InspectCtx::new(user, &conn, id.as_str()),
                    )
                })
                .collect()
        };
        items.extend(page.items.into_iter().filter(|photo| {
            if viewing_album {
                return true;
            }
            let caps = match ctxs.get(photo.drive_id.as_str()) {
                Some(ctx) => crate::auth::caps_on_path_in(user, &conn, ctx, &photo.path),
                None => crate::auth::caps_on_path(user, &conn, &photo.drive_id, &photo.path),
            };
            caps & crate::access::CAP_VIEW == crate::access::CAP_VIEW
        }));
        drop(ctxs);
        drop(conn);
        next_offset = page.next_offset;
        has_more = page.has_more;
        if items.len() as u32 >= limit || !page.has_more {
            break;
        }
        cur = page.next_offset;
    }
    if items.len() as u32 > limit {
        items.truncate(limit as usize);
        has_more = true;
    }
    let search_active = filter.q.as_deref().is_some_and(|q| !q.trim().is_empty());
    let roots: std::collections::HashMap<&str, &PathBuf> = mounts
        .iter()
        .map(|(id, root)| (id.as_str(), root))
        .collect();
    let mut drive_dbs: std::collections::HashMap<
        String,
        Option<crate::drives::drive_db::DriveConn>,
    > = std::collections::HashMap::new();
    let items_json: Vec<Value> = items
        .iter()
        .map(|p| {
            let mut v = member_photo_json(p, photo_is_private(mounts, p));
            if search_active
                && let Some(m) = &p.search_match
                && let Some(obj) = v.as_object_mut()
            {
                obj.insert("match".into(), json!(m.kind.as_str()));
                // Snippets read the drive's text only now, after the access
                // check above kept only photos the caller may view.
                if let Some(snippet) = photo_match_snippet(&mut drive_dbs, &roots, p, m) {
                    obj.insert("snippet".into(), json!(snippet));
                }
            }
            v
        })
        .collect();
    Ok(Json(json!({
        "items": items_json,
        "next_offset": next_offset,
        "has_more": has_more,
        "search": {
            "quick": filter.quick,
            "ranked": photos::query_is_ranked(filter.q.as_deref()),
        },
    })))
}

/// A short, access-checked snippet for an OCR or meaning match. The caller
/// has already checked the photo is visible.
fn photo_match_snippet(
    drive_dbs: &mut std::collections::HashMap<String, Option<crate::drives::drive_db::DriveConn>>,
    roots: &std::collections::HashMap<&str, &PathBuf>,
    photo: &photos::Photo,
    m: &photos::PhotoSearchMatch,
) -> Option<Vec<Value>> {
    let doc = m.doc?;
    let root = roots.get(photo.drive_id.as_str())?;
    let db = drive_dbs
        .entry(photo.drive_id.clone())
        .or_insert_with(|| photos::open_drive_db(root).ok())
        .as_ref()?;
    let parts = match m.kind {
        photos::PhotoMatchKind::Meaning => m
            .passage
            .and_then(|passage| crate::files::content::meaning::passage_snippet(db, doc, passage))
            .map(|text| vec![(text, false)]),
        photos::PhotoMatchKind::Content => m
            .snippet_expr
            .as_deref()
            .and_then(|expr| crate::files::content::query::snippet(db, doc, expr)),
        _ => return None,
    }?;
    Some(
        parts
            .into_iter()
            .map(|(text, hit)| json!({ "text": text, "hit": hit }))
            .collect(),
    )
}

async fn places(
    State(state): State<AppState>,
    Extension(user): Extension<crate::auth::CurrentUser>,
    Query(query): Query<PhotosQuery>,
) -> Result<Json<Vec<photos::PlaceMarker>>, (StatusCode, Json<Value>)> {
    // Reads every drive's photo index: off the async workers.
    crate::api::files::blocking(move || places_sync(&state, &user, &query)).await
}

fn places_sync(
    state: &AppState,
    user: &crate::auth::CurrentUser,
    query: &PhotosQuery,
) -> Result<Json<Vec<photos::PlaceMarker>>, (StatusCode, Json<Value>)> {
    let mounts = accessible_mounts(state, user, None)?;
    let filter = list_filter(state, query, user)?;
    let markers = if filter == list_filter(state, &PhotosQuery::default(), user)? {
        photos::list_place_markers(&mounts)
    } else {
        // Same filters as the photo list, so the map shows what the list would.
        let filter = photos::ListFilter {
            has_gps: Some(true),
            ..filter
        };
        let conn = state.db.lock().map_err(|_| {
            json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Luna's index is busy. Try again.",
            )
        })?;
        let albums = photos::load_album_query(&conn, &filter).map_err(|_| {
            json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Luna couldn't open Places.",
            )
        })?;
        drop(conn);
        photos::list_photos_with_albums(&mounts, None, &filter, u32::MAX, 0, &albums).map(|page| {
            page.items
                .into_iter()
                .filter_map(|p| {
                    Some(photos::PlaceMarker {
                        key: photos::place_key(p.lat?, p.lon?),
                        id: format!("{}:{}", p.drive_id, p.path),
                        label: p
                            .place_label
                            .unwrap_or_else(|| "Photos from this place".into()),
                        lat: p.lat?,
                        lon: p.lon?,
                        cover_thumb: p.thumb,
                    })
                })
                .collect()
        })
    }
    .map_err(|_| {
        json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Luna couldn't open Places.",
        )
    })?;
    let conn = state.db.lock().map_err(|_| {
        json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Luna's index is busy. Try again.",
        )
    })?;
    // One drive row and grant-row read per drive, not per marker.
    let ctxs: std::collections::HashMap<&str, crate::auth::InspectCtx<'_>> = mounts
        .iter()
        .map(|(id, _)| {
            (
                id.as_str(),
                crate::auth::InspectCtx::new(user, &conn, id.as_str()),
            )
        })
        .collect();
    let markers = markers
        .into_iter()
        .filter(|m| {
            // marker.id is "{drive_id}:{path}"
            let Some((drive_id, path)) = m.id.split_once(':') else {
                return false;
            };
            let caps = match ctxs.get(drive_id) {
                Some(ctx) => crate::auth::caps_on_path_in(user, &conn, ctx, path),
                None => crate::auth::caps_on_path(user, &conn, drive_id, path),
            };
            caps & crate::access::CAP_VIEW == crate::access::CAP_VIEW
        })
        .collect::<Vec<_>>();
    drop(ctxs);
    Ok(Json(markers))
}

async fn cameras(
    State(state): State<AppState>,
    Extension(user): Extension<crate::auth::CurrentUser>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    // Reads every drive's photo index: off the async workers.
    crate::api::files::blocking(move || {
        let mounts = accessible_mounts(&state, &user, None)?;
        let grants = path_grants_for_user(&state, &user)?;
        let visible = |drive: &str, path: &str| {
            state.db.lock().is_ok_and(|conn| {
                crate::auth::has_cap(&user, &conn, drive, path, crate::access::CAP_VIEW)
            })
        };
        let cameras = photos::list_cameras(&mounts, grants.as_ref(), &visible).map_err(|_| {
            json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Luna couldn't list cameras.",
            )
        })?;
        Ok(Json(json!({ "cameras": cameras })))
    })
    .await
}

async fn filter_facets(
    State(state): State<AppState>,
    Extension(user): Extension<crate::auth::CurrentUser>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let mounts = accessible_mounts(&state, &user, None)?;
    let grants = path_grants_for_user(&state, &user)?;
    let visible = |drive: &str, path: &str| {
        state.db.lock().is_ok_and(|conn| {
            crate::auth::has_cap(&user, &conn, drive, path, crate::access::CAP_VIEW)
        })
    };
    let facets = photos::list_filter_facets(&mounts, grants.as_ref(), &visible).map_err(|_| {
        json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Luna couldn't load photo filters.",
        )
    })?;
    let people = crate::api::people::visible_people_for_filter(&state, &user, &mounts)?;
    let mut value = serde_json::to_value(&facets).map_err(|_| {
        json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Luna couldn't load photo filters.",
        )
    })?;
    if let Some(obj) = value.as_object_mut() {
        obj.insert("people".into(), json!(people));
    }
    Ok(Json(value))
}

#[derive(Deserialize)]
struct DuplicatesQuery {
    limit: Option<u32>,
}

/// Possible duplicates: same file name + byte size across accessible drives.
async fn duplicates(
    State(state): State<AppState>,
    Extension(user): Extension<crate::auth::CurrentUser>,
    Query(query): Query<DuplicatesQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let mounts = accessible_mounts(&state, &user, None)?;
    let limit = query.limit.unwrap_or(50).clamp(1, 200);
    let mut groups = photos::list_duplicates(&mounts, limit).map_err(|_| {
        json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Luna couldn't look for duplicate photos.",
        )
    })?;
    // Drop items the user cannot access.
    let conn = state.db.lock().map_err(|_| {
        json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Luna's index is busy. Try again.",
        )
    })?;
    for group in &mut groups {
        group.items.retain(|p| {
            crate::auth::has_cap(&user, &conn, &p.drive_id, &p.path, crate::access::CAP_VIEW)
        });
    }
    groups.retain(|g| g.items.len() > 1);
    let groups_json: Vec<Value> = groups
        .iter()
        .map(|g| {
            json!({
                "key": g.key,
                "size": g.size,
                "name": g.name,
                "items": g
                    .items
                    .iter()
                    .map(|p| member_photo_json(p, photo_is_private(&mounts, p)))
                    .collect::<Vec<_>>(),
            })
        })
        .collect();
    Ok(Json(json!({ "groups": groups_json })))
}

async fn status(
    State(state): State<AppState>,
    Extension(user): Extension<crate::auth::CurrentUser>,
) -> Json<Value> {
    let st = state.photos.status();
    let mut drive_label: Option<String> = None;
    let mut drive_id = st.drive_id.clone();
    if let Ok(conn) = state.db.lock()
        && let Some(id) = drive_id.as_deref()
        && let Ok(Some(row)) = crate::db::get_drive(&conn, id)
    {
        // Only expose a drive the caller can see.
        if crate::auth::has_drive_access(&user, &conn, id) {
            drive_label = Some(row.label);
        } else {
            drive_id = None;
        }
    }
    // Only send drive issues the caller can see and act on; the web chip
    // resolves the label from its own drives list and offers Rescan.
    let issues: Vec<serde_json::Value> = state
        .db
        .lock()
        .map(|conn| {
            st.issues
                .iter()
                .filter(|issue| {
                    crate::db::get_drive(&conn, &issue.drive_id)
                        .ok()
                        .flatten()
                        .is_some_and(|_| crate::auth::has_drive_access(&user, &conn, &issue.drive_id))
                })
                .map(|issue| serde_json::json!({
                    "kind": match issue.kind {
                        crate::files::search_indexer::IndexIssueKind::DriveRead => "drive_read",
                        crate::files::search_indexer::IndexIssueKind::PhotosUpdate => "photos_update",
                    },
                    "drive_id": issue.drive_id,
                }))
                .collect()
        })
        .unwrap_or_default();
    // `found_count` is the whole-index photo total — global regardless of
    // which paths the caller may see. Members only get the progress fields;
    // a raw count of everyone else's photos is not theirs to know.
    let found_count = if is_admin(&user) {
        serde_json::json!(st.found_count)
    } else {
        serde_json::Value::Null
    };
    // Searching photos by what they show (and by the text in them) needs a
    // second pass after photos are found. Members get the yes/no; a raw
    // count says how big everyone's drives are, so it is for Admins.
    let content = state.search_index.content_status();
    let shows_left = state
        .db
        .lock()
        .map(|conn| crate::files::content::photos::pending_count(&conn))
        .unwrap_or(0);
    let admin = is_admin(&user);
    let (people_reading, people_left) = {
        let enabled_and_ok = state
            .db
            .lock()
            .map(|conn| {
                (
                    crate::photos::faces::enabled_in_db(&conn),
                    crate::photos::faces::memory_supports_scan(),
                )
            })
            .unwrap_or((false, false));
        if enabled_and_ok.0 && enabled_and_ok.1 && crate::files::content::face_worker::installed() {
            let drives: Vec<PathBuf> = state
                .db
                .lock()
                .map(|conn| {
                    crate::db::list_drives(&conn)
                        .unwrap_or_default()
                        .into_iter()
                        .filter(|d| d.state == "as_is" && !d.mount_point.is_empty())
                        .map(|d| PathBuf::from(d.mount_point))
                        .collect()
                })
                .unwrap_or_default();
            let mut total: u64 = 0;
            for root in drives {
                if let Ok(conn) = photos::open_drive_db(&root)
                    && let Ok(left) = crate::photos::faces::pending_count(&conn)
                {
                    total = total.saturating_add(left);
                }
            }
            let reading = total > 0;
            (reading, if admin { Some(total) } else { None })
        } else {
            (false, None)
        }
    };
    Json(json!({
        "scanning": st.scanning,
        "pending": st.pending,
        "busy": st.busy,
        "search_reading": shows_left > 0 || content.reading,
        "photos_unread": if admin { Some(shows_left) } else { None },
        "files_unread": if admin { Some(content.files_left) } else { None },
        "people_reading": people_reading,
        "people_left": people_left,
        "phase": st.phase,
        "drive_id": drive_id,
        "drive_label": drive_label,
        "found_count": found_count,
        "issues": issues,
    }))
}

async fn thumb(
    State(state): State<AppState>,
    Extension(user): Extension<crate::auth::CurrentUser>,
    Query(query): Query<ThumbQuery>,
    headers: axum::http::HeaderMap,
) -> Result<Response, (StatusCode, Json<Value>)> {
    if !can_view_photos_path(&state, &user, &query.drive_id, &query.path)? {
        return Err(json_error(
            StatusCode::FORBIDDEN,
            "You don't have permission to view this.",
        ));
    }
    let small = query.size.as_deref() == Some("s");
    if !small && let Some(cached) = state.ram_cache.get_thumb(&query.drive_id, &query.path) {
        return serve_thumb_bytes(cached.bytes, "image/jpeg", cached.etag, &headers);
    }
    let root = resolve_mount(&state, &query.drive_id)?;
    let Some(thumb_path) = photos::thumb_path(&root, &query.drive_id, &query.path) else {
        return Err(json_error(
            StatusCode::NOT_FOUND,
            "Luna couldn't find that photo.",
        ));
    };
    if !thumb_path.exists() {
        // One builder per photo at a time: a grid of the same tile (or the
        // big and small variants at once) waits here and then finds the file.
        let flight = thumb_flight(format!("{}\0{}", query.drive_id, query.path));
        let _flight_guard = flight.lock_owned().await;
        if !thumb_path.exists() {
            // A full-size decode can take tens of MiB; a screen of missing
            // thumbnails must not run one per blocking thread at once.
            let permit = thumb_build_slot().await;
            let (drive_id, path) = (query.drive_id.clone(), query.path.clone());
            let root2 = root.clone();
            tokio::task::spawn_blocking(move || -> Result<(), ()> {
                // Held until the decode ends, even if the client went away.
                let _permit = permit;
                let dest = photos::thumb_path(&root2, &drive_id, &path).ok_or(())?;
                // Another route may have built it while this one waited.
                if dest.exists() {
                    let _ = photos::record_thumb(&root2, &path, 0, 0, photos::THUMB_FULL);
                    return Ok(());
                }
                let (width, height) = if let Some((_, inner)) =
                    crate::files::mailbak_virtual_at(&root2, &path)
                {
                    if inner.is_empty() {
                        return Err(());
                    }
                    crate::photos::photos_indexer::build_attachment_thumb(&root2, &drive_id, &path)
                        .map_err(|_| ())?
                } else {
                    let src =
                        luna_core::path::resolve_child_nofollow(&root2, &path).map_err(|_| ())?;
                    let kind = if photos::is_video(&src) {
                        "video"
                    } else {
                        "image"
                    };
                    let (w, h, _) = photos::ensure_thumb(&src, &dest, kind).map_err(|_| ())?;
                    (w, h)
                };
                if dest.exists() {
                    let _ = photos::record_thumb(&root2, &path, width, height, photos::THUMB_FULL);
                    crate::drives::ram_cache::thumb_replaced(&drive_id, &path);
                }
                Ok(())
            })
            .await
            .map_err(|_| {
                json_error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "Luna couldn't build the thumbnail.",
                )
            })?
            .map_err(|_| {
                json_error(
                    StatusCode::NOT_FOUND,
                    "Luna couldn't make a thumbnail for this file.",
                )
            })?;
        }
    }
    if small && let Some(resp) = small_thumb::serve_if_built(thumb_path.clone(), &headers).await? {
        return Ok(resp);
    }
    let mut resp =
        serve_thumb_file(&state, &query.drive_id, &query.path, thumb_path, &headers).await?;
    if small {
        small_thumb::mark_stand_in(&mut resp);
    }
    Ok(resp)
}

async fn serve_thumb_file(
    state: &AppState,
    drive_id: &str,
    rel: &str,
    path: PathBuf,
    headers: &axum::http::HeaderMap,
) -> Result<Response, (StatusCode, Json<Value>)> {
    // Verified open: the thumb path was resolved by `thumb_path` — this
    // guards against the leaf being swapped for a symlink in between.
    // The open + read runs off the async workers: with a small worker pool
    // a slow USB read must never park request handling.
    //
    // The ETag comes from `metadata()`, so a matching `If-None-Match` is
    // answered without reading the file. `THUMB_CACHE_CONTROL` is
    // `must-revalidate`, so that revalidation is the normal case.
    let if_none_match = headers
        .get(header::IF_NONE_MATCH)
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned);
    let fetched = tokio::task::spawn_blocking(move || {
        let mut file = open_checked(&path)
            .map_err(|_| json_error(StatusCode::NOT_FOUND, "This thumbnail isn't ready yet."))?;
        let meta = file
            .metadata()
            .map_err(|_| json_error(StatusCode::NOT_FOUND, "This thumbnail isn't ready yet."))?;
        let mtime_secs = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_secs())
            .unwrap_or(0);
        let etag = crate::drives::ram_cache::thumb_etag_header(meta.len(), mtime_secs);
        let not_modified = if_none_match
            .as_deref()
            .is_some_and(|v| v.split(',').any(|c| etag == c.trim()));
        if not_modified {
            return Ok::<_, (StatusCode, Json<Value>)>(ThumbFetch::NotModified(etag));
        }
        let mut bytes = Vec::with_capacity(meta.len().min(1024 * 1024) as usize);
        std::io::Read::read_to_end(&mut file, &mut bytes)
            .map_err(|_| json_error(StatusCode::NOT_FOUND, "This thumbnail isn't ready yet."))?;
        Ok(ThumbFetch::Bytes(crate::drives::ram_cache::ThumbBytes {
            bytes: bytes.into_boxed_slice().into(),
            etag,
        }))
    })
    .await
    .map_err(|_| {
        json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Luna couldn't read the thumbnail.",
        )
    })??;
    let entry = match fetched {
        ThumbFetch::NotModified(etag) => return Ok(not_modified_response(etag)),
        ThumbFetch::Bytes(entry) => entry,
    };
    // Move the file buffer into Bytes. Clones for the response and cache
    // share the allocation and the already-validated ETag.
    state
        .ram_cache
        .put_thumb_bytes(drive_id, rel, entry.clone());
    serve_thumb_bytes(entry.bytes, "image/jpeg", entry.etag, headers)
}

/// What the blocking read produced: the bytes to serve, or just the
/// validator when `If-None-Match` already matched.
enum ThumbFetch {
    NotModified(axum::http::HeaderValue),
    Bytes(crate::drives::ram_cache::ThumbBytes),
}

fn not_modified_response(etag: axum::http::HeaderValue) -> Response {
    Response::builder()
        .status(StatusCode::NOT_MODIFIED)
        .header(axum::http::header::ETAG, etag)
        .header(axum::http::header::CACHE_CONTROL, THUMB_CACHE_CONTROL)
        .body(axum::body::Body::empty())
        .unwrap()
        .into_response()
}

/// Per-photo single-flight lock for on-demand thumbnail builds. Entries only
/// live while a build is in progress or waiting: a dead weak reference is
/// dropped as soon as any other build asks for its lock.
fn thumb_flight(key: String) -> std::sync::Arc<tokio::sync::Mutex<()>> {
    type Flights = std::sync::Mutex<
        std::collections::HashMap<String, std::sync::Weak<tokio::sync::Mutex<()>>>,
    >;
    static FLIGHTS: std::sync::OnceLock<Flights> = std::sync::OnceLock::new();
    let mut map = FLIGHTS
        .get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()))
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    map.retain(|_, weak| weak.strong_count() > 0);
    if let Some(lock) = map.get(&key).and_then(std::sync::Weak::upgrade) {
        return lock;
    }
    let lock = std::sync::Arc::new(tokio::sync::Mutex::new(()));
    map.insert(key, std::sync::Arc::downgrade(&lock));
    lock
}

/// One slot per on-demand thumbnail build, two at most: sized like the HEIF
/// limit (one when under 1 GiB is free), so decodes on a 2 GiB box never
/// stack up to the blocking-pool size.
async fn thumb_build_slot() -> tokio::sync::OwnedSemaphorePermit {
    static SLOTS: std::sync::OnceLock<std::sync::Arc<tokio::sync::Semaphore>> =
        std::sync::OnceLock::new();
    let slots = SLOTS
        .get_or_init(|| std::sync::Arc::new(tokio::sync::Semaphore::new(2)))
        .clone();
    let want = if crate::budget::limits().heif_concurrency <= 1 {
        2
    } else {
        1
    };
    slots
        .acquire_many_owned(want)
        .await
        .expect("thumbnail semaphore is never closed")
}

fn serve_thumb_bytes(
    bytes: bytes::Bytes,
    content_type: &'static str,
    etag: axum::http::HeaderValue,
    headers: &axum::http::HeaderMap,
) -> Result<Response, (StatusCode, Json<Value>)> {
    if let Some(if_none_match) = headers
        .get(axum::http::header::IF_NONE_MATCH)
        .and_then(|v| v.to_str().ok())
        && if_none_match.split(',').any(|c| etag == c.trim())
    {
        return Ok(not_modified_response(etag));
    }
    Ok(Response::builder()
        .status(StatusCode::OK)
        .header(axum::http::header::CONTENT_TYPE, content_type)
        .header(axum::http::header::CONTENT_LENGTH, bytes.len().to_string())
        .header(axum::http::header::X_CONTENT_TYPE_OPTIONS, "nosniff")
        .header(axum::http::header::CACHE_CONTROL, THUMB_CACHE_CONTROL)
        .header(axum::http::header::ETAG, etag)
        // Shares the RAM cache's buffer instead of copying it per request.
        .body(axum::body::Body::from(bytes))
        .unwrap()
        .into_response())
}

pub(crate) async fn serve_thumb(path: PathBuf) -> Result<Response, (StatusCode, Json<Value>)> {
    // Public album thumbs still use the on-disk path; validators without RAM.
    // Open is verified so a swapped-in symlink can't point the stream at a
    // different file.
    let file = open_checked(&path)
        .map_err(|_| json_error(StatusCode::NOT_FOUND, "This thumbnail isn't ready yet."))?;
    let meta = file
        .metadata()
        .map_err(|_| json_error(StatusCode::NOT_FOUND, "This thumbnail isn't ready yet."))?;
    let mtime_secs = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let etag = crate::drives::ram_cache::thumb_etag(meta.len(), mtime_secs);
    let stream = tokio_util::io::ReaderStream::new(tokio::fs::File::from_std(file));
    Ok(Response::builder()
        .status(StatusCode::OK)
        .header(axum::http::header::CONTENT_TYPE, "image/jpeg")
        .header(axum::http::header::CONTENT_LENGTH, meta.len().to_string())
        .header(axum::http::header::X_CONTENT_TYPE_OPTIONS, "nosniff")
        .header(axum::http::header::CACHE_CONTROL, THUMB_CACHE_CONTROL)
        .header(axum::http::header::ETAG, etag)
        .body(axum::body::Body::from_stream(stream))
        .unwrap()
        .into_response())
}

/// `resolve_child` only pins the target under the drive root — a symlink
/// inside the contribution folder would still satisfy the lexical prefix
/// check while pointing anywhere on the drive, and a symlinked contribution
/// folder itself would alias a whole other directory into the album. The
/// contrib path Luna allocated is real directories all the way down, so any
/// symlink component means tampering: refuse it.
fn contrib_stays_inside(root: &FsPath, contrib_rel: &str, rel: &str) -> bool {
    let Ok(contrib) = luna_core::path::resolve_child_nofollow(root, contrib_rel) else {
        return false;
    };
    let Ok(target) = luna_core::path::resolve_child_nofollow(root, rel) else {
        return false;
    };
    target.starts_with(&contrib)
}

/// A private item never reaches an album view — public link or signed-in
/// member — even for its owner or an Admin. Albums are shared surfaces, so
/// lifting the private wall here would defeat the boundary that ordinary file
/// paths enforce. An unreadable registry fails closed.
pub(crate) fn album_item_is_private(
    conn: &rusqlite::Connection,
    drive_id: &str,
    path: &str,
) -> bool {
    let Ok(Some(drive)) = crate::db::get_drive(conn, drive_id) else {
        return true;
    };
    if drive.mount_point.is_empty() {
        return true;
    }
    let root = FsPath::new(&drive.mount_point);
    let real = crate::files::real_rel(root, path);
    match crate::private::wall_for(root, &real) {
        crate::private::Wall::Clear => false,
        crate::private::Wall::Unknown => true,
        crate::private::Wall::At(b) => crate::private::owner_known(conn, &b.owner),
    }
}

/// Guest may see this file when it is in album_items or under the contrib folder.
pub(crate) fn album_item_allowed(
    central: &rusqlite::Connection,
    home: &str,
    root: Option<&FsPath>,
    album: &photos::Album,
    drive_id: &str,
    path: &str,
) -> bool {
    // Albums only ever serve media. Gating here (not just at add time) means
    // a non-media row already in album_items — or a file planted in the
    // contribution folder off-Luna — can never reach the inline preview and
    // media routes, where `text/html` on this origin would be stored XSS.
    if !photos::is_media(FsPath::new(path)) {
        return false;
    }
    // Luna's own namespace — thumbs, trash, the microdb, temp
    // parts — is never album content, not as a stored row and not through a
    // lexical contrib-path match.
    if crate::files::is_internal_temp(path) {
        return false;
    }
    let in_album = {
        let n: i64 = central
            .query_row(
                "SELECT COUNT(*) FROM album_items WHERE album_id = ?1 AND drive_id = ?2 AND path = ?3",
                rusqlite::params![album.id, drive_id, path],
                |row| row.get(0),
            )
            .unwrap_or(0);
        n > 0
    };
    let item_ok = in_album && {
        // The stored row is only servable when the lexical path really is
        // the file: a symlinked component anywhere in it aliases bytes Luna
        // never indexed (a path outside the drive). Home
        // items are verified here; items on other mounts are re-checked by
        // the serving paths themselves. An unmounted home drive cannot verify
        // its own items, so they stay hidden while other drives' items load.
        match (drive_id != home, root) {
            (true, _) => true,
            (false, Some(root)) => luna_core::path::resolve_child_nofollow(root, path).is_ok(),
            (false, None) => false,
        }
    };
    let under_contrib = match root {
        Some(root) => {
            !album.contrib_path.is_empty()
                && drive_id == home
                && (path == album.contrib_path
                    || path.starts_with(&format!("{}/", album.contrib_path)))
                && contrib_stays_inside(root, &album.contrib_path, path)
                && contrib_file_is_media(root, path)
        }
        None => false,
    };
    item_ok || under_contrib
}

/// Contribution uploads are verified on magic bytes, not just the name — an
/// HTML file renamed `party.jpg` must never be servable to album guests.
fn contrib_file_is_media(root: &FsPath, rel: &str) -> bool {
    let Ok(abs) = luna_core::path::resolve_child_nofollow(root, rel) else {
        return false;
    };
    photos::sniff_media_file(&abs)
}

/// Is `abs` — an already-canonicalized path — inside a namespace Luna owns?
/// Thumbs, trash, the microdb and temp parts all live under
/// `.luna-*`/`*.part`-style names. Generated thumbnails under `*-thumbs`
/// are the exception: media routes legitimately stream those.
fn is_protected_target(abs: &FsPath) -> bool {
    use crate::files::is_internal_temp;
    for comp in abs.components() {
        let name = comp.as_os_str().to_string_lossy();
        if is_internal_temp(&name) && !name.ends_with("-thumbs") {
            return true;
        }
    }
    false
}

/// Open `abs` for reading without following a last-minute symlink swap, and
/// prove via `/proc/self/fd` that the descriptor is the canonical path the
/// caller resolved — the check-then-open race guard used for every photos
/// file read.
fn open_checked(abs: &FsPath) -> std::io::Result<std::fs::File> {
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

/// Browser-safe media path: HEIC, TIFF and RAW -> JPEG preview; everything else -> original.
pub(crate) async fn resolve_browser_safe_file(
    mount: &FsPath,
    drive_id: &str,
    rel: &str,
) -> Result<(PathBuf, String, String), ApiError> {
    // Nofollow all the way down: the file served must be the file the path
    // names, not whatever a planted symlink aliases (a path
    // outside the drive). The media type is then read from the resolved
    // name below.
    let src = luna_core::path::resolve_child_nofollow(mount, rel)
        .map_err(|_| json_error(StatusCode::NOT_FOUND, "Luna couldn't find that photo."))?;
    let original_name = crate::files::leaf_of(&src).unwrap_or_else(|| "photo".into());
    if photos::needs_browser_preview(&src) {
        let thumb = photos::thumb_path(mount, drive_id, rel)
            .ok_or_else(|| json_error(StatusCode::NOT_FOUND, "Luna couldn't find that photo."))?;
        let src2 = src.clone();
        let thumb2 = thumb.clone();
        let (mount2, drive2, rel2) = (mount.to_path_buf(), drive_id.to_string(), rel.to_string());
        let jpeg = tokio::task::spawn_blocking(move || {
            // A thumbnail cached as a small embedded preview is upgraded now
            // that the full photo is open.
            let _ = photos::ensure_full_thumb(&drive2, &mount2, &rel2);
            photos::ensure_browser_preview_jpeg(&src2, &thumb2).map_err(|_| ())?;
            let _ = photos::record_thumb(&mount2, &rel2, 0, 0, photos::THUMB_FULL);
            Ok::<PathBuf, ()>(thumb2)
        })
        .await
        .map_err(|_| {
            json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Luna couldn't prepare a preview for this photo.",
            )
        })?
        .map_err(|_| {
            json_error(
                StatusCode::NOT_FOUND,
                "Luna couldn't make a preview for this photo.",
            )
        })?;
        let preview_name = {
            let stem = FsPath::new(&original_name)
                .file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or("photo");
            format!("{stem}.jpg")
        };
        return Ok((jpeg, "image/jpeg".into(), preview_name));
    }
    let mime = mime_guess::from_path(&original_name)
        .first_or_octet_stream()
        .essence_str()
        .to_string();
    Ok((src, mime, original_name))
}

pub(crate) async fn serve_media_path(
    abs: PathBuf,
    content_type: &str,
    filename: &str,
    disposition: &str,
    headers: &HeaderMap,
) -> Result<Response, ApiError> {
    // `abs` arrives canonicalized. If it lands inside Luna's own namespace
    // — thumbs, trash, the microdb — a planted symlink got
    // it there; serve nothing. Generated thumbnails under `*-thumbs` are
    // the one exception: HEIC previews legitimately stream from there.
    if is_protected_target(&abs) {
        return Err(json_error(
            StatusCode::NOT_FOUND,
            "Luna couldn't find that photo.",
        ));
    }
    // Open once, verified: between the caller's path resolution and this
    // open the leaf could have been swapped for a symlink — O_NOFOLLOW plus
    // an fd identity check pins the bytes to the path we authorized.
    let std_file = open_checked(&abs)
        .map_err(|_| json_error(StatusCode::NOT_FOUND, "Luna couldn't find that photo."))?;
    let meta = std_file.metadata().map_err(|_| {
        json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Luna couldn't open this file. Try again.",
        )
    })?;
    if !meta.is_file() {
        return Err(json_error(
            StatusCode::BAD_REQUEST,
            "Luna can only open photo and video files here.",
        ));
    }
    let total = meta.len();
    let modified = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let etag = format!("\"{total:x}-{modified:x}\"");
    if let Some(if_none_match) = headers
        .get(header::IF_NONE_MATCH)
        .and_then(|v| v.to_str().ok())
        && if_none_match.split(',').any(|c| c.trim() == etag)
    {
        return Ok(Response::builder()
            .status(StatusCode::NOT_MODIFIED)
            .header(header::ETAG, etag)
            .body(Body::empty())
            .unwrap());
    }

    let mut file = tokio::fs::File::from_std(std_file);

    let (status, stream_len, content_range) =
        match headers.get(header::RANGE).and_then(|v| v.to_str().ok()) {
            Some(spec) => match parse_byte_range(spec, total) {
                Some((start, end)) => (
                    StatusCode::PARTIAL_CONTENT,
                    end - start + 1,
                    Some(format!("bytes {start}-{end}/{total}")),
                ),
                None => {
                    return Err(json_error(
                        StatusCode::RANGE_NOT_SATISFIABLE,
                        "Luna couldn't understand that download range.",
                    ));
                }
            },
            None => (StatusCode::OK, total, None),
        };

    if status == StatusCode::PARTIAL_CONTENT {
        let start = content_range
            .as_deref()
            .and_then(|r| {
                r.strip_prefix("bytes ")
                    .and_then(|s| s.split('-').next())
                    .and_then(|s| s.parse().ok())
            })
            .unwrap_or(0);
        file.seek(std::io::SeekFrom::Start(start))
            .await
            .map_err(|_| {
                json_error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "Luna couldn't read this file. Try again.",
                )
            })?;
    }

    let stream =
        ReaderStream::with_capacity(file.take(stream_len), crate::api::files::STREAM_CHUNK);
    // Markup (or anything a browser could run as a document) never renders
    // inline on this origin — download it instead. `.jpg` holds that a
    // media row claims a photo must not become stored XSS via a crafted
    // content type.
    let disposition = if crate::files::inline_safe(content_type) {
        disposition
    } else {
        "attachment"
    };
    let mut builder = Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, content_type)
        .header(header::CONTENT_LENGTH, stream_len.to_string())
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::ETAG, etag)
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
        .header(header::CACHE_CONTROL, "private, no-store")
        .header(
            header::CONTENT_DISPOSITION,
            format!(
                "{disposition}; filename=\"{}\"",
                crate::files::content_disposition_filename(filename)
            ),
        );
    if let Some(range) = content_range {
        builder = builder.header(header::CONTENT_RANGE, range);
    }
    Ok(builder.body(Body::from_stream(stream)).unwrap())
}

fn parse_byte_range(spec: &str, total: u64) -> Option<(u64, u64)> {
    let spec = spec.trim();
    let rest = spec.strip_prefix("bytes=")?;
    let (start_s, end_s) = rest.split_once('-')?;
    if start_s.is_empty() {
        let suffix: u64 = end_s.parse().ok()?;
        if suffix == 0 || total == 0 {
            return None;
        }
        let start = total.saturating_sub(suffix);
        return Some((start, total - 1));
    }
    let start: u64 = start_s.parse().ok()?;
    if start >= total {
        return None;
    }
    let end = if end_s.is_empty() {
        total - 1
    } else {
        end_s.parse::<u64>().ok()?.min(total - 1)
    };
    if end < start {
        return None;
    }
    Some((start, end))
}

struct ZipBody {
    stream: ReaderStream<tokio::fs::File>,
    _keep: tempfile::NamedTempFile,
}

impl futures_util::Stream for ZipBody {
    type Item = Result<bytes::Bytes, std::io::Error>;

    fn poll_next(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<Option<Self::Item>> {
        std::pin::Pin::new(&mut self.stream).poll_next(cx)
    }
}

pub(crate) async fn stream_zip_response(
    zip_name: &str,
    build: impl FnOnce(&std::path::Path) -> Result<(), ApiError> + Send + 'static,
) -> Result<Response, ApiError> {
    let tmp = tempfile::NamedTempFile::new().map_err(|_| {
        json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Luna couldn't prepare that download. Try again.",
        )
    })?;
    let tmp_path = tmp.path().to_path_buf();
    let build_path = tmp_path.clone();
    tokio::task::spawn_blocking(move || build(&build_path))
        .await
        .map_err(|_| {
            json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Luna couldn't prepare that download. Try again.",
            )
        })??;

    let async_file = tokio::fs::File::open(&tmp_path).await.map_err(|_| {
        json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Luna couldn't prepare that download. Try again.",
        )
    })?;
    let len = async_file.metadata().await.map(|m| m.len()).unwrap_or(0);
    let stream = ReaderStream::with_capacity(async_file, crate::api::files::STREAM_CHUNK);
    let body = Body::from_stream(ZipBody { stream, _keep: tmp });
    Ok(Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "application/zip")
        .header(header::CONTENT_LENGTH, len.to_string())
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
        .header(header::CACHE_CONTROL, "private, no-store")
        .header(
            header::CONTENT_DISPOSITION,
            format!(
                "attachment; filename=\"{}\"",
                crate::files::content_disposition_filename(zip_name)
            ),
        )
        .body(body)
        .unwrap())
}

/// Archive member name inside a download zip: just the file's display name.
/// Drive ids and drive-relative folders stay server-side — a guest
/// unzipping an album must not learn the on-disk layout. `drive_id` is kept
/// in the signature because duplicate basenames are deduplicated by the zip
/// writer (`"name (2).ext"`).
pub(crate) fn zip_entry_name(_drive_id: &str, path: &str) -> String {
    let clean = path.trim().replace('\\', "/").trim_matches('/').to_string();
    let name = clean.rsplit('/').next().unwrap_or("file");
    if name.is_empty() {
        "file".to_string()
    } else {
        name.to_string()
    }
}

async fn preview(
    State(state): State<AppState>,
    Extension(user): Extension<crate::auth::CurrentUser>,
    Query(query): Query<ThumbQuery>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    if !can_view_photos_path(&state, &user, &query.drive_id, &query.path)? {
        return Err(json_error(
            StatusCode::FORBIDDEN,
            "You don't have permission to view this.",
        ));
    }
    // Photos preview serves inline on this origin — only real media may be
    // rendered, or a viewable HTML/SVG file becomes stored XSS.
    if !photos::is_media(FsPath::new(&query.path)) {
        return Err(json_error(
            StatusCode::NOT_FOUND,
            "Luna couldn't find that photo.",
        ));
    }
    let root = resolve_mount(&state, &query.drive_id)?;
    // An attachment photo inside an email backup is read from its container;
    // no file exists on the drive to resolve.
    if let Some((container_rel, inner)) = crate::files::mailbak_virtual_at(&root, &query.path)
        && !inner.is_empty()
    {
        let (container_rel, inner) = (container_rel.to_string(), inner.to_string());
        let mount = root.clone();
        let (entry, bytes) = crate::api::files::blocking(move || {
            let container =
                crate::files::container::Container::open_in_drive(&mount, &container_rel).map_err(
                    |err| crate::api::files::map_files_err(crate::files::mailbak_files_err(err)),
                )?;
            let entry = container
                .stat(&inner)
                .map_err(|err| {
                    crate::api::files::map_files_err(crate::files::mailbak_files_err(err))
                })?
                .ok_or_else(|| {
                    json_error(StatusCode::NOT_FOUND, "Luna couldn't find that photo.")
                })?;
            let bytes = container.read(&inner).map_err(|err| {
                crate::api::files::map_files_err(crate::files::mailbak_files_err(err))
            })?;
            Ok::<_, ApiError>((entry, bytes))
        })
        .await?;
        return crate::api::files::serve_virtual_bytes(entry, bytes, None, headers);
    }
    // Opening the full photo is the one place a preview thumbnail gets
    // upgraded to full quality (browser-native files serve the original, so
    // only non-native formats pass through `resolve_browser_safe_file`).
    let (upgrade_drive, upgrade_root, upgrade_rel) =
        (query.drive_id.clone(), root.clone(), query.path.clone());
    let _ = tokio::task::spawn_blocking(move || {
        photos::ensure_full_thumb(&upgrade_drive, &upgrade_root, &upgrade_rel)
    })
    .await;
    let (abs, content_type, filename) =
        resolve_browser_safe_file(&root, &query.drive_id, &query.path).await?;
    serve_media_path(abs, &content_type, &filename, "inline", &headers).await
}

async fn download_zip(
    State(state): State<AppState>,
    Extension(user): Extension<crate::auth::CurrentUser>,
    Json(body): Json<PhotosDownloadBody>,
) -> Result<Response, ApiError> {
    if body.items.is_empty() {
        return Err(json_error(
            StatusCode::BAD_REQUEST,
            "Choose at least one photo to download.",
        ));
    }
    if body.items.len() > PHOTOS_DOWNLOAD_ZIP_MAX {
        return Err(json_error(
            StatusCode::BAD_REQUEST,
            format!(
                "You can download up to {PHOTOS_DOWNLOAD_ZIP_MAX} photos at once. Select fewer and try again."
            ),
        ));
    }
    {
        for item in &body.items {
            if !can_view_photos_path(&state, &user, &item.drive_id, &item.path)? {
                return Err(json_error(
                    StatusCode::FORBIDDEN,
                    "You don't have permission to download one of these photos.",
                ));
            }
        }
    }

    let mut entries: Vec<(String, PathBuf)> = Vec::with_capacity(body.items.len());
    for item in &body.items {
        let root = resolve_mount(&state, &item.drive_id)?;
        // Nofollow: the zipped bytes must be the file the path names — a
        // symlinked component must not alias Luna's own folders or a path
        // outside the drive into the archive.
        let abs = match luna_core::path::resolve_child_nofollow(&root, &item.path) {
            Ok(p) => p,
            Err(_) => continue,
        };
        if !abs.is_file() || crate::files::is_internal_abs(&abs.to_string_lossy()) {
            continue;
        }
        entries.push((zip_entry_name(&item.drive_id, &item.path), abs));
    }
    if entries.is_empty() {
        return Err(json_error(
            StatusCode::BAD_REQUEST,
            "None of those photos could be downloaded.",
        ));
    }

    stream_zip_response("photos.zip", move |tmp_path| {
        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .truncate(true)
            .open(tmp_path)
            .map_err(|_| {
                json_error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "Luna couldn't prepare that download. Try again.",
                )
            })?;
        photos::write_items_zip(&entries, &mut file, PHOTOS_DOWNLOAD_ZIP_MAX).map_err(|e| {
            let msg = e.to_string();
            if msg.contains("too many files") {
                json_error(
                    StatusCode::BAD_REQUEST,
                    format!(
                        "You can download up to {PHOTOS_DOWNLOAD_ZIP_MAX} photos at once. Select fewer and try again."
                    ),
                )
            } else {
                json_error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "Luna couldn't prepare that download. Try again.",
                )
            }
        })?;
        Ok(())
    })
    .await
}

async fn put_favorite(
    State(state): State<AppState>,
    Extension(user): Extension<crate::auth::CurrentUser>,
    Json(body): Json<FavoriteBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    {
        let conn = state.db.lock().map_err(|_| {
            json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Luna's index is busy. Try again.",
            )
        })?;
        if !crate::auth::has_cap(
            &user,
            &conn,
            &body.drive_id,
            &body.path,
            crate::access::CAP_VIEW,
        ) {
            return Err(json_error(
                StatusCode::FORBIDDEN,
                "You don't have permission to favorite this.",
            ));
        }
    }
    let root = resolve_mount(&state, &body.drive_id)?;
    photos::set_favorite(&root, &user.id, &body.path, true).map_err(|_| {
        json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Luna couldn't save that favorite.",
        )
    })?;
    Ok(Json(json!({ "ok": true })))
}

async fn delete_favorite(
    State(state): State<AppState>,
    Extension(user): Extension<crate::auth::CurrentUser>,
    Json(body): Json<FavoriteBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    {
        let conn = state.db.lock().map_err(|_| {
            json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Luna's index is busy. Try again.",
            )
        })?;
        if !crate::auth::has_cap(
            &user,
            &conn,
            &body.drive_id,
            &body.path,
            crate::access::CAP_VIEW,
        ) {
            return Err(json_error(
                StatusCode::FORBIDDEN,
                "You don't have permission to change this favorite.",
            ));
        }
    }
    let root = resolve_mount(&state, &body.drive_id)?;
    photos::set_favorite(&root, &user.id, &body.path, false).map_err(|_| {
        json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Luna couldn't remove that favorite.",
        )
    })?;
    Ok(Json(json!({ "ok": true })))
}

/// Serialize an album for this caller: managers get the full row; other
/// viewers get the member-facing projection (no fs layout, no owner id).
fn album_json(user: &crate::auth::CurrentUser, album: &photos::Album) -> Value {
    if can_manage_album(user, album) {
        serde_json::to_value(album).unwrap_or_else(|_| json!({}))
    } else {
        serde_json::to_value(album.public_view()).unwrap_or_else(|_| json!({}))
    }
}

fn fetch_album(
    state: &AppState,
    home: &str,
    id: &str,
) -> Result<photos::Album, (StatusCode, Json<Value>)> {
    let conn = state.db.lock().map_err(|_| {
        json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Luna's index is busy. Try again.",
        )
    })?;
    photos::get_album(&conn, home, id)
        .map_err(|_| {
            json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Luna couldn't open that album.",
            )
        })?
        .ok_or_else(|| json_error(StatusCode::NOT_FOUND, "Luna can't find that album."))
}

fn optional_mount(state: &AppState, drive_id: &str) -> Option<PathBuf> {
    let conn = state.db.lock().ok()?;
    let drive = crate::db::get_drive(&conn, drive_id).ok().flatten()?;
    (!drive.mount_point.is_empty()).then(|| PathBuf::from(drive.mount_point))
}

async fn list_albums(
    State(state): State<AppState>,
    Extension(user): Extension<crate::auth::CurrentUser>,
) -> Result<Json<Vec<Value>>, (StatusCode, Json<Value>)> {
    let conn = state.db.lock().map_err(|_| {
        json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Luna's index is busy. Try again.",
        )
    })?;
    let rows = crate::db::list_access_members_for_user(&conn, &user.id).map_err(|_| {
        json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Luna couldn't check your album access.",
        )
    })?;
    let mut member_ids: std::collections::HashMap<String, std::collections::HashSet<String>> =
        std::collections::HashMap::new();
    for r in rows {
        if r.subject_kind == crate::access::KIND_ALBUM && r.caps & crate::access::CAP_VIEW != 0 {
            member_ids.entry(r.drive_id).or_default().insert(r.album_id);
        }
    }
    let albums =
        photos::list_albums(&conn, &user.id, &member_ids, is_admin(&user)).map_err(|_| {
            json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Luna couldn't list albums.",
            )
        })?;
    drop(conn);
    Ok(Json(albums.iter().map(|a| album_json(&user, a)).collect()))
}

async fn create_album(
    State(state): State<AppState>,
    Extension(user): Extension<crate::auth::CurrentUser>,
    Json(body): Json<CreateAlbumBody>,
) -> Result<Json<photos::Album>, (StatusCode, Json<Value>)> {
    let name = body.name.trim();
    if name.is_empty() {
        return Err(json_error(
            StatusCode::BAD_REQUEST,
            "Give this album a name.",
        ));
    }
    let mounts = writable_mounts(&state, &user, None)?;
    if mounts.is_empty() {
        return Err(json_error(
            StatusCode::BAD_REQUEST,
            "To create an album, you need a plugged-in drive with Write access.",
        ));
    }
    let (drive_id, _root) = if let Some(id) = body.home_drive_id.as_deref() {
        mounts.into_iter().find(|(d, _)| d == id).ok_or_else(|| {
            json_error(
                StatusCode::FORBIDDEN,
                "To keep an album on that drive, it must be plugged in and you need Write access to it.",
            )
        })?
    } else {
        mounts.into_iter().next().ok_or_else(|| {
            json_error(
                StatusCode::BAD_REQUEST,
                "Plug in a drive before creating an album.",
            )
        })?
    };
    let conn = state.db.lock().map_err(|_| {
        json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Luna's index is busy. Try again.",
        )
    })?;
    let album = photos::create_album(&conn, &drive_id, &user.id, name).map_err(|_| {
        json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Luna couldn't create that album.",
        )
    })?;
    Ok(Json(album))
}

async fn get_album(
    State(state): State<AppState>,
    Extension(user): Extension<crate::auth::CurrentUser>,
    Path((home, id)): Path<(String, String)>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let album = fetch_album(&state, &home, &id)?;
    if !can_view_album(&state, &user, &home, &album) {
        return Err(json_error(
            StatusCode::FORBIDDEN,
            "You don't have permission to view this album.",
        ));
    }
    Ok(Json(album_json(&user, &album)))
}

async fn patch_album(
    State(state): State<AppState>,
    Extension(user): Extension<crate::auth::CurrentUser>,
    Path((home, id)): Path<(String, String)>,
    Json(body): Json<PatchAlbumBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let album = fetch_album(&state, &home, &id)?;
    if !can_manage_album(&user, &album) {
        return Err(json_error(
            StatusCode::FORBIDDEN,
            "Only the album owner or an Admin can change these settings.",
        ));
    }
    let cover = match (
        body.cover_path
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty()),
        body.cover_drive_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty()),
    ) {
        (Some(path), Some(drive)) => Some((drive.to_string(), path.to_string())),
        (Some(path), None) => Some((home.clone(), path.to_string())),
        (None, None) => None,
        (None, Some(_)) => {
            return Err(json_error(
                StatusCode::BAD_REQUEST,
                "Pick a photo path when setting the album cover.",
            ));
        }
    };
    // A cover is a photo the album shows to its viewers — it must be one the
    // person setting it can see. Album membership is not enough: without
    // this, naming any path would pull a private picture from another
    // person's folder (or another drive) into the album.
    if let Some((drive, path)) = &cover
        && !can_view_photos_path(&state, &user, drive, path)?
    {
        return Err(json_error(
            StatusCode::FORBIDDEN,
            "You can only use a photo you can see as this album's cover.",
        ));
    }
    {
        let conn = state.db.lock().map_err(|_| {
            json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Luna's index is busy. Try again.",
            )
        })?;
        photos::update_album(
            &conn,
            &id,
            body.name
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty()),
            cover,
        )
        .map_err(|_| {
            json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Luna couldn't update that album.",
            )
        })?;
    }
    Ok(Json(json!({ "ok": true })))
}

async fn delete_album(
    State(state): State<AppState>,
    Extension(user): Extension<crate::auth::CurrentUser>,
    Path((home, id)): Path<(String, String)>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let album = fetch_album(&state, &home, &id)?;
    if !can_manage_album(&user, &album) {
        return Err(json_error(
            StatusCode::FORBIDDEN,
            "Only the album owner or an Admin can delete this album.",
        ));
    }
    {
        let conn = state.db.lock().map_err(|_| {
            json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Luna's index is busy. Try again.",
            )
        })?;
        photos::delete_album(&conn, &id).map_err(|_| {
            json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Luna couldn't delete that album.",
            )
        })?;
        // Members and links on this album die with it.
        let _ =
            crate::db::delete_access_for_subject(&conn, crate::access::KIND_ALBUM, &home, "", &id);
    }
    Ok(Json(json!({ "ok": true })))
}

async fn add_items(
    State(state): State<AppState>,
    Extension(user): Extension<crate::auth::CurrentUser>,
    Path((home, id)): Path<(String, String)>,
    Json(body): Json<AlbumItemsBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let album = fetch_album(&state, &home, &id)?;
    let can_add = can_contribute_album(&state, &user, &home, &album);
    if !can_add {
        return Err(json_error(
            StatusCode::FORBIDDEN,
            "You don't have permission to add photos to this album.",
        ));
    }
    let conn = state.db.lock().map_err(|_| {
        json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Luna's index is busy. Try again.",
        )
    })?;
    // Drives can be resolved once — resolve_mount would re-lock the db per
    // item and deadlock with `conn` still held.
    let mounts: std::collections::HashMap<String, PathBuf> = crate::db::list_drives(&conn)
        .unwrap_or_default()
        .into_iter()
        .filter(|d| !d.mount_point.is_empty())
        .map(|d| (d.id, PathBuf::from(d.mount_point)))
        .collect();
    let mut allowed = Vec::new();
    let mut forbidden = 0usize;
    let mut not_media = 0usize;
    for item in body.items {
        // Same media gate as link uploads: an HTML/SVG in an album could be
        // served inline on this origin, which is stored XSS.
        if !photos::is_media(FsPath::new(&item.path)) {
            not_media += 1;
            continue;
        }
        // Luna's own namespace (thumbs, trash, the microdb)
        // can never be album content — a stored row there would hand every
        // album viewer bytes that were never meant to be shared.
        if crate::files::is_internal_temp(&item.path) {
            forbidden += 1;
            continue;
        }
        // Publishing into a shared album is a sharing act: the member must
        // hold share rights on the source, not just be able to view it —
        // otherwise a view-only member could republish any readable file
        // to the album's members and anonymous link guests.
        let can = crate::auth::has_cap(
            &user,
            &conn,
            &item.drive_id,
            &item.path,
            crate::access::CAP_VIEW,
        ) && crate::auth::has_cap(
            &user,
            &conn,
            &item.drive_id,
            &item.path,
            crate::access::CAP_SHARE,
        );
        if !can {
            forbidden += 1;
            continue;
        }
        // The file itself must be there and really be media: the name alone
        // doesn't prove it, and a symlinked component must not alias bytes
        // Luna never indexed into the album.
        let Some(mount) = mounts.get(&item.drive_id) else {
            forbidden += 1;
            continue;
        };
        let Ok(abs) = luna_core::path::resolve_child_nofollow(mount, &item.path) else {
            forbidden += 1;
            continue;
        };
        if !photos::sniff_media_file(&abs) {
            not_media += 1;
            continue;
        }
        allowed.push((item.drive_id, item.path));
    }
    drop(conn);
    if allowed.is_empty() {
        if not_media > 0 {
            return Err(json_error(
                StatusCode::BAD_REQUEST,
                "Albums can only hold photos and videos.",
            ));
        }
        return Err(json_error(
            StatusCode::FORBIDDEN,
            "None of those photos can be added. You can only add photos you are allowed to share.",
        ));
    }
    {
        let conn = state.db.lock().map_err(|_| {
            json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Luna's index is busy. Try again.",
            )
        })?;
        photos::add_album_items(&conn, &id, &allowed).map_err(|_| {
            json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Luna couldn't add those photos to the album.",
            )
        })?;
    }
    Ok(Json(json!({
        "ok": true,
        "added": allowed.len(),
        "skipped_forbidden": forbidden,
        "skipped_not_media": not_media,
    })))
}

async fn remove_item(
    State(state): State<AppState>,
    Extension(user): Extension<crate::auth::CurrentUser>,
    Path((home, id)): Path<(String, String)>,
    Json(body): Json<AlbumItemRef>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let album = fetch_album(&state, &home, &id)?;
    // album_items carries no added_by, so own-vs-others can't be told apart —
    // removing is a manage act (owner/Admin), not a contributor one.
    if !can_manage_album(&user, &album) {
        return Err(json_error(
            StatusCode::FORBIDDEN,
            "Only the album owner or an Admin can remove photos from this album.",
        ));
    }
    {
        let conn = state.db.lock().map_err(|_| {
            json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Luna's index is busy. Try again.",
            )
        })?;
        photos::remove_album_item(&conn, &id, &body.drive_id, &body.path).map_err(|_| {
            json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Luna couldn't remove that photo from the album.",
            )
        })?;
    }
    Ok(Json(json!({ "ok": true })))
}

/// `GET …/items` — the photo refs an album holds, so the web UI can show
/// which albums a selection already belongs to before applying changes.
async fn list_items(
    State(state): State<AppState>,
    Extension(user): Extension<crate::auth::CurrentUser>,
    Path((home, id)): Path<(String, String)>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let root = optional_mount(&state, &home);
    let album = fetch_album(&state, &home, &id)?;
    if !can_view_album(&state, &user, &home, &album) {
        return Err(json_error(
            StatusCode::FORBIDDEN,
            "You don't have permission to view this album.",
        ));
    }
    let conn = state.db.lock().map_err(|_| {
        json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Luna's index is busy. Try again.",
        )
    })?;
    let items = photos::list_album_item_refs(&conn, &id).map_err(|_| {
        json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Luna couldn't list that album's photos.",
        )
    })?;
    let mounts: std::collections::HashMap<String, PathBuf> = crate::db::list_drives(&conn)
        .unwrap_or_default()
        .into_iter()
        .filter(|d| !d.mount_point.is_empty())
        .map(|d| (d.id, PathBuf::from(d.mount_point)))
        .collect();
    // Rows that could never serve — stale paths, symlinked files, anything
    // inside Luna's own namespace — are dropped rather than advertised.
    // `drive_id`/`path` stay in the projection for album viewers: the
    // member UI diffs selections and addresses media by them (this endpoint
    // is behind login — anonymous link guests never reach it). Each item
    // also gets an opaque `id` plus its display `name` for callers that
    // should not depend on raw coordinates.
    let visible: Vec<Value> = items
        .into_iter()
        .filter(|(drive_id, path)| {
            if album_item_is_private(&conn, drive_id, path) {
                return false;
            }
            if !album_item_allowed(&conn, &home, root.as_deref(), &album, drive_id, path) {
                return false;
            }
            // Home-drive items were nofollow-verified by album_item_allowed;
            // items on other mounts get the same check against their own root.
            drive_id == &home
                || mounts
                    .get(drive_id)
                    .and_then(|m| luna_core::path::resolve_child_nofollow(m, path).ok())
                    .is_some()
        })
        .map(|(drive_id, path)| {
            let name = FsPath::new(&path)
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or("photo")
                .to_string();
            let opaque = blake3::hash(format!("album:{}:{}:{}", id, drive_id, path).as_bytes())
                .to_hex()
                .to_string();
            json!({
                "id": opaque,
                "name": name,
                "drive_id": drive_id,
                "path": path,
            })
        })
        .collect();
    Ok(Json(json!(visible)))
}

/// `GET …/cover` — the album cover's thumbnail, looked up server-side from
/// the album's stored cover item. Lets `AlbumPublic::cover_thumb` be an
/// opaque album-scoped URL instead of leaking the cover's drive path.
async fn cover(
    State(state): State<AppState>,
    Extension(user): Extension<crate::auth::CurrentUser>,
    Path((home, id)): Path<(String, String)>,
    headers: axum::http::HeaderMap,
) -> Result<Response, (StatusCode, Json<Value>)> {
    let album = fetch_album(&state, &home, &id)?;
    if !can_view_album(&state, &user, &home, &album) {
        return Err(json_error(
            StatusCode::FORBIDDEN,
            "You don't have permission to view this album.",
        ));
    }
    if album.cover_path.is_empty() {
        return Err(json_error(
            StatusCode::NOT_FOUND,
            "This album has no cover photo.",
        ));
    }
    let cover_drive = if album.cover_drive_id.is_empty() {
        home.clone()
    } else {
        album.cover_drive_id.clone()
    };
    // The cover is only a cover for someone who may see that photo. A cover
    // set before this check existed (or one whose grants or file changed)
    // must not disclose it: the album simply shows no cover to this caller.
    if !can_view_photos_path(&state, &user, &cover_drive, &album.cover_path)? {
        return Err(json_error(
            StatusCode::NOT_FOUND,
            "This album has no cover photo.",
        ));
    }
    let mount = resolve_mount(&state, &cover_drive)?;
    let Some(thumb_path) = photos::thumb_path(&mount, &cover_drive, &album.cover_path) else {
        return Err(json_error(
            StatusCode::NOT_FOUND,
            "Luna couldn't find that photo.",
        ));
    };
    if !thumb_path.exists() {
        let mount2 = mount.clone();
        let (cdrive, cpath) = (cover_drive.clone(), album.cover_path.clone());
        tokio::task::spawn_blocking(move || -> Result<(), ()> {
            let src = luna_core::path::resolve_child_nofollow(&mount2, &cpath).map_err(|_| ())?;
            let dest = photos::thumb_path(&mount2, &cdrive, &cpath).ok_or(())?;
            let kind = if photos::is_video(&src) {
                "video"
            } else {
                "image"
            };
            let (w, h, _) = photos::ensure_thumb(&src, &dest, kind).map_err(|_| ())?;
            let _ = photos::record_thumb(&mount2, &cpath, w, h, photos::THUMB_FULL);
            Ok(())
        })
        .await
        .map_err(|_| {
            json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Luna couldn't build the thumbnail.",
            )
        })?
        .map_err(|_| {
            json_error(
                StatusCode::NOT_FOUND,
                "Luna couldn't make a thumbnail for this file.",
            )
        })?;
    }
    serve_thumb_file(
        &state,
        &cover_drive,
        &album.cover_path,
        thumb_path,
        &headers,
    )
    .await
}

mod small_thumb;

#[cfg(test)]
mod tests;
