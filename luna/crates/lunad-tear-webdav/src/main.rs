//! Tear host for the webdav suite.
//!
//! Add tests in `src/tests/`, register them in `tests()`, and run:
//!
//! ```sh
//! tear test luna/crates/lunad-tear-webdav/Cargo.toml
//! ```

mod tests;

use tear_host::{ErasedTest, serve_tests};

fn tests() -> Vec<Box<dyn ErasedTest>> {
    tests::all()
}

fn main() {
    if let Err(err) = serve_tests(tests()) {
        eprintln!("lunad-tear-webdav: {err}");
        std::process::exit(1);
    }
}
