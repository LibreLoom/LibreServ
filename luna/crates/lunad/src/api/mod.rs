pub mod access;
pub mod auth;
pub mod backup_folder;
pub mod backups;
pub mod cloud_backups;
pub mod cloud_phrase;
pub mod connect;
#[cfg(test)]
pub(crate) mod contract;
pub mod device_tokens;
pub mod drive_crypt;
pub mod drive_format;
pub mod drives;
pub mod font_aliases;
/// Rate-limit budgets, bucket keys, and upload quota for public form links.
/// The file lives with the form handlers; while `forms` is still one file this
/// declaration is what includes it.
#[path = "forms/limits.rs"]
pub mod form_limits;
pub mod forms;
pub mod health;
pub mod invites;
pub mod mailbak;
pub mod network;
pub mod private_backups;
pub mod public_limits;
pub mod response;
pub mod search;
pub mod setup;
pub mod updates;
pub mod users;

use axum::Router;
use axum::http::{StatusCode, header};
use tower_http::compression::predicate::{Predicate, SizeAbove};
use tower_http::compression::{CompressionLayer, CompressionLevel};

use crate::AppState;

pub mod collab;
pub mod files;
pub mod jobs;
pub mod notices;
pub mod office;
pub mod office_ws;
pub mod people;
pub mod photos;
pub mod uploads;

pub fn router() -> Router<AppState> {
    Router::new()
        .merge(health::router())
        .merge(auth::router())
        .merge(backups::router())
        .merge(cloud_backups::router())
        .merge(cloud_phrase::router())
        .merge(backup_folder::router())
        .merge(private_backups::router())
        .merge(connect::router())
        .merge(device_tokens::router())
        .merge(users::router())
        .merge(invites::admin_router())
        .merge(invites::public_router())
        .merge(search::router())
        .merge(access::router())
        .merge(forms::router())
        .merge(mailbak::router())
        .merge(network::router())
        .merge(setup::router())
        .merge(drives::router())
        .merge(drive_crypt::router())
        .merge(drive_format::router())
        .merge(collab::router())
        .merge(files::router())
        .merge(photos::router())
        .merge(people::router())
        .merge(uploads::router())
        .merge(jobs::router())
        .merge(notices::router())
        .merge(updates::router())
        .merge(office::router())
}

/// Minimum uncompressed body size before API responses are compressed.
const API_COMPRESSION_MIN_BYTES: u16 = 512;

/// Compress JSON and text API responses above [`API_COMPRESSION_MIN_BYTES`]
/// while leaving binary downloads, media/range streams, SSE streams, and
/// WebSocket upgrades untouched.
#[derive(Clone, Copy, Debug)]
pub struct ApiCompressionPredicate {
    min_size: SizeAbove,
}

impl ApiCompressionPredicate {
    pub const fn new() -> Self {
        Self {
            min_size: SizeAbove::new(API_COMPRESSION_MIN_BYTES),
        }
    }
}

impl Default for ApiCompressionPredicate {
    fn default() -> Self {
        Self::new()
    }
}

impl Predicate for ApiCompressionPredicate {
    fn should_compress<B>(&self, response: &axum::http::Response<B>) -> bool
    where
        B: axum::body::HttpBody,
    {
        let status = response.status();
        if status.is_informational()
            || status == StatusCode::NO_CONTENT
            || status == StatusCode::NOT_MODIFIED
        {
            return false;
        }
        let headers = response.headers();
        // File downloads, range-capable streams, and responses carrying an
        // ETag stay uncompressed so clients keep exact byte offsets, zero
        // extra buffering, and valid strong validators.
        if headers.contains_key(header::CONTENT_DISPOSITION)
            || headers.contains_key(header::ACCEPT_RANGES)
            || headers.contains_key(header::ETAG)
        {
            return false;
        }
        let Some(ct) = headers
            .get(header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
        else {
            return false;
        };
        let media_type = ct.split(';').next().unwrap_or("").trim();
        let is_json = media_type.eq_ignore_ascii_case("application/json");
        let is_sse = media_type.eq_ignore_ascii_case("text/event-stream");
        let is_html = media_type.eq_ignore_ascii_case("text/html");
        let is_text = media_type
            .as_bytes()
            .get(..5)
            .is_some_and(|prefix| prefix.eq_ignore_ascii_case(b"text/"))
            && !is_sse
            && !is_html;
        if !is_json && !is_text {
            return false;
        }
        self.min_size.should_compress(response)
    }
}

/// HTTP response compression for API routes using gzip at level 4.
/// Gzip uses a fixed 32 KiB window per encoder, keeping memory bounded on
/// 512 MB / 1 GB Luna boxes when slow clients hold many responses open.
/// Embedded static assets still serve precompressed `.br` and `.gz` siblings
/// from `staticweb` with zero runtime compression cost.
pub fn compression_layer() -> CompressionLayer<ApiCompressionPredicate> {
    CompressionLayer::new()
        .gzip(true)
        .no_br()
        .no_deflate()
        .no_zstd()
        .quality(CompressionLevel::Precise(4))
        .compress_when(ApiCompressionPredicate::new())
}

#[cfg(test)]
mod compression_tests {
    use super::ApiCompressionPredicate;
    use axum::body::Body;
    use axum::http::{Response, StatusCode, header};
    use tower_http::compression::Predicate;

    #[test]
    fn compresses_json_and_text_above_threshold() {
        let pred = ApiCompressionPredicate::new();
        let large_json = Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, "application/json; charset=utf-8")
            .body(Body::from("x".repeat(512)))
            .unwrap();
        assert!(pred.should_compress(&large_json));

        let large_text = Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, "text/plain; charset=utf-8")
            .body(Body::from("a".repeat(1024)))
            .unwrap();
        assert!(pred.should_compress(&large_text));
    }

    #[test]
    fn skips_small_binary_downloads_streams_sse_and_websockets() {
        let pred = ApiCompressionPredicate::new();

        let small_json = Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from("{\"ok\":true}"))
            .unwrap();
        assert!(!pred.should_compress(&small_json));

        let binary = Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, "image/webp")
            .body(Body::from(vec![0u8; 4096]))
            .unwrap();
        assert!(!pred.should_compress(&binary));

        let download = Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, "application/json")
            .header(
                header::CONTENT_DISPOSITION,
                "attachment; filename=\"a.json\"",
            )
            .body(Body::from("x".repeat(4096)))
            .unwrap();
        assert!(!pred.should_compress(&download));

        let range_stream = Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, "text/plain")
            .header(header::ACCEPT_RANGES, "bytes")
            .body(Body::from("x".repeat(4096)))
            .unwrap();
        assert!(!pred.should_compress(&range_stream));

        let sse = Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, "text/event-stream")
            .body(Body::from("data: hello\n\n".repeat(100)))
            .unwrap();
        assert!(!pred.should_compress(&sse));

        let ws = Response::builder()
            .status(StatusCode::SWITCHING_PROTOCOLS)
            .body(Body::empty())
            .unwrap();
        assert!(!pred.should_compress(&ws));

        let with_etag = Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, "application/json")
            .header(header::ETAG, "\"0123456789abcdef\"")
            .body(Body::from("x".repeat(4096)))
            .unwrap();
        assert!(!pred.should_compress(&with_etag));

        let html = Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, "text/html; charset=utf-8")
            .body(Body::from("<p>hello</p>".repeat(200)))
            .unwrap();
        assert!(!pred.should_compress(&html));
    }
}
