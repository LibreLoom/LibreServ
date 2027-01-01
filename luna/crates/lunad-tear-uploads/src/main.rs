//! Tear host for the uploads suite.
//!
//! Add tests in `src/tests/`, register them in `tests()`, and run:
//!
//! ```sh
//! tear test luna/crates/lunad-tear-uploads/Cargo.toml
//! ```

use tear_host::{ErasedTest, serve_tests};

fn tests() -> Vec<Box<dyn ErasedTest>> {
    Vec::new()
}

fn main() {
    if let Err(err) = serve_tests(tests()) {
        eprintln!("lunad-tear-uploads: {err}");
        std::process::exit(1);
    }
}
