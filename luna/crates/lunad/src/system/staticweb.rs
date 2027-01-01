use std::collections::{HashMap, HashSet};
use std::sync::OnceLock;

use axum::body::Body;
use axum::http::{HeaderValue, Response, StatusCode, header};
use include_dir::{Dir, include_dir};
use serde::Deserialize;

static DIST: Dir = include_dir!("$CARGO_MANIFEST_DIR/web/dist");

#[derive(Deserialize)]
struct ManifestEntry {
    file: String,
    #[serde(default)]
    imports: Vec<String>,
}

/// Source paths of SPA pages that can be modulepreloaded from HTTP `Link`.
const ROUTE_PAGE_SOURCES: &[&str] = &[
    "src/pages/HomePage.jsx",
    "src/pages/FilesPage.jsx",
    "src/pages/FilePage.jsx",
    "src/pages/PhotosPage.jsx",
    "src/pages/SharedPage.jsx",
    "src/pages/SettingsPage.jsx",
    "src/pages/LoginPage.jsx",
    "src/pages/SetupPage.jsx",
    "src/pages/RecoveryWizardPage.jsx",
    "src/pages/PublicSharePage.jsx",
    "src/pages/InvitePage.jsx",
];

/// Map an SPA route path to its Vite manifest source key.
fn route_page_source(path: &str) -> Option<&'static str> {
    let clean = path.trim_matches('/');
    match clean {
        "" => Some("src/pages/HomePage.jsx"),
        "files" => Some("src/pages/FilesPage.jsx"),
        "photos" | "gallery" => Some("src/pages/PhotosPage.jsx"),
        "shared" => Some("src/pages/SharedPage.jsx"),
        "settings" => Some("src/pages/SettingsPage.jsx"),
        "login" => Some("src/pages/LoginPage.jsx"),
        "setup" => Some("src/pages/SetupPage.jsx"),
        "recover" => Some("src/pages/RecoveryWizardPage.jsx"),
        p if p.starts_with("files/") => Some("src/pages/FilePage.jsx"),
        p if p.starts_with("s/") => Some("src/pages/PublicSharePage.jsx"),
        p if p.starts_with("invite/") => Some("src/pages/InvitePage.jsx"),
        _ => None,
    }
}

/// True when a manifest asset path is safe to embed inside `<...>` of a `Link` header.
fn is_safe_asset_path(file: &str) -> bool {
    !file.is_empty()
        && !file.bytes().any(|b| {
            b <= 0x20 || b >= 0x7f || matches!(b, b'<' | b'>' | b',' | b';' | b'"' | b'\\')
        })
}

/// Parse a Vite `.vite/manifest.json` into prebuilt `Link` header values keyed
/// by page source path. Each entry includes the page chunk and its direct
/// `imports`, deduplicated in order.
fn parse_route_preloads(raw: &[u8]) -> HashMap<&'static str, HeaderValue> {
    let Ok(manifest) = serde_json::from_slice::<HashMap<String, ManifestEntry>>(raw) else {
        return HashMap::new();
    };
    let mut out = HashMap::new();
    for &source in ROUTE_PAGE_SOURCES {
        let Some(entry) = manifest.get(source) else {
            continue;
        };
        let mut seen = HashSet::new();
        let mut parts = Vec::new();
        let mut push_file = |file: &str| {
            let trimmed = file.trim_start_matches('/');
            if !is_safe_asset_path(trimmed) || !seen.insert(trimmed.to_string()) {
                return;
            }
            parts.push(format!("</{trimmed}>; rel=modulepreload; crossorigin"));
        };
        push_file(&entry.file);
        for import_key in &entry.imports {
            if let Some(imported) = manifest.get(import_key) {
                push_file(&imported.file);
            }
        }
        if !parts.is_empty()
            && let Ok(val) = HeaderValue::from_str(&parts.join(", "))
        {
            out.insert(source, val);
        }
    }
    out
}

fn route_preloads() -> &'static HashMap<&'static str, HeaderValue> {
    static PRELOADS: OnceLock<HashMap<&'static str, HeaderValue>> = OnceLock::new();
    PRELOADS.get_or_init(|| {
        DIST.get_file(".vite/manifest.json")
            .map(|file| parse_route_preloads(file.contents()))
            .unwrap_or_default()
    })
}

fn preload_link_for(path: &str) -> Option<&'static HeaderValue> {
    let source = route_page_source(path)?;
    route_preloads().get(source)
}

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

