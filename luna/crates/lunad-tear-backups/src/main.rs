//! Tear host for the backups suite.
//!
//! Add tests in `src/tests/`, register them in `tests()`, and run:
//!
//! ```sh
//! tear test luna/crates/lunad-tear-backups/Cargo.toml
//! ```

mod tests;

use tear_host::{ErasedTest, serve_tests};

fn tests() -> Vec<Box<dyn ErasedTest>> {
    vec![
        Box::new(tests::backup_lifecycle::BackupLifecycleTest),
        Box::new(tests::backup_folder_guards::BackupFolderGuardsTest),
        Box::new(tests::backup_concurrent_create::BackupConcurrentCreateTest),
        Box::new(tests::offsite_phrase::OffsitePhraseTest),
        Box::new(tests::offsite_backups_guards::OffsiteBackupsGuardsTest),
        Box::new(tests::private_backups::PrivateBackupsTest),
    ]
}

fn main() {
    if let Err(err) = serve_tests(tests()) {
        eprintln!("lunad-tear-backups: {err}");
        std::process::exit(1);
    }
}
