use std::collections::HashMap;
use std::sync::{OnceLock, RwLock};

use axum::body::Body;
use axum::http::{HeaderMap, HeaderValue, Response, StatusCode, header};
use include_dir::{Dir, include_dir};
use sha2::{Digest, Sha256};

static DIST: Dir = include_dir!("$CARGO_MANIFEST_DIR/web/dist");

const CACHE_IMMUTABLE: &str = "public, max-age=31536000, immutable";
const CACHE_FONT: &str = "public, max-age=604800, stale-while-revalidate=2592000";
const CACHE_FAVICON: &str = "public, max-age=86400";
const CACHE_NO_CACHE: &str = "no-cache";

/// The embedded SPA's content policy. `'unsafe-inline'` script/style covers
/// the favicon theme script in index.html and Vite's injected styles;
/// `'wasm-unsafe-eval'` lets the forms SQLite editor compile its bundled
/// sql.js wasm; `blob:` covers foliate reader iframes and the x2t office
/// workers; OSM tiles are the only remote images. The two video hosts are
/// frame sources only, for the form video block.
const CSP_APP: &str = "default-src 'self'; script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data: https://*.tile.openstreetmap.org; media-src 'self' blob:; font-src 'self' data:; connect-src 'self' ws: wss:; worker-src 'self' blob:; frame-src 'self' blob: https://www.youtube-nocookie.com https://player.vimeo.com; frame-ancestors 'none'; base-uri 'self'; form-action 'self'";

/// The public respond-link policy (`/s/{token}`). It is `CSP_APP` plus the
/// Stripe.js sources the embedded Payment Element needs: the script itself,
/// its iframes (`js.stripe.com` and `hooks.stripe.com`), and its API calls.
/// Member app pages never get these sources.
const CSP_RESPOND: &str = "default-src 'self'; script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval' https://js.stripe.com; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data: https://*.tile.openstreetmap.org; media-src 'self' blob:; font-src 'self' data:; connect-src 'self' ws: wss: https://api.stripe.com https://*.stripe.com; worker-src 'self' blob:; frame-src 'self' blob: https://www.youtube-nocookie.com https://player.vimeo.com https://js.stripe.com https://hooks.stripe.com; frame-ancestors 'none'; base-uri 'self'; form-action 'self'";

/// True when `path` (with or without its leading slash) is a respond link.
fn is_respond_path(path: &str) -> bool {
    path.trim_start_matches('/').starts_with("s/")
}

/// True when `path` serves an invitation page HTML. The URL holds the bearer
/// token, so the page must not send `Referer` on same-origin navigation or be
/// stored by a cache.
fn is_invite_path(path: &str) -> bool {
    let path = path.trim_start_matches('/');
    path == "invite" || path.starts_with("invite/")
}

/// The content policy for a response served at `path`.
fn csp_for(path: &str) -> &'static str {
    if is_respond_path(path) {
        CSP_RESPOND
    } else {
        CSP_APP
    }
}

/// True when the embedded web build holds at least one file under `dir`.
pub fn has_files_under(dir: &str) -> bool {
    fn any_file(d: &Dir<'_>) -> bool {
        d.files().next().is_some() || d.dirs().any(any_file)
    }
    DIST.get_dir(dir).is_some_and(any_file)
}

/// True when the embedded build has a hashed `assets/` file like
/// `{prefix}<hash>{suffix}` — how Vite names a `manualChunks` entry.
pub fn has_asset_named(prefix: &str, suffix: &str) -> bool {
    DIST.get_dir("assets").is_some_and(|d| {
        d.files().any(|f| {
            f.path()
                .file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|n| n.starts_with(prefix) && n.ends_with(suffix))
        })
    })
}

fn is_favicon_svg(path: &str) -> bool {
    !path.contains('/') && path.starts_with("favicon") && path.ends_with(".svg")
}

