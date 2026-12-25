//! Image storage for EuroOffice bundles.
//!
//! The stock editor uploads pasted/inserted images to a Document Server, which
//! stores the bytes and answers with a `media/<name>` path + URL pair. Luna has
//! no Document Server, so lunad stores the image in the document's bundle
//! `media/` directory instead; the editor then references the local name and
//! x2t embeds the file when the document is saved.

use std::path::Path;

use base64::Engine as _;
use uuid::Uuid;

/// Matches the editor's `c_oAscImageUploadProp.MaxFileSize` (25 MB).
pub(crate) const MAX_IMAGE_BYTES: usize = 25_000_000;
/// A pasted selection can contain several images; cap one request so a single
/// socket frame cannot fan out into unbounded filesystem writes.
pub(crate) const MAX_IMAGES_PER_REQUEST: usize = 64;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ImageError {
    TooLarge,
    Unsupported,
    Invalid,
    Storage,
}

impl ImageError {
    /// ONLYOFFICE `c_oAscServerError` code the editor maps to a user-facing
    /// upload error. `0` is success, negative values are server errors.
    pub(crate) fn server_code(self) -> i64 {
        match self {
            Self::TooLarge => -101,
            Self::Unsupported => -102,
            Self::Invalid => -104,
            Self::Storage => -1,
        }
    }
}

#[derive(Debug)]
pub(crate) struct StoredImage {
    /// `media/<name>` — the editor's document-relative image path.
    pub path: String,
    /// Scoped bundle URL the editor can load the image from.
    pub url: String,
}

/// Map an image MIME type to the extension used in the bundle. Mirrors the
/// editor's upload/image list plus the formats bundle MIME serving knows.
pub(crate) fn image_ext_for_mime(mime: &str) -> Option<&'static str> {
    let mime = mime.split(';').next().unwrap_or("").trim();
    Some(match mime.to_ascii_lowercase().as_str() {
        "image/png" => "png",
        "image/jpeg" | "image/jpg" | "image/pjpeg" => "jpg",
        "image/gif" => "gif",
        "image/bmp" | "image/x-ms-bmp" => "bmp",
        "image/svg+xml" => "svg",
        "image/tiff" | "image/tif" => "tiff",
        "image/webp" => "webp",
        "image/avif" => "avif",
        "image/heic" => "heic",
        "image/heif" => "heif",
        "image/x-emf" | "image/emf" => "emf",
        "image/x-wmf" | "image/wmf" => "wmf",
        _ => return None,
    })
}

fn is_supported_ext(ext: &str) -> bool {
    matches!(
        ext,
        "png"
            | "jpg"
            | "jpeg"
            | "gif"
            | "bmp"
            | "svg"
            | "tiff"
            | "tif"
            | "webp"
            | "avif"
            | "heic"
            | "heif"
            | "emf"
            | "wmf"
    )
}

fn valid_component(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 200
        && value
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
}

/// Identify the common raster/vector formats from their leading bytes. Used
/// when the upload's Content-Type is missing/generic and as a guard against a
/// lying MIME type; EMF/WMF are accepted from the declared type alone.
pub(crate) fn sniff_image_ext(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(&[0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a]) {
        return Some("png");
    }
    if bytes.starts_with(&[0xff, 0xd8, 0xff]) {
        return Some("jpg");
    }
    if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        return Some("gif");
    }
    if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return Some("webp");
    }
    if bytes.starts_with(b"BM") {
        return Some("bmp");
    }
    if bytes.starts_with(&[0x49, 0x49, 0x2a, 0x00]) || bytes.starts_with(&[0x4d, 0x4d, 0x00, 0x2a])
    {
        return Some("tiff");
    }
    if bytes.len() >= 12 && &bytes[4..8] == b"ftyp" {
        return match &bytes[8..12] {
            b"avif" | b"avis" => Some("avif"),
            b"heic" | b"heix" | b"hevc" | b"hevx" | b"mif1" | b"msf1" => Some("heic"),
            _ => None,
        };
    }
    let head_len = bytes.len().min(1024);
    if head_len > 0 {
        let head = String::from_utf8_lossy(&bytes[..head_len]).to_ascii_lowercase();
        let head = head.trim_start_matches('\u{feff}').trim_start();
        if head.starts_with("<svg") || (head.starts_with("<?xml") && head.contains("<svg")) {
            return Some("svg");
        }
    }
    None
}

fn validate_image_bytes(bytes: &[u8]) -> Result<(), ImageError> {
    if bytes.is_empty() {
        return Err(ImageError::Invalid);
    }
    if bytes.len() > MAX_IMAGE_BYTES {
        return Err(ImageError::TooLarge);
    }
    Ok(())
}

