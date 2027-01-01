//! Tear host for the uploads suite.
//!
//! Add tests in `src/tests/`, register them in `tests()`, and run:
//!
//! ```sh
//! tear test luna/crates/lunad-tear-uploads/Cargo.toml
//! ```

mod common;
mod tests;

use tear_host::{ErasedTest, serve_tests};

fn tests() -> Vec<Box<dyn ErasedTest>> {
    vec![
        Box::new(tests::lifecycle::UploadLifecycle),
        Box::new(tests::conflicts::UploadConflicts),
        Box::new(tests::validation::UploadValidation),
        Box::new(tests::permissions::UploadPermissions),
        Box::new(tests::concurrent_same_name::UploadConcurrentSameName),
        Box::new(tests::concurrent_chunks::UploadConcurrentChunks),
    ]
}

fn main() {
    if let Err(err) = serve_tests(tests()) {
        eprintln!("lunad-tear-uploads: {err}");
        std::process::exit(1);
    }
}
