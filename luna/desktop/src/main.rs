// The Windows build is a GUI app — no console window next to it.
#![cfg_attr(target_family = "windows", windows_subsystem = "windows")]

mod ui;

fn main() -> glib::ExitCode {
    // Install the TLS provider before the first update check or feed download.
    luna_feed::install_crypto_provider();
    ui::run()
}
