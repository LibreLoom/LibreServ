//! Tear tests for lunad's WebDAV surface.

pub mod auth;
pub mod common;
pub mod concurrency;
pub mod file_ops;
pub mod grants;

pub fn all() -> Vec<Box<dyn tear_host::ErasedTest>> {
    vec![
        Box::new(auth::DavAuthTest),
        Box::new(auth::DavPreSetupTest),
        Box::new(file_ops::DavFileOpsTest),
        Box::new(grants::DavGrantsTest),
        Box::new(concurrency::DavConcurrencyTest),
    ]
}