/// Cache policy for a normalized embedded path (no leading slash).
fn cache_control_for(path: &str) -> &'static str {
    if path.starts_with("assets/") {
        CACHE_IMMUTABLE
    } else if path.starts_with("fonts/") || path.starts_with("excalidraw/fonts/") {
        CACHE_FONT
    } else if is_favicon_svg(path) {
        CACHE_FAVICON
    } else {
        CACHE_NO_CACHE
    }
}

/// Strong quoted ETag for an embedded file, distinct per content coding as
/// required by RFC 9110. Truncated SHA-256 of the raw embedded bytes is
/// computed once per file and cached for the lifetime of the process.
fn etag_for(raw_bytes: &'static [u8], coding: Option<&'static str>) -> HeaderValue {
    static HASH_CACHE: OnceLock<RwLock<HashMap<(usize, usize), String>>> = OnceLock::new();
    let cache = HASH_CACHE.get_or_init(|| RwLock::new(HashMap::new()));
    let key = (raw_bytes.as_ptr() as usize, raw_bytes.len());
    let hex = {
        let guard = cache.read().unwrap_or_else(|e| e.into_inner());
        guard.get(&key).cloned()
    }
    .unwrap_or_else(|| {
        let digest = Sha256::digest(raw_bytes);
        let mut hex = String::with_capacity(16);
        for byte in &digest[..8] {
            use std::fmt::Write as _;
            let _ = write!(&mut hex, "{byte:02x}");
        }
        let mut guard = cache.write().unwrap_or_else(|e| e.into_inner());
        guard.entry(key).or_insert(hex).clone()
    });
    let tag = match coding {
        Some("br") => format!("\"{hex}-br\""),
        Some("gzip") => format!("\"{hex}-gz\""),
        _ => format!("\"{hex}\""),
    };
    HeaderValue::from_str(&tag).expect("ASCII hex ETag")
}

/// Combine all `If-None-Match` header values into one comma-separated string,
/// matching RFC 9110 multi-header folding.
pub fn if_none_match_header(headers: &HeaderMap) -> Option<String> {
    let mut joined = String::new();
    for value in headers.get_all(header::IF_NONE_MATCH) {
        let Ok(s) = value.to_str() else { continue };
        let s = s.trim();
        if s.is_empty() {
            continue;
        }
        if !joined.is_empty() {
            joined.push_str(", ");
        }
        joined.push_str(s);
    }
    (!joined.is_empty()).then_some(joined)
}

/// True for `If-None-Match: *`, a comma-separated list containing the ETag,
/// or its weak form (`W/"..."`).
fn if_none_match_matches(header: Option<&str>, etag: &str) -> bool {
    let Some(list) = header else {
        return false;
    };
    list.split(',').any(|candidate| {
        let candidate = candidate.trim();
        candidate == "*" || candidate == etag || candidate.strip_prefix("W/") == Some(etag)
    })
}

/// Serve the embedded Vite build with SPA fallback.
///
/// `/assets/*` files are immutable (hashed filenames) and cached for a year.
/// `/fonts/*` and `/excalidraw/fonts/*` are cached for a week with stale
/// revalidation, `/favicon*.svg` for a day, and `index.html` stays `no-cache`
/// with ETag revalidation so updates appear right away.
pub fn handle(path: &str) -> Response<Body> {
    serve(path, None, false, false, None)
}

/// [`handle`] with the client's accepted content codings: when the build
/// carries a precompressed `.br` (or `.gz`) sibling for a file and the
/// client accepts it, that sibling is served instead of the raw file.
pub fn handle_encoded(path: &str, accept_br: bool, accept_gz: bool) -> Response<Body> {
    serve(path, None, accept_br, accept_gz, None)
}

/// [`handle_encoded`] with `If-None-Match` validation returning `304 Not
/// Modified` when the client already holds the current embedded bytes.
pub fn handle_conditional(
    path: &str,
    accept_br: bool,
    accept_gz: bool,
    if_none_match: Option<&str>,
) -> Response<Body> {
    serve(path, None, accept_br, accept_gz, if_none_match)
}

