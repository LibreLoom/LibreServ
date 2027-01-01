//! Tear host for the forms suite.
//!
//! Run with:
//!
//! ```sh
//! tear test luna/crates/lunad-tear-forms/Cargo.toml
//! ```

mod common;
mod tests;

use tear_host::{ErasedTest, serve_tests};

fn tests() -> Vec<Box<dyn ErasedTest>> {
    vec![
        Box::new(tests::FormLifecycleTest),
        Box::new(tests::FormValidationLimitsTest),
        Box::new(tests::FormFileUploadsTest),
        Box::new(tests::FormPermissionsTest),
        Box::new(tests::FormConcurrentCapTest),
    ]
}

fn main() {
    if let Err(err) = serve_tests(tests()) {
        eprintln!("lunad-tear-forms: {err}");
        std::process::exit(1);
    }
}
