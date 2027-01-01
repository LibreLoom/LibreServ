//! Serves the core Tear host smoke test.
//!
//! Domain test suites live in their own crates next to this one so they build
//! and run independently.

mod smoke;

use tear_host::{ErasedTest, serve_tests};

fn tests() -> Vec<Box<dyn ErasedTest>> {
    vec![Box::new(smoke::HostSmokeTest)]
}

fn main() {
    if let Err(err) = serve_tests(tests()) {
        eprintln!("lunad-tear-host: {err}");
        std::process::exit(1);
    }
}