/// Serve an exact embedded file without SPA fallback. Returns `None` when
/// `path` is not present in `DIST`, so callers such as EuroOffice font
/// dispatch can return `404` even when `If-None-Match: *` is sent.
pub fn handle_exact_conditional(
    path: &str,
    accept_br: bool,
    accept_gz: bool,
    if_none_match: Option<&str>,
) -> Option<Response<Body>> {
    let path = path.trim_start_matches('/');
    if path.is_empty() {
        return None;
    }
    let file = DIST.get_file(path)?;
    let policy = csp_for(path);
    let invite = is_invite_path(path);
    let mime = mime_guess::from_path(path)
        .first_or_octet_stream()
        .to_string();
    let cache = if invite {
        "no-store"
    } else {
        cache_control_for(path)
    };
    let mut response = encoded_with(
        file,
        path,
        ServeOptions {
            mime,
            cache,
            policy,
            accept_br,
            accept_gz,
            allow_etag: !invite,
            if_none_match: if invite { None } else { if_none_match },
        },
    );
    if invite {
        response.headers_mut().insert(
            header::REFERRER_POLICY,
            HeaderValue::from_static("no-referrer"),
        );
        response
            .headers_mut()
            .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    }
    Some(response)
}

/// The page every public share link (`/s/{token}`) opens. The router matches
/// the link before it knows what the link is, so it passes no path and the
/// page must carry the respond policy itself: a form link may embed Stripe.
pub fn handle_share_page(accept_br: bool, accept_gz: bool) -> Response<Body> {
    handle_share_page_conditional(accept_br, accept_gz, None)
}

/// [`handle_share_page`] with `If-None-Match` validation. Always includes
/// `Accept` in `Vary` (alongside `Accept-Encoding` when precompressed siblings
/// exist) because `/s/{token}` serves HTML or JSON/files at the same URL
/// depending on the request's `Accept` header.
pub fn handle_share_page_conditional(
    accept_br: bool,
    accept_gz: bool,
    if_none_match: Option<&str>,
) -> Response<Body> {
    let mut res = serve("", Some(CSP_RESPOND), accept_br, accept_gz, if_none_match);
    let vary = if res.headers().contains_key(header::VARY) {
        HeaderValue::from_static("Accept, Accept-Encoding")
    } else {
        HeaderValue::from_static("Accept")
    };
    res.headers_mut().insert(header::VARY, vary);
    res
}

/// True when an `Accept-Encoding` value accepts `token`. An explicit entry
/// for the token decides on its own (`;q=0` refuses it, even beside a `*`);
/// the wildcard applies only when no explicit entry is present.
pub fn accepts_coding(value: Option<&str>, token: &str) -> bool {
    /// `(name, refused)` per comma part, with `q` parsed tolerantly
    /// (`Q=0`, `q = 0` count as refusals too).
    fn entries(value: &str) -> impl Iterator<Item = (String, bool)> + '_ {
        value.split(',').map(|part| {
            let mut it = part.split(';');
            let name = it.next().unwrap_or("").trim().to_string();
            let refused = it.any(|p| {
                let Some((k, v)) = p.split_once('=') else {
                    return false;
                };
                if !k.trim().eq_ignore_ascii_case("q") {
                    return false;
                }
                let v = v.trim();
                v == "0"
                    || v.strip_prefix("0.")
                        .is_some_and(|rest| rest.chars().all(|c| c == '0'))
            });
            (name, refused)
        })
    }
    value.is_some_and(|v| {
        let mut wildcard: Option<bool> = None;
        for (name, refused) in entries(v) {
            if name.eq_ignore_ascii_case(token) {
                return !refused;
            }
            if name == "*" {
                wildcard = Some(!refused);
            }
        }
        wildcard.unwrap_or(false)
    })
}

