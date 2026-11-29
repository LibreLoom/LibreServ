// Owned by the lead (Wave 0). Declarations only until the tasks land.
#![allow(dead_code)]

pub mod deletes;
pub mod mail;
pub mod settings;
pub mod setup;
pub mod views;

use axum::Router;

use crate::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
}
