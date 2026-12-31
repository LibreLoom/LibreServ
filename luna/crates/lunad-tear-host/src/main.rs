//! Serves the `lunad` Tear tests over the host protocol.
//!
//! Tests are added as modules under `src/tests/` and registered in `tests()`.
//! There are none yet; run this host with:
//!
//! ```sh
//! tear test luna/crates/lunad-tear-host/Cargo.toml
//! ```

use tear_host::{ErasedTest, serve_tests};

fn tests() -> Vec<Box<dyn ErasedTest>> {
    Vec::new()
}

fn main() {
    if let Err(err) = serve_tests(tests()) {
        eprintln!("lunad-tear-host: {err}");
        std::process::exit(1);
    }
}