struct ServeOptions<'a> {
    mime: String,
    cache: &'static str,
    policy: &'static str,
    accept_br: bool,
    accept_gz: bool,
    allow_etag: bool,
    if_none_match: Option<&'a str>,
}

/// `policy` overrides the path-based choice of content policy.
fn serve(
    path: &str,
    policy: Option<&'static str>,
    accept_br: bool,
    accept_gz: bool,
    if_none_match: Option<&str>,
) -> Response<Body> {
    let path = path.trim_start_matches('/');
    let policy = policy.unwrap_or_else(|| csp_for(path));
    let invite = is_invite_path(path);
    let asset = if path.is_empty() {
        DIST.get_file("index.html")
    } else {
        DIST.get_file(path)
    };
    let mut response = if let Some(file) = asset {
        let mime = if path.is_empty() {
            "text/html; charset=utf-8".to_string()
        } else {
            mime_guess::from_path(path)
                .first_or_octet_stream()
                .to_string()
        };
        let cache = if invite {
            "no-store"
        } else {
            cache_control_for(path)
        };
        let dist_path = if path.is_empty() { "index.html" } else { path };
        encoded_with(
            file,
            dist_path,
            ServeOptions {
                mime,
                cache,
                policy,
                accept_br,
                accept_gz,
                allow_etag: !invite,
                if_none_match: if invite { None } else { if_none_match },
            },
        )
    } else {
        let Some(index) = DIST.get_file("index.html") else {
            return Response::builder()
                .status(StatusCode::NOT_FOUND)
                .header(header::CONTENT_TYPE, "text/plain; charset=utf-8")
                .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
                .body(Body::from("Luna web app not built"))
                .unwrap();
        };
        encoded_with(
            index,
            "index.html",
            ServeOptions {
                mime: "text/html; charset=utf-8".to_string(),
                cache: if invite { "no-store" } else { CACHE_NO_CACHE },
                policy,
                accept_br,
                accept_gz,
                allow_etag: !invite,
                if_none_match: if invite { None } else { if_none_match },
            },
        )
    };
    if invite {
        response.headers_mut().insert(
            header::REFERRER_POLICY,
            HeaderValue::from_static("no-referrer"),
        );
        response
            .headers_mut()
            .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    }
    response
}

/// Serve `file` (at `dist_path` in the embedded build), preferring its
/// precompressed `.br` sibling, then `.gz`, when the client accepts them.
/// `Vary: Accept-Encoding` goes out whenever a sibling exists, accepted or
/// not, so caches never mix the variants.
fn encoded_with(
    file: &'static include_dir::File<'static>,
    dist_path: &str,
    opts: ServeOptions<'_>,
) -> Response<Body> {
    let br = DIST.get_file(format!("{dist_path}.br"));
    let gz = DIST.get_file(format!("{dist_path}.gz"));
    let (body, coding): (&'static [u8], Option<&'static str>) = if opts.accept_br
        && let Some(f) = br
    {
        (f.contents(), Some("br"))
    } else if opts.accept_gz
        && let Some(f) = gz
    {
        (f.contents(), Some("gzip"))
    } else {
        (file.contents(), None)
    };
    let etag = opts.allow_etag.then(|| etag_for(file.contents(), coding));
    if let Some(ref etag_val) = etag
        && let Ok(etag_str) = etag_val.to_str()
        && if_none_match_matches(opts.if_none_match, etag_str)
    {
        let mut builder = Response::builder()
            .status(StatusCode::NOT_MODIFIED)
            .header(header::ETAG, etag_val)
            .header(header::CACHE_CONTROL, opts.cache)
            .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
            .header(header::X_FRAME_OPTIONS, "DENY")
            .header(header::CONTENT_SECURITY_POLICY, opts.policy)
            .header(header::REFERRER_POLICY, "strict-origin-when-cross-origin");
        if br.is_some() || gz.is_some() {
            builder = builder.header(header::VARY, "Accept-Encoding");
        }
        return builder.body(Body::empty()).unwrap();
    }
    let mut builder = Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, opts.mime)
        .header(header::CACHE_CONTROL, opts.cache)
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
        .header(header::X_FRAME_OPTIONS, "DENY")
        .header(header::CONTENT_SECURITY_POLICY, opts.policy)
        .header(header::REFERRER_POLICY, "strict-origin-when-cross-origin");
    if let Some(etag_val) = etag {
        builder = builder.header(header::ETAG, etag_val);
    }
    if br.is_some() || gz.is_some() {
        builder = builder.header(header::VARY, "Accept-Encoding");
    }
    if let Some(c) = coding {
        builder = builder.header(header::CONTENT_ENCODING, c);
    }
    builder.body(Body::from(body)).unwrap()
}

