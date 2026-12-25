//! Image storage for EuroOffice bundles.
//!
//! The stock editor uploads pasted/inserted images to a Document Server, which
//! stores the bytes and answers with a `media/<name>` path + URL pair. Luna has
//! no Document Server, so lunad stores the image in the document's bundle
//! `media/` directory instead; the editor then references the local name and
//! x2t embeds the file when the document is saved.

use std::io::{Cursor, Read};
use std::net::{IpAddr, ToSocketAddrs};
use std::path::Path;
use std::time::Duration;

use base64::Engine as _;
use uuid::Uuid;

/// Matches the editor's `c_oAscImageUploadProp.MaxFileSize` (25 MB).
pub(crate) const MAX_IMAGE_BYTES: usize = 25_000_000;
/// A pasted selection can contain several images; cap one request so a single
/// socket frame cannot fan out into unbounded filesystem writes.
pub(crate) const MAX_IMAGES_PER_REQUEST: usize = 64;

const REMOTE_IMAGE_TIMEOUT: Duration = Duration::from_secs(12);
const REMOTE_IMAGE_CONNECT_TIMEOUT: Duration = Duration::from_secs(4);
const MAX_REMOTE_IMAGE_URL_LEN: usize = 4096;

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

/// Convert formats browsers and x2t don't reliably render/embed (TIFF, BMP,
/// WebP, GIF) to PNG while keeping PNG/JPEG as-is. SVG is rejected: the
/// browser side rasterizes pasted SVGs, and raw SVG media crashes x2t when a
/// saved document embeds it.
fn normalize_image_bytes(bytes: &[u8]) -> Result<(Vec<u8>, &'static str), ImageError> {
    validate_image_bytes(bytes)?;
    // Never trust the declared MIME/extension: invalid bytes must not enter
    // the bundle as an "image" the editor later synthesizes a shape for.
    let ext = sniff_image_ext(bytes).ok_or(ImageError::Unsupported)?;
    match ext {
        "png" => Ok((bytes.to_vec(), "png")),
        "jpg" | "jpeg" => Ok((bytes.to_vec(), "jpg")),
        "tif" | "tiff" | "bmp" | "gif" | "webp" => {
            let image = image::load_from_memory(bytes).map_err(|_| ImageError::Invalid)?;
            let mut out = Vec::new();
            image
                .write_to(&mut Cursor::new(&mut out), image::ImageFormat::Png)
                .map_err(|_| ImageError::Invalid)?;
            if out.is_empty() {
                return Err(ImageError::Invalid);
            }
            Ok((out, "png"))
        }
        _ => Err(ImageError::Unsupported),
    }
}

fn is_blocked_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            v4.is_loopback()
                || v4.is_private()
                || v4.is_link_local()
                || v4.is_unspecified()
                || v4.is_broadcast()
                || v4.is_multicast()
                || v4.octets()[0] == 0
                || (v4.octets()[0] == 100 && (v4.octets()[1] & 0xc0) == 64)
        }
        IpAddr::V6(v6) => {
            v6.is_loopback()
                || v6.is_unique_local()
                || v6.is_unicast_link_local()
                || v6.is_unspecified()
                || v6.is_multicast()
                || v6.to_ipv4().is_some_and(|v4| is_blocked_ip(IpAddr::V4(v4)))
        }
    }
}

fn remote_url_allowed(url: &str) -> bool {
    // Unit tests use local mock HTTP servers; everywhere else must not turn
    // clipboard HTML into an SSRF probe for LAN/loopback services.
    if cfg!(test) {
        return true;
    }
    remote_url_allowed_strict(url)
}

fn remote_url_allowed_strict(url: &str) -> bool {
    let rest = url
        .strip_prefix("https://")
        .or_else(|| url.strip_prefix("http://"));
    let Some(rest) = rest else {
        return false;
    };
    let authority = rest
        .split(['/', '?', '#'])
        .next()
        .unwrap_or("")
        .rsplit('@')
        .next()
        .unwrap_or("");
    let host = if let Some(inner) = authority.strip_prefix('[') {
        inner.split(']').next().unwrap_or("")
    } else {
        authority.split(':').next().unwrap_or("")
    };
    if host.is_empty()
        || host.eq_ignore_ascii_case("localhost")
        || host
            .to_ascii_lowercase()
            .strip_suffix(".localhost")
            .is_some_and(|prefix| !prefix.is_empty())
    {
        return false;
    }
    if let Ok(ip) = host.parse::<IpAddr>() {
        return !is_blocked_ip(ip);
    }
    let port = if url.starts_with("https://") { 443 } else { 80 };
    let Ok(addrs) = (host, port).to_socket_addrs() else {
        return false;
    };
    let mut any = false;
    for addr in addrs {
        any = true;
        if is_blocked_ip(addr.ip()) {
            return false;
        }
    }
    any
}

