use axum::body::Body;
use axum::http::{Response, StatusCode, header};
use include_dir::{Dir, include_dir};

static DIST: Dir = include_dir!("$CARGO_MANIFEST_DIR/web/dist");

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
    serve(path, None)
}

/// The page every public share link (`/s/{token}`) opens. The router matches
/// the link before it knows what the link is, so it passes no path and the
/// page must carry the respond policy itself: a form link may embed Stripe.
pub fn handle_share_page() -> Response<Body> {
    serve("", Some(CSP_RESPOND))
}

/// `policy` overrides the path-based choice of content policy.
fn serve(path: &str, policy: Option<&'static str>) -> Response<Body> {
    let path = path.trim_start_matches('/');
    let policy = policy.unwrap_or_else(|| csp_for(path));
    let asset = if path.is_empty() {
        DIST.get_file("index.html")
    } else {
        DIST.get_file(path)
    };
    let Some(file) = asset else {
        let Some(index) = DIST.get_file("index.html") else {
            return Response::builder()
                .status(StatusCode::NOT_FOUND)
                .header(header::CONTENT_TYPE, "text/plain; charset=utf-8")
                .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
                .body(Body::from("Luna web app not built"))
                .unwrap();
        };
        return html(index, policy);
    };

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
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, mime)
        .header(header::CACHE_CONTROL, cache)
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
        .header(header::X_FRAME_OPTIONS, "DENY")
        .header(header::CONTENT_SECURITY_POLICY, policy)
        .header(header::REFERRER_POLICY, "strict-origin-when-cross-origin")
        .body(Body::from(file.contents()))
        .unwrap()
}

fn html(file: &'static include_dir::File<'static>, policy: &'static str) -> Response<Body> {
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "text/html; charset=utf-8")
        .header(header::CACHE_CONTROL, "no-cache")
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
        .header(header::X_FRAME_OPTIONS, "DENY")
        .header(header::CONTENT_SECURITY_POLICY, policy)
        .header(header::REFERRER_POLICY, "strict-origin-when-cross-origin")
        .body(Body::from(file.contents()))
        .unwrap()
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
        let res = super::handle_share_page();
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
}