#[cfg(test)]
mod tests {
    #[test]
    fn serves_index_at_root() {
        let res = super::handle("");
        assert_eq!(res.status(), axum::http::StatusCode::OK);
        assert!(
            res.headers()
                .get("content-type")
                .unwrap()
                .to_str()
                .unwrap()
                .starts_with("text/html")
        );
        assert_eq!(
            res.headers()
                .get("referrer-policy")
                .unwrap()
                .to_str()
                .unwrap(),
            "strict-origin-when-cross-origin"
        );
        let csp = res
            .headers()
            .get("content-security-policy")
            .unwrap()
            .to_str()
            .unwrap();
        assert!(csp.contains("default-src 'self'"));
        assert!(csp.contains("frame-ancestors 'none'"));
    }

    #[test]
    fn stripe_sources_only_on_respond_paths() {
        let respond = super::csp_for("/s/abc123");
        assert!(respond.contains(
            "script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval' https://js.stripe.com"
        ));
        assert!(respond.contains(
            "frame-src 'self' blob: https://www.youtube-nocookie.com https://player.vimeo.com https://js.stripe.com https://hooks.stripe.com"
        ));
        assert!(
            respond.contains(
                "connect-src 'self' ws: wss: https://api.stripe.com https://*.stripe.com"
            )
        );
        assert!(respond.contains("frame-ancestors 'none'"));

        assert!(!super::csp_for("").contains("stripe"));
        assert!(!super::csp_for("/").contains("stripe"));
        assert!(!super::csp_for("/files/notes.txt").contains("stripe"));
    }

    #[test]
    fn share_page_carries_stripe_and_video_sources() {
        // `public_root` serves every `/s/{token}` page through this call; it
        // passes no path, so the policy cannot depend on one.
        let res = super::handle_share_page(false, false);
        let csp = res
            .headers()
            .get("content-security-policy")
            .unwrap()
            .to_str()
            .unwrap();
        assert!(csp.contains("https://js.stripe.com"));
        assert!(csp.contains(
            "frame-src 'self' blob: https://www.youtube-nocookie.com https://player.vimeo.com"
        ));
        let app = super::handle("");
        let app_csp = app
            .headers()
            .get("content-security-policy")
            .unwrap()
            .to_str()
            .unwrap();
        assert!(app_csp.contains("https://www.youtube-nocookie.com"));
        assert!(app_csp.contains("https://player.vimeo.com"));
        assert!(!app_csp.contains("stripe"));
    }