/// Serve the embedded Vite build with SPA fallback.
///
/// `/assets/*` files are immutable (hashed filenames) and cached for a year.
/// `index.html` and everything else is no-cache so updates are visible.
pub fn handle(path: &str) -> Response<Body> {
    serve(path, None, false, false)
}

/// [`handle`] with the client's accepted content codings: when the build
/// carries a precompressed `.br` (or `.gz`) sibling for a file and the
/// client accepts it, that sibling is served instead of the raw file.
pub fn handle_encoded(path: &str, accept_br: bool, accept_gz: bool) -> Response<Body> {
    serve(path, None, accept_br, accept_gz)
}

/// The page every public share link (`/s/{token}`) opens. The router matches
/// the link before it knows what the link is, so it passes a synthetic `/s/`
/// route path so both the respond CSP and `PublicSharePage` preloads apply.
pub fn handle_share_page(accept_br: bool, accept_gz: bool) -> Response<Body> {
    serve("s/share", Some(CSP_RESPOND), accept_br, accept_gz)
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

/// `policy` overrides the path-based choice of content policy.
fn serve(
    path: &str,
    policy: Option<&'static str>,
    accept_br: bool,
    accept_gz: bool,
) -> Response<Body> {
    let path = path.trim_start_matches('/');
    let policy = policy.unwrap_or_else(|| csp_for(path));
    let asset = if path.is_empty() {
        DIST.get_file("index.html")
    } else if path == ".vite" || path.starts_with(".vite/") {
        None
    } else {
        DIST.get_file(path)
    };
    let is_spa_html = path.is_empty() || path == "index.html" || asset.is_none();
    let mut response = if let Some(file) = asset {
        let mime = if path.is_empty() {
            "text/html; charset=utf-8".to_string()
        } else {
            mime_guess::from_path(path)
                .first_or_octet_stream()
                .to_string()
        };
        let cache = if path.starts_with("assets/") {
            "public, max-age=31536000, immutable"
        } else {
            "no-cache"
        };
        let dist_path = if path.is_empty() { "index.html" } else { path };
        encoded_with(file, dist_path, mime, cache, policy, accept_br, accept_gz)
    } else {
        let Some(index) = DIST.get_file("index.html") else {
            return Response::builder()
                .status(StatusCode::NOT_FOUND)
                .header(header::CONTENT_TYPE, "text/plain; charset=utf-8")
                .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
                .body(Body::from("Luna web app not built"))
                .unwrap();
        };
        encoded(index, "index.html", policy, accept_br, accept_gz)
    };
    if is_spa_html {
        let route_path = if path == "index.html" { "" } else { path };
        if let Some(link) = preload_link_for(route_path) {
            response.headers_mut().insert(header::LINK, link.clone());
        }
    }
    if is_invite_path(path) {
        response.headers_mut().insert(
            header::REFERRER_POLICY,
            header::HeaderValue::from_static("no-referrer"),
        );
        response.headers_mut().insert(
            header::CACHE_CONTROL,
            header::HeaderValue::from_static("no-store"),
        );
    }
    response
}

/// Serve `file` (at `dist_path` in the embedded build), preferring its
/// precompressed `.br` sibling, then `.gz`, when the client accepts them.
/// `Vary: Accept-Encoding` goes out whenever a sibling exists, accepted or
/// not, so caches never mix the variants.
fn encoded(
    file: &'static include_dir::File<'static>,
    dist_path: &str,
    policy: &'static str,
    accept_br: bool,
    accept_gz: bool,
) -> Response<Body> {
    encoded_with(
        file,
        dist_path,
        "text/html; charset=utf-8".to_string(),
        "no-cache",
        policy,
        accept_br,
        accept_gz,
    )
}

fn encoded_with(
    file: &'static include_dir::File<'static>,
    dist_path: &str,
    mime: String,
    cache: &str,
    policy: &'static str,
    accept_br: bool,
    accept_gz: bool,
) -> Response<Body> {
    let br = DIST.get_file(format!("{dist_path}.br"));
    let gz = DIST.get_file(format!("{dist_path}.gz"));
    let (body, coding): (&'static [u8], Option<&'static str>) = if accept_br && let Some(f) = br {
        (f.contents(), Some("br"))
    } else if accept_gz && let Some(f) = gz {
        (f.contents(), Some("gzip"))
    } else {
        (file.contents(), None)
    };
    let mut builder = Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, mime)
        .header(header::CACHE_CONTROL, cache)
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
        .header(header::X_FRAME_OPTIONS, "DENY")
        .header(header::CONTENT_SECURITY_POLICY, policy)
        .header(header::REFERRER_POLICY, "strict-origin-when-cross-origin");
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
    fn route_page_source_maps_all_spa_routes() {
        use super::route_page_source;
        assert_eq!(route_page_source(""), Some("src/pages/HomePage.jsx"));
        assert_eq!(route_page_source("/"), Some("src/pages/HomePage.jsx"));
        assert_eq!(route_page_source("/files"), Some("src/pages/FilesPage.jsx"));
        assert_eq!(
            route_page_source("/files/"),
            Some("src/pages/FilesPage.jsx")
        );
        assert_eq!(
            route_page_source("/files/d1"),
            Some("src/pages/FilePage.jsx")
        );
        assert_eq!(
            route_page_source("/files/d1/extra"),
            Some("src/pages/FilePage.jsx")
        );
        assert_eq!(
            route_page_source("/photos"),
            Some("src/pages/PhotosPage.jsx")
        );
        assert_eq!(
            route_page_source("/gallery"),
            Some("src/pages/PhotosPage.jsx")
        );
        assert_eq!(
            route_page_source("/shared"),
            Some("src/pages/SharedPage.jsx")
        );
        assert_eq!(
            route_page_source("/settings"),
            Some("src/pages/SettingsPage.jsx")
        );
        assert_eq!(route_page_source("/login"), Some("src/pages/LoginPage.jsx"));
        assert_eq!(route_page_source("/setup"), Some("src/pages/SetupPage.jsx"));
        assert_eq!(
            route_page_source("/recover"),
            Some("src/pages/RecoveryWizardPage.jsx")
        );
        assert_eq!(
            route_page_source("/s/abc123"),
            Some("src/pages/PublicSharePage.jsx")
        );
        assert_eq!(
            route_page_source("/invite/tok1"),
            Some("src/pages/InvitePage.jsx")
        );
        assert_eq!(route_page_source("/unknown-page"), None);
    }

    #[test]
    fn parse_route_preloads_builds_deduplicated_link_headers() {
        let manifest = br#"{
            "index.html": { "file": "assets/index-111.js", "imports": ["_vendor-222.js"] },
            "_vendor-222.js": { "file": "assets/vendor-222.js" },
            "_shared-333.js": { "file": "assets/shared-333.js" },
            "src/pages/HomePage.jsx": {
                "file": "assets/HomePage-aaa.js",
                "imports": ["_vendor-222.js", "_shared-333.js", "_vendor-222.js", "missing.js"]
            },
            "src/pages/FilesPage.jsx": {
                "file": "assets/FilesPage-bbb.js",
                "imports": ["index.html"]
            },
            "src/pages/PublicSharePage.jsx": {
                "file": "assets/PublicSharePage-ccc.js",
                "imports": []
            }
        }"#;
        let map = super::parse_route_preloads(manifest);
        assert_eq!(
            map.get("src/pages/HomePage.jsx").unwrap().to_str().unwrap(),
            "</assets/HomePage-aaa.js>; rel=modulepreload; crossorigin, </assets/vendor-222.js>; rel=modulepreload; crossorigin, </assets/shared-333.js>; rel=modulepreload; crossorigin"
        );
        assert_eq!(
            map.get("src/pages/FilesPage.jsx")
                .unwrap()
                .to_str()
                .unwrap(),
            "</assets/FilesPage-bbb.js>; rel=modulepreload; crossorigin, </assets/index-111.js>; rel=modulepreload; crossorigin"
        );
        assert_eq!(
            map.get("src/pages/PublicSharePage.jsx")
                .unwrap()
                .to_str()
                .unwrap(),
            "</assets/PublicSharePage-ccc.js>; rel=modulepreload; crossorigin"
        );
        assert!(!map.contains_key("src/pages/SettingsPage.jsx"));
    }

    #[test]
    fn parse_route_preloads_handles_invalid_or_empty_manifest() {
        assert!(super::parse_route_preloads(b"").is_empty());
        assert!(super::parse_route_preloads(b"not json").is_empty());
        assert!(super::parse_route_preloads(b"{}").is_empty());
    }
}
