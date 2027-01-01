//! Tear host for the office suite.
//!
//! Add tests in `src/tests/`, register them in `tests()`, and run:
//!
//! ```sh
//! tear test luna/crates/lunad-tear-office/Cargo.toml
//! ```

mod tests {
    mod mailbak;
    mod notices;
    mod office;
    mod system;

    use tear_host::ErasedTest;

    pub fn all() -> Vec<Box<dyn ErasedTest>> {
        vec![
            Box::new(office::OfficeSessionAccess),
            Box::new(office::OfficeBundleHistory),
            Box::new(mailbak::MailbakDeletes),
            Box::new(mailbak::MailbakGuards),
            Box::new(notices::NoticesPerUser),
            Box::new(system::HealthStorage),
            Box::new(system::NetworkUpdates),
            Box::new(system::FreshSetupGates),
        ]
    }
}

use tear_host::{ErasedTest, serve_tests};

fn tests() -> Vec<Box<dyn ErasedTest>> {
    tests::all()
}

fn main() {
    if let Err(err) = serve_tests(tests()) {
        eprintln!("lunad-tear-office: {err}");
        std::process::exit(1);
    }
}
