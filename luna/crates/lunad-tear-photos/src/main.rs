//! Tear host for the photos suite.
//!
//! Add tests in `src/tests/`, register them in `tests()`, and run:
//!
//! ```sh
//! tear test luna/crates/lunad-tear-photos/Cargo.toml
//! ```

mod tests;

use tear_host::{ErasedTest, serve_tests};

fn tests() -> Vec<Box<dyn ErasedTest>> {
    vec![
        Box::new(tests::timeline::TimelineIndexTest),
        Box::new(tests::albums::AlbumsLifecycleTest),
        Box::new(tests::people::PeopleGuardsTest),
        Box::new(tests::consistency_race::ConsistencyRaceTest),
    ]
}

fn main() {
    if let Err(err) = serve_tests(tests()) {
        eprintln!("lunad-tear-photos: {err}");
        std::process::exit(1);
    }
}
