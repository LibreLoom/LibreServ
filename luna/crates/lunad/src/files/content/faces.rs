//! Background people scanning: decode each photo's thumbnail, ask the
//! `luna-face` worker for faces, and store the result in the drive microdb.
//!
//! The scanner follows the photo-search backfill: it only touches photos in
//! the drive's `photos` table, one at a time, and records per-photo failures
//! with durable backoff so one bad image never blocks the rest.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use rusqlite::Connection;

use super::face_worker::{self, Unavailable};
use crate::photos::faces::{self, FACE_INPUT_MAX, FaceWork, MAX_FACES};

/// A breath between photos, so a slow scan keeps serving people first.
const PACE: Duration = Duration::from_millis(5);
/// Largest thumbnail JPEG read into memory; the real thumbnails are far
/// smaller than this, it only bounds a corrupted file.
const MAX_THUMB_BYTES: usize = 16 * 1024 * 1024;

/// Quiet summary of people scanning for a status surface.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct FacesStatus {
    pub reading: bool,
    pub left: u64,
}

/// Whether this Luna has the worker, models and memory to scan faces. The
/// house `people_enabled` switch is checked separately per pass.
pub fn available() -> bool {
    face_worker::installed() && faces::memory_supports_scan()
}

/// Photos on this drive still waiting for a face scan.
pub fn pending_count(conn: &Connection) -> u64 {
    faces::pending_count(conn).unwrap_or_else(|e| {
        tracing::debug!(error = %e, "could not count pending face scans");
        0
    })
}

/// Decode one stored thumbnail to RGB8, resized so its longest side fits the
/// face input cap. Stored thumbnails are already EXIF-oriented and at most
/// 640 px; the resize covers an unexpected larger file.
fn decode_thumbnail(bytes: &[u8]) -> anyhow::Result<image::RgbImage> {
    anyhow::ensure!(bytes.len() < MAX_THUMB_BYTES, "thumbnail too large");
    let limits = crate::budget::limits();
    let mut img_limits = image::Limits::default();
    img_limits.max_image_width = Some(limits.max_image_dim);
    img_limits.max_image_height = Some(limits.max_image_dim);
    img_limits.max_alloc = Some(limits.decode_max_bytes);
    let mut reader = image::ImageReader::new(std::io::Cursor::new(bytes)).with_guessed_format()?;
    reader.limits(img_limits);
    let img = reader.decode()?.to_rgb8();
    let (w, h) = img.dimensions();
    anyhow::ensure!(w > 0 && h > 0, "thumbnail has no pixels");
    if w.max(h) <= FACE_INPUT_MAX {
        return Ok(img);
    }
    let scale = FACE_INPUT_MAX as f64 / w.max(h) as f64;
    let nw = ((w as f64 * scale).round() as u32).clamp(1, FACE_INPUT_MAX);
    let nh = ((h as f64 * scale).round() as u32).clamp(1, FACE_INPUT_MAX);
    Ok(image::imageops::resize(
        &img,
        nw,
        nh,
        image::imageops::FilterType::CatmullRom,
    ))
}