/// Decode a `data:image/...;base64,...` URL produced by browser clipboard
/// paste / FileReader into raw image bytes and an extension.
pub(crate) fn decode_image_data_url(value: &str) -> Result<(Vec<u8>, &'static str), ImageError> {
    let Some(rest) = value.strip_prefix("data:") else {
        return Err(ImageError::Unsupported);
    };
    let Some((meta, payload)) = rest.split_once(',') else {
        return Err(ImageError::Invalid);
    };
    let mut meta_parts = meta.split(';');
    let mime = meta_parts.next().unwrap_or("");
    let is_base64 = meta_parts.any(|part| part.trim().eq_ignore_ascii_case("base64"));
    let bytes = if is_base64 {
        if payload.len() > (MAX_IMAGE_BYTES / 3 + 1) * 4 + 64 {
            return Err(ImageError::TooLarge);
        }
        let compact: Vec<u8> = payload
            .bytes()
            .filter(|b| !b.is_ascii_whitespace())
            .collect();
        base64::engine::general_purpose::STANDARD
            .decode(&compact)
            .map_err(|_| ImageError::Invalid)?
    } else {
        percent_decode(payload)?
    };
    validate_image_bytes(&bytes)?;
    let ext = image_ext_for_mime(mime)
        .filter(|ext| is_supported_ext(ext))
        .or_else(|| sniff_image_ext(&bytes))
        .ok_or(ImageError::Unsupported)?;
    Ok((bytes, ext))
}

fn percent_decode(input: &str) -> Result<Vec<u8>, ImageError> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return Err(ImageError::Invalid);
            }
            let hi = hex_digit(bytes[i + 1]).ok_or(ImageError::Invalid)?;
            let lo = hex_digit(bytes[i + 2]).ok_or(ImageError::Invalid)?;
            out.push((hi << 4) | lo);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    Ok(out)
}

fn hex_digit(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

/// Write image bytes atomically into `{data_dir}/office_bundles/{key}/media/`
/// under a content-addressed name safe for bundle paths and OOXML media.
pub(crate) async fn store_image(
    data_dir: &Path,
    key: &str,
    bundle_id: &str,
    bytes: &[u8],
    ext_hint: Option<&'static str>,
) -> Result<StoredImage, ImageError> {
    validate_image_bytes(bytes)?;
    if !valid_component(key) || !valid_component(bundle_id) {
        return Err(ImageError::Storage);
    }
    let ext = sniff_image_ext(bytes)
        .or_else(|| ext_hint.filter(|ext| is_supported_ext(ext)))
        .ok_or(ImageError::Unsupported)?;
    let dir = data_dir.join("office_bundles").join(key).join("media");
    tokio::fs::create_dir_all(&dir)
        .await
        .map_err(|_| ImageError::Storage)?;
    let mut next = 1u64;
    if let Ok(mut entries) = tokio::fs::read_dir(&dir).await {
        while let Ok(Some(entry)) = entries.next_entry().await {
            let name = entry.file_name().to_string_lossy().to_string();
            if let Some(rest) = name.strip_prefix("image") {
                let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
                if let Ok(n) = digits.parse::<u64>() {
                    next = next.max(n.saturating_add(1));
                }
            }
        }
    }
    let temp = dir.join(format!(".image.{}.part", Uuid::new_v4().simple()));
    tokio::fs::write(&temp, bytes)
        .await
        .map_err(|_| ImageError::Storage)?;
    loop {
        let name = format!("image{next}.{ext}");
        let target = dir.join(&name);
        match tokio::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&target)
            .await
        {
            Ok(handle) => {
                drop(handle);
                if let Err(e) = tokio::fs::rename(&temp, &target).await {
                    let _ = tokio::fs::remove_file(&temp).await;
                    let _ = tokio::fs::remove_file(&target).await;
                    tracing::warn!(error = %e, "office image install failed");
                    return Err(ImageError::Storage);
                }
                return Ok(StoredImage {
                    path: format!("media/{name}"),
                    url: format!("/s/office-bundle/{key}/{bundle_id}/media/{name}"),
                });
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                next = next.saturating_add(1);
            }
            Err(e) => {
                let _ = tokio::fs::remove_file(&temp).await;
                tracing::warn!(error = %e, "office image install failed");
                return Err(ImageError::Storage);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodes_png_data_url_and_rejects_junk() {
        let png = b"\x89PNG\r\n\x1a\nrest-of-png";
        let url = format!(
            "data:image/png;base64,{}",
            base64::engine::general_purpose::STANDARD.encode(png)
        );
        let (bytes, ext) = decode_image_data_url(&url).unwrap();
        assert_eq!(bytes, png);
        assert_eq!(ext, "png");

        assert_eq!(
            decode_image_data_url("data:image/png;base64,not-base64!"),
            Err(ImageError::Invalid)
        );
        assert_eq!(
            decode_image_data_url("data:text/html;base64,PGh0bWw+"),
            Err(ImageError::Unsupported)
        );
        assert_eq!(
            decode_image_data_url("https://example.com/a.png"),
            Err(ImageError::Unsupported)
        );
    }

    #[test]
    fn sniffs_generic_uploads() {
        assert_eq!(sniff_image_ext(b"\xff\xd8\xff\xe0rest"), Some("jpg"));
        assert_eq!(
            sniff_image_ext(b"<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>"),
            Some("svg")
        );
        assert_eq!(sniff_image_ext(b"plain text"), None);
    }
}
