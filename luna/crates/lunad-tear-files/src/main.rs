//! Tear host for the files suite.
//!
//! Add tests in `src/tests/`, register them in `tests()`, and run:
//!
//! ```sh
//! tear test luna/crates/lunad-tear-files/Cargo.toml
//! ```

mod tests;

use tear_host::{ErasedTest, serve_tests};

fn tests() -> Vec<Box<dyn ErasedTest>> {
    vec![
        Box::new(tests::FolderFileLifecycleTest),
        Box::new(tests::TrashRestorePurgeTest),
        Box::new(tests::CopyMoveJobsTest),
        Box::new(tests::SearchRecentsExcludedTest),
    ]
}

fn main() {
    if let Err(err) = serve_tests(tests()) {
        eprintln!("lunad-tear-files: {err}");
        std::process::exit(1);
    }
}
