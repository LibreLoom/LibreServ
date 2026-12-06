# Vendored ureq 3.6.0

This is the published `ureq` 3.6.0 crate with one change: `rustls/tls12` is
removed from its `[dependencies.rustls]` feature list in `Cargo.toml`.

ureq 3.6.0 calls `with_protocol_versions(ALL_VERSIONS)`. In rustls, `ALL_VERSIONS`
contains TLS 1.2 only when the `tls12` feature is enabled. ureq enables that
feature for every user, so without this change every ureq request would still
offer TLS 1.2 even when the rest of the workspace compiles rustls without it.

Luna is TLS 1.3 only. With the feature removed, rustls builds `ALL_VERSIONS` as
TLS 1.3 alone and every ureq request stays on TLS 1.3. No source patch is
needed; keep this tiny diff when bumping the crate, and remove the vendor once
ureq exposes a protocol-version setting or stops enabling `tls12`.

Used through `[patch.crates-io]` in `luna/Cargo.toml` and
`luna/desktop/Cargo.toml`.
