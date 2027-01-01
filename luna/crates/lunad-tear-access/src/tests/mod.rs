//! Access Tear tests for member grants, share links and the public surface.

mod common;
mod concurrency;
mod grants;
mod links;
mod password;
mod uploads;

use tear_host::ErasedTest;

pub fn tests() -> Vec<Box<dyn ErasedTest>> {
    vec![
        Box::new(grants::MemberGrantLifecycle),
        Box::new(links::ShareLinkLifecycle),
        Box::new(password::ShareLinkPassword),
        Box::new(uploads::PublicUploadDropbox),
        Box::new(concurrency::GrantRemovalRace),
        Box::new(concurrency::LinkRemovalRace),
        Box::new(concurrency::PublicUploadRace),
    ]
}
