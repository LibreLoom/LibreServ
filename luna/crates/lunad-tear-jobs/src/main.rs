//! Tear host for the jobs suite.
//!
//! Add tests in `src/tests/`, register them in `tests()`, and run:
//!
//! ```sh
//! tear test luna/crates/lunad-tear-jobs/Cargo.toml
//! ```

use tear_host::{ErasedTest, serve_tests};

mod support;
mod tests;

fn tests() -> Vec<Box<dyn ErasedTest>> {
    tests::tests()
}

fn main() {
    if let Err(err) = serve_tests(tests()) {
        eprintln!("lunad-tear-jobs: {err}");
        std::process::exit(1);
    }
}
