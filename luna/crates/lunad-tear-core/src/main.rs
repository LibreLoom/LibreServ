mod tests;

use tear_host::{ErasedTest, serve_tests};

fn tests() -> Vec<Box<dyn ErasedTest>> {
    vec![
        Box::new(tests::path::PathMarkerTest),
        Box::new(tests::feed::FeedTest),
    ]
}

fn main() {
    if let Err(err) = serve_tests(tests()) {
        eprintln!("lunad-tear-core: {err}");
        std::process::exit(1);
    }
}
