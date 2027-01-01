pub mod access;
pub mod auth;
pub mod backup_folder;
pub mod backups;
pub mod offsite_backups;
pub mod offsite_phrase;
pub mod connect;
#[cfg(test)]
pub(crate) mod contract;
pub mod device_tokens;
pub mod drive_crypt;
pub mod drive_format;
pub mod drives;
pub mod font_aliases;
/// Rate-limit budgets, bucket keys, and upload quota for public form links.
/// The file lives with the form handlers; while `forms` is still one file this
/// declaration is what includes it.
#[path = "forms/limits.rs"]
pub mod form_limits;
pub mod forms;
pub mod health;
pub mod invites;
pub mod mailbak;
pub mod network;
pub mod private_backups;
pub mod public_limits;
pub mod response;
pub mod search;
pub mod setup;
pub mod updates;
pub mod users;

use axum::Router;

use crate::AppState;

pub mod collab;
pub mod files;
pub mod jobs;
pub mod notices;
pub mod office;
pub mod office_ws;
pub mod people;
pub mod photos;
pub mod uploads;

pub fn router() -> Router<AppState> {
    Router::new()
        .merge(health::router())
        .merge(auth::router())
        .merge(backups::router())
        .merge(offsite_backups::router())
        .merge(offsite_phrase::router())
        .merge(backup_folder::router())
        .merge(private_backups::router())
        .merge(connect::router())
        .merge(device_tokens::router())
        .merge(users::router())
        .merge(invites::admin_router())
        .merge(invites::public_router())
        .merge(search::router())
        .merge(access::router())
        .merge(forms::router())
        .merge(mailbak::router())
        .merge(network::router())
        .merge(setup::router())
        .merge(drives::router())
        .merge(drive_crypt::router())
        .merge(drive_format::router())
        .merge(collab::router())
        .merge(files::router())
        .merge(photos::router())
        .merge(people::router())
        .merge(uploads::router())
        .merge(jobs::router())
        .merge(notices::router())
        .merge(updates::router())
        .merge(office::router())
}