/// Scan up to `limit` photos waiting for a face scan on one drive. Returns
/// how many photos were handled (stored or failed with backoff); a worker
/// that is unavailable stops the pass without marking the remaining photos
/// failed.
#[allow(clippy::too_many_arguments)]
pub fn backfill(
    conn: &Connection,
    house_db: Option<&Arc<crate::Db>>,
    mounts: &[(String, PathBuf)],
    drive_id: &str,
    root: &Path,
    limit: usize,
    mounted: &dyn Fn() -> bool,
) -> anyhow::Result<usize> {
    if !faces::runtime_enabled() || !faces::memory_supports_scan() || !face_worker::installed() {
        return Ok(0);
    }
    let todo = faces::list_pending(conn, limit)?;
    let mut processed = 0usize;
    let mut work: Vec<FaceWork> = Vec::with_capacity(todo.len());
    for photo in todo {
        if !mounted() || !faces::runtime_enabled() {
            break;
        }
        let Some(thumb) = crate::photos::thumb_path(root, drive_id, &photo.path) else {
            break;
        };
        if !thumb.exists()
            && let Err(e) = crate::photos::ensure_photo_thumb(root, drive_id, &photo.path)
        {
            work.push(FaceWork::Failure {
                photo,
                error: format!("could not make thumbnail: {e}"),
            });
            processed += 1;
            std::thread::sleep(PACE);
            continue;
        }
        let bytes = match std::fs::read(&thumb) {
            Ok(bytes) => bytes,
            Err(e) => {
                let why = if e.kind() == std::io::ErrorKind::NotFound {
                    "thumbnail is not ready".to_string()
                } else {
                    format!("could not read thumbnail: {e}")
                };
                work.push(FaceWork::Failure { photo, error: why });
                processed += 1;
                std::thread::sleep(PACE);
                continue;
            }
        };
        let rgb = match decode_thumbnail(&bytes) {
            Ok(img) => img,
            Err(e) => {
                work.push(FaceWork::Failure {
                    photo,
                    error: format!("could not decode thumbnail: {e}"),
                });
                processed += 1;
                std::thread::sleep(PACE);
                continue;
            }
        };
        let (width, height) = rgb.dimensions();
        let mut detected = match face_worker::detect_and_embed(rgb.as_raw(), width, height) {
            Ok(faces) => faces,
            Err(Unavailable::NotInstalled | Unavailable::LowMemory | Unavailable::Resting) => break,
            Err(e) => {
                tracing::debug!(
                    drive_id,
                    path = %photo.path,
                    error = %e,
                    "face scan failed"
                );
                work.push(FaceWork::Failure {
                    photo,
                    error: e.to_string(),
                });
                processed += 1;
                std::thread::sleep(PACE);
                continue;
            }
        };
        if !mounted() {
            break;
        }
        detected.truncate(MAX_FACES);
        work.push(FaceWork::Scan {
            photo,
            faces: detected,
        });
        processed += 1;
        std::thread::sleep(PACE);
    }
    if !work.is_empty() {
        let results = {
            let house_guard = house_db.and_then(|db| db.lock().ok());
            faces::apply_work(conn, house_guard.as_deref(), mounts, drive_id, root, &work)
        };
        for (item, result) in work.iter().zip(results) {
            match item {
                FaceWork::Failure { .. } => result?,
                FaceWork::Scan { photo, .. } => {
                    if let Err(e) = result {
                        tracing::debug!(
                            drive_id,
                            path = %photo.path,
                            error = %e,
                            "could not store face scan"
                        );
                        let _ = faces::record_failure(
                            conn,
                            photo,
                            &format!("could not save faces: {e}"),
                        );
                    }
                }
            }
        }
    }
    Ok(processed)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    fn jpeg_bytes(width: u32, height: u32) -> Vec<u8> {
        let img = image::RgbImage::from_pixel(width, height, image::Rgb([20, 40, 60]));
        let mut bytes = Cursor::new(Vec::new());
        image::DynamicImage::ImageRgb8(img)
            .write_to(&mut bytes, image::ImageFormat::Jpeg)
            .unwrap();
        bytes.into_inner()
    }

    #[test]
    fn decode_thumbnail_fits_the_face_input_cap_without_upscaling() {
        let large = decode_thumbnail(&jpeg_bytes(1280, 960)).unwrap();
        assert_eq!(large.dimensions(), (FACE_INPUT_MAX, 480));
        let raw = image::RgbImage::from_pixel(320, 240, image::Rgb([1, 2, 3]));
        let mut bytes = Cursor::new(Vec::new());
        image::DynamicImage::ImageRgb8(raw)
            .write_to(&mut bytes, image::ImageFormat::Png)
            .unwrap();
        let small = decode_thumbnail(&bytes.into_inner()).unwrap();
        assert_eq!(small.dimensions(), (320, 240));
    }

    #[test]
    fn decode_thumbnail_rejects_bytes_that_are_not_an_image() {
        assert!(decode_thumbnail(b"not an image").is_err());
        assert!(decode_thumbnail(&vec![0u8; MAX_THUMB_BYTES]).is_err());
    }
}