    #[test]
    fn accepts_coding_parses_tokens() {
        use super::accepts_coding;
        assert!(accepts_coding(Some("gzip, deflate, br"), "br"));
        assert!(accepts_coding(Some("gzip;q=1.0, br;q=0.8"), "gzip"));
        assert!(accepts_coding(Some("*"), "br"));
        assert!(!accepts_coding(Some("gzip"), "br"));
        assert!(!accepts_coding(Some("br;q=0"), "br"));
        assert!(!accepts_coding(Some("br;q=0.0"), "br"));
        // An explicit refusal wins over a wildcard; an explicit acceptance
        // wins over a wildcard refusal.
        assert!(!accepts_coding(Some("br;q=0, *"), "br"));
        assert!(!accepts_coding(Some("gzip;q=0, *;q=1"), "gzip"));
        assert!(accepts_coding(Some("*;q=0, br"), "br"));
        assert!(!accepts_coding(Some("*;q=0"), "br"));
        assert!(!accepts_coding(Some("BR ; Q = 0 , gzip"), "br"));
        assert!(!accepts_coding(None, "gzip"));
        // A token that merely contains the coding name is not the coding.
        assert!(!accepts_coding(Some("xbr-web"), "br"));
    }

    #[test]
    fn encoded_serving_prefers_precompressed_sibling_when_present() {
        // The build's precompress step writes index.html.br/.gz. When they
        // are embedded, a client accepting br gets that variant; without
        // the siblings every variant is the raw file with no coding header.
        let has_br = super::DIST.get_file("index.html.br").is_some();
        let has_gz = super::DIST.get_file("index.html.gz").is_some();
        let res = super::handle_encoded("", true, true);
        if has_br {
            assert_eq!(res.headers().get("content-encoding").unwrap(), "br");
            assert_eq!(res.headers().get("vary").unwrap(), "Accept-Encoding");
        } else if has_gz {
            assert_eq!(res.headers().get("content-encoding").unwrap(), "gzip");
        } else {
            assert!(res.headers().get("content-encoding").is_none());
        }
        // Raw requests never claim a coding, whatever the build carries.
        let raw = super::handle_encoded("", false, false);
        assert!(raw.headers().get("content-encoding").is_none());
        if has_br || has_gz {
            assert_eq!(raw.headers().get("vary").unwrap(), "Accept-Encoding");
        }
    }

    #[test]
    fn invite_pages_never_leak_the_token_in_referer_or_a_cache() {
        for path in ["/invite/abc123", "/invite/"] {
            let res = super::handle_encoded(path, false, false);
            assert_eq!(res.status(), axum::http::StatusCode::OK);
            assert_eq!(res.headers().get("referrer-policy").unwrap(), "no-referrer");
            assert_eq!(res.headers().get("cache-control").unwrap(), "no-store");
            assert!(
                res.headers()
                    .get("content-type")
                    .unwrap()
                    .to_str()
                    .unwrap()
                    .starts_with("text/html")
            );
        }
        let app = super::handle("");
        assert_eq!(
            app.headers().get("referrer-policy").unwrap(),
            "strict-origin-when-cross-origin"
        );
        assert_eq!(app.headers().get("cache-control").unwrap(), "no-cache");
    }

    #[test]
    fn handle_sends_stripe_csp_only_for_respond_path() {
        let respond = super::handle("/s/abc123");
        let respond_csp = respond
            .headers()
            .get("content-security-policy")
            .unwrap()
            .to_str()
            .unwrap();
        assert!(respond_csp.contains("https://js.stripe.com"));

        let app = super::handle("");
        let app_csp = app
            .headers()
            .get("content-security-policy")
            .unwrap()
            .to_str()
            .unwrap();
        assert!(!app_csp.contains("stripe"));
    }