/// Resolve a redirect `Location` against the URL that produced it so every
/// hop can be checked by `remote_url_allowed` before it is fetched.
fn resolve_redirect_url(base: &str, location: &str) -> Option<String> {
    let location = location.trim();
    if location.is_empty() {
        return None;
    }
    if location.starts_with("http://") || location.starts_with("https://") {
        return Some(location.to_string());
    }
    if let Some(colon) = location.find(':') {
        let candidate = &location[..colon];
        let looks_like_scheme = candidate
            .as_bytes()
            .first()
            .is_some_and(|b| b.is_ascii_alphabetic())
            && candidate
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'-' | b'.'));
        if looks_like_scheme {
            return None;
        }
    }
    let (scheme, rest) = base.split_once("://")?;
    if scheme != "http" && scheme != "https" {
        return None;
    }
    if let Some(scheme_relative) = location.strip_prefix("//") {
        return Some(format!("{scheme}://{scheme_relative}"));
    }
    let auth_end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let authority = &rest[..auth_end];
    if authority.is_empty() {
        return None;
    }
    if location.starts_with('/') {
        return Some(format!("{scheme}://{authority}{location}"));
    }
    let base_path = &rest[auth_end..];
    let base_path = base_path.split(['?', '#']).next().unwrap_or("/");
    let dir = base_path.rsplit_once('/').map(|(dir, _)| dir).unwrap_or("");
    let mut joined = format!("{dir}/{location}");
    if !joined.starts_with('/') {
        joined.insert(0, '/');
    }
    let (path, suffix) = match joined.find(['?', '#']) {
        Some(i) => (&joined[..i], &joined[i..]),
        None => (joined.as_str(), ""),
    };
    let mut parts = Vec::new();
    for part in path.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            other => parts.push(other),
        }
    }
    Some(format!(
        "{scheme}://{authority}/{}{suffix}",
        parts.join("/")
    ))
}

fn read_remote_image_body(
    response: ureq::http::Response<ureq::Body>,
) -> Result<Vec<u8>, ImageError> {
    let mut reader = response.into_body().into_reader();
    let mut bytes = Vec::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let read = reader.read(&mut buf).map_err(|_| ImageError::Invalid)?;
        if read == 0 {
            break;
        }
        if bytes.len().saturating_add(read) > MAX_IMAGE_BYTES {
            return Err(ImageError::TooLarge);
        }
        bytes.extend_from_slice(&buf[..read]);
    }
    if bytes.is_empty() {
        return Err(ImageError::Invalid);
    }
    Ok(bytes)
}

fn fetch_remote_image_blocking(url: &str) -> Result<Vec<u8>, ImageError> {
    if url.len() > MAX_REMOTE_IMAGE_URL_LEN || !remote_url_allowed(url) {
        return Err(ImageError::Unsupported);
    }
    let mut current = url.to_string();
    for redirects in 0..=3 {
        if current.len() > MAX_REMOTE_IMAGE_URL_LEN || !remote_url_allowed(&current) {
            return Err(ImageError::Unsupported);
        }
        let response = ureq::get(&current)
            .config()
            .timeout_global(Some(REMOTE_IMAGE_TIMEOUT))
            .timeout_connect(Some(REMOTE_IMAGE_CONNECT_TIMEOUT))
            .http_status_as_error(false)
            .max_redirects(0)
            .build()
            .header("User-Agent", "Mozilla/5.0 (compatible; Luna)")
            .header("Accept", "image/avif,image/webp,image/*,*/*;q=0.8")
            .call()
            .map_err(|_| ImageError::Invalid)?;
        let status = response.status().as_u16();
        if matches!(status, 301 | 302 | 303 | 307 | 308) {
            if redirects == 3 {
                return Err(ImageError::Invalid);
            }
            let location = response
                .headers()
                .get("location")
                .and_then(|value| value.to_str().ok())
                .map(str::to_string)
                .ok_or(ImageError::Invalid)?;
            current = resolve_redirect_url(&current, &location).ok_or(ImageError::Invalid)?;
            continue;
        }
        if !(200..300).contains(&status) {
            return Err(ImageError::Invalid);
        }
        return read_remote_image_body(response);
    }
    Err(ImageError::Invalid)
}

