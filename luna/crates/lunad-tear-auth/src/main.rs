//! Tear host for the auth suite.
//!
//! Add tests in `src/tests/`, register them in `tests()`, and run:
//!
//! ```sh
//! tear test luna/crates/lunad-tear-auth/Cargo.toml
//! ```

mod tests;

use tear_host::{ErasedTest, serve_tests};

fn tests() -> Vec<Box<dyn ErasedTest>> {
    vec![
        Box::new(tests::RoleMatrixTest),
        Box::new(tests::InviteLifecycleTest),
        Box::new(tests::DeviceTokenLifecycleTest),
        Box::new(tests::AuthCsrfTest),
    ]
}

fn main() {
    // Keep password breach checks off the real network in this dev suite.
    lunad::hibp::set_hibp_range_url("http://127.0.0.1:1/range/");
    if let Err(err) = serve_tests(tests()) {
        eprintln!("lunad-tear-auth: {err}");
        std::process::exit(1);
    }
}