    #[test]
    fn cache_control_caches_fonts_and_favicons_but_not_index() {
        assert_eq!(
            super::cache_control_for("fonts/FreeMono.woff2"),
            "public, max-age=604800, stale-while-revalidate=2592000"
        );
        assert_eq!(
            super::cache_control_for("excalidraw/fonts/Assistant-Regular.woff2"),
            "public, max-age=604800, stale-while-revalidate=2592000"
        );
        assert_eq!(
            super::cache_control_for("favicon.svg"),
            "public, max-age=86400"
        );
        assert_eq!(
            super::cache_control_for("favicon-dark.svg"),
            "public, max-age=86400"
        );
        assert_eq!(
            super::cache_control_for("assets/app-abc123.js"),
            "public, max-age=31536000, immutable"
        );
        assert_eq!(super::cache_control_for("index.html"), "no-cache");
        assert_eq!(super::cache_control_for(""), "no-cache");
        assert_eq!(super::cache_control_for("sub/favicon.svg"), "no-cache");

        // When the web build is embedded, verify the live font response carries
        // the long max-age header and an ETag.
        if let Some(fonts_dir) = super::DIST.get_dir("fonts")
            && let Some(font) = fonts_dir.files().next()
        {
            let path = format!("/{}", font.path().display());
            let res = super::handle_conditional(&path, false, false, None);
            assert_eq!(res.status(), axum::http::StatusCode::OK);
            assert_eq!(
                res.headers().get("cache-control").unwrap(),
                "public, max-age=604800, stale-while-revalidate=2592000"
            );
            assert!(res.headers().get("etag").is_some());
        }
    }

    #[tokio::test]
    async fn conditional_if_none_match_returns_304_with_empty_body() {
        use axum::body::to_bytes;

        let initial = super::handle_conditional("", false, false, None);
        assert_eq!(initial.status(), axum::http::StatusCode::OK);
        assert_eq!(initial.headers().get("cache-control").unwrap(), "no-cache");
        let etag = initial
            .headers()
            .get("etag")
            .expect("index.html must carry an ETag")
            .to_str()
            .unwrap()
            .to_string();
        assert!(etag.starts_with('"') && etag.ends_with('"'));
        let initial_vary = initial.headers().get("vary").cloned();
        let initial_body = to_bytes(initial.into_body(), usize::MAX).await.unwrap();
        assert!(!initial_body.is_empty());

        // Matching ETag returns 304 Not Modified with an empty body and
        // preserves ETag, Cache-Control, Vary, and security headers.
        let not_modified = super::handle_conditional("", false, false, Some(&etag));
        assert_eq!(not_modified.status(), axum::http::StatusCode::NOT_MODIFIED);
        assert_eq!(not_modified.headers().get("etag").unwrap(), &etag);
        assert_eq!(
            not_modified.headers().get("cache-control").unwrap(),
            "no-cache"
        );
        assert_eq!(not_modified.headers().get("vary"), initial_vary.as_ref());
        assert_eq!(
            not_modified
                .headers()
                .get("x-content-type-options")
                .unwrap(),
            "nosniff"
        );
        assert_eq!(
            not_modified.headers().get("x-frame-options").unwrap(),
            "DENY"
        );
        assert!(
            not_modified
                .headers()
                .get("content-security-policy")
                .is_some()
        );
        assert_eq!(
            not_modified.headers().get("referrer-policy").unwrap(),
            "strict-origin-when-cross-origin"
        );
        let empty = to_bytes(not_modified.into_body(), usize::MAX)
            .await
            .unwrap();
        assert!(empty.is_empty());

        // Weak and list forms match per RFC 9110.
        let weak = format!("W/{etag}");
        assert_eq!(
            super::handle_conditional("", false, false, Some(&weak)).status(),
            axum::http::StatusCode::NOT_MODIFIED
        );
        let list = format!("\"other\", {etag}");
        assert_eq!(
            super::handle_conditional("", false, false, Some(&list)).status(),
            axum::http::StatusCode::NOT_MODIFIED
        );

        // Mismatched ETag returns 200 OK with the full body.
        let mismatch = super::handle_conditional("", false, false, Some("\"0000000000000000\""));
        assert_eq!(mismatch.status(), axum::http::StatusCode::OK);
        assert_eq!(mismatch.headers().get("etag").unwrap(), &etag);
        let mismatch_body = to_bytes(mismatch.into_body(), usize::MAX).await.unwrap();
        assert_eq!(mismatch_body, initial_body);
    }