/// Fetch a pasted HTML image URL (`http://`/`https://`) server-side, mirroring
/// the Document Server's `imgurls` behavior without letting the browser hit
/// CORS. Runs the blocking HTTP client off the async runtime.
pub(crate) async fn fetch_remote_image(url: String) -> Result<Vec<u8>, ImageError> {
    tokio::task::spawn_blocking(move || fetch_remote_image_blocking(&url))
        .await
        .map_err(|_| ImageError::Invalid)?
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
/// under an `imageN.<ext>` name safe for bundle paths and OOXML media.
pub(crate) async fn store_image(
    data_dir: &Path,
    key: &str,
    bundle_id: &str,
    bytes: &[u8],
) -> Result<StoredImage, ImageError> {
    let (normalized, ext) = normalize_image_bytes(bytes)?;
    let bytes = normalized.as_slice();
    if !valid_component(key) || !valid_component(bundle_id) {
        return Err(ImageError::Storage);
    }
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

    #[test]
    fn converts_bmp_pastes_to_png() {
        let image = image::DynamicImage::ImageRgb8(image::RgbImage::from_pixel(
            2,
            2,
            image::Rgb([255, 0, 0]),
        ));
        let mut bmp = Vec::new();
        image
            .write_to(&mut Cursor::new(&mut bmp), image::ImageFormat::Bmp)
            .unwrap();
        let (png, ext) = normalize_image_bytes(&bmp).unwrap();
        assert_eq!(ext, "png");
        assert!(png.starts_with(&[0x89, b'P', b'N', b'G']));
    }

    #[test]
    fn rejects_svg_and_unidentified_image_bytes() {
        assert_eq!(
            normalize_image_bytes(b"<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>"),
            Err(ImageError::Unsupported)
        );
        assert_eq!(
            normalize_image_bytes(b"not an image at all"),
            Err(ImageError::Unsupported)
        );
        assert_eq!(
            normalize_image_bytes(b"\0\0\0"),
            Err(ImageError::Unsupported)
        );
    }

    #[test]
    fn resolves_redirect_locations() {
        assert_eq!(
            resolve_redirect_url("https://cdn.example/a/b.png", "/c.png"),
            Some("https://cdn.example/c.png".into())
        );
        assert_eq!(
            resolve_redirect_url("https://cdn.example/a/b.png", "c.png?x=1"),
            Some("https://cdn.example/a/c.png?x=1".into())
        );
        assert_eq!(
            resolve_redirect_url("https://cdn.example/a/b.png", "//other.example/c.png"),
            Some("https://other.example/c.png".into())
        );
        assert_eq!(
            resolve_redirect_url("https://cdn.example/a/b.png", "javascript:alert(1)"),
            None
        );
        assert_eq!(
            resolve_redirect_url("https://cdn.example/a/b.png", "ftp://evil.example/a.png"),
            None
        );
    }

    #[test]
    fn blocks_private_remote_urls() {
        for url in [
            "http://127.0.0.1/a.png",
            "http://localhost:8080/a.png",
            "http://10.0.0.5/a.png",
            "http://192.168.1.10/a.png",
            "http://169.254.169.254/latest/meta-data",
            "http://[::1]/a.png",
            "file:///etc/passwd",
            "ftp://example.com/a.png",
        ] {
            assert!(!remote_url_allowed_strict(url), "allowed {url}");
        }
    }

    #[test]
    fn fetches_remote_image_and_follows_redirects() {
        use std::io::Write;
        use std::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let png = b"\x89PNG\r\n\x1a\nremote".to_vec();
        let server_png = png.clone();
        let server = std::thread::spawn(move || {
            for _ in 0..2 {
                let (mut stream, _) = listener.accept().unwrap();
                let mut buf = [0u8; 1024];
                let n = stream.read(&mut buf).unwrap();
                let req = String::from_utf8_lossy(&buf[..n]);
                let first = req.lines().next().unwrap_or("");
                if first.contains("/redirect") {
                    let _ = stream.write_all(
                        b"HTTP/1.1 302 Found\r\nLocation: /media.png\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                    );
                } else {
                    let head = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: image/png\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        server_png.len()
                    );
                    let _ = stream.write_all(head.as_bytes());
                    let _ = stream.write_all(&server_png);
                }
                let _ = stream.flush();
            }
        });
        let got = fetch_remote_image_blocking(&format!("http://{addr}/redirect")).unwrap();
        server.join().unwrap();
        assert_eq!(got, png);
    }
}