    #[test]
    fn invite_pages_never_emit_etag_or_return_304() {
        let index_etag = super::handle("")
            .headers()
            .get("etag")
            .unwrap()
            .to_str()
            .unwrap()
            .to_string();
        for path in ["/invite/abc123", "/invite/"] {
            for inm in [None, Some("*"), Some(index_etag.as_str())] {
                let res = super::handle_conditional(path, false, false, inm);
                assert_eq!(res.status(), axum::http::StatusCode::OK);
                assert_eq!(res.headers().get("cache-control").unwrap(), "no-store");
                assert_eq!(res.headers().get("referrer-policy").unwrap(), "no-referrer");
                assert!(
                    res.headers().get("etag").is_none(),
                    "invite path {path} must not emit an ETag"
                );
            }
        }
    }

    #[tokio::test]
    async fn exact_conditional_serves_existing_asset_and_returns_none_when_missing() {
        use axum::body::to_bytes;

        // Missing paths must return None even when If-None-Match: * is set.
        assert!(
            super::handle_exact_conditional("/fonts/does-not-exist.woff2", true, true, None)
                .is_none()
        );
        assert!(
            super::handle_exact_conditional("/fonts/does-not-exist.woff2", true, true, Some("*"))
                .is_none()
        );
        assert!(super::handle_exact_conditional("", false, false, None).is_none());

        // Existing embedded file returns 200 with ETag, and 304 with empty body on match.
        let initial = super::handle_exact_conditional("/index.html", false, false, None)
            .expect("index.html is always embedded");
        assert_eq!(initial.status(), axum::http::StatusCode::OK);
        let etag = initial
            .headers()
            .get("etag")
            .unwrap()
            .to_str()
            .unwrap()
            .to_string();

        let not_modified =
            super::handle_exact_conditional("/index.html", false, false, Some(&etag))
                .expect("index.html exists");
        assert_eq!(not_modified.status(), axum::http::StatusCode::NOT_MODIFIED);
        let body = to_bytes(not_modified.into_body(), usize::MAX)
            .await
            .unwrap();
        assert!(body.is_empty());
    }

    #[test]
    fn if_none_match_header_joins_multiple_headers() {
        use axum::http::{HeaderMap, HeaderValue, header};

        let mut headers = HeaderMap::new();
        assert_eq!(super::if_none_match_header(&headers), None);

        headers.append(header::IF_NONE_MATCH, HeaderValue::from_static("\"aaa\""));
        headers.append(header::IF_NONE_MATCH, HeaderValue::from_static("\"bbb\""));
        let joined = super::if_none_match_header(&headers).unwrap();
        assert_eq!(joined, "\"aaa\", \"bbb\"");
        assert!(super::if_none_match_matches(Some(&joined), "\"bbb\""));
        assert!(!super::if_none_match_matches(Some(&joined), "\"ccc\""));
    }

    #[test]
    fn share_page_varies_on_accept_for_200_and_304() {
        let has_precompressed = super::DIST.get_file("index.html.br").is_some()
            || super::DIST.get_file("index.html.gz").is_some();
        let expected_vary = if has_precompressed {
            "Accept, Accept-Encoding"
        } else {
            "Accept"
        };

        let ok = super::handle_share_page_conditional(false, false, None);
        assert_eq!(ok.status(), axum::http::StatusCode::OK);
        assert_eq!(ok.headers().get("vary").unwrap(), expected_vary);
        let etag = ok
            .headers()
            .get("etag")
            .unwrap()
            .to_str()
            .unwrap()
            .to_string();

        let not_modified = super::handle_share_page_conditional(false, false, Some(&etag));
        assert_eq!(not_modified.status(), axum::http::StatusCode::NOT_MODIFIED);
        assert_eq!(not_modified.headers().get("vary").unwrap(), expected_vary);
    }
}
