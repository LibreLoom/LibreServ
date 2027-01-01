pub mod cancel;
pub mod concurrent_conflict;
pub mod conflicts;
pub mod copy_move;
pub mod drive_endpoints;
pub mod permissions;

use tear_host::ErasedTest;

pub fn tests() -> Vec<Box<dyn ErasedTest>> {
    vec![
        Box::new(copy_move::CopyMoveTest),
        Box::new(conflicts::ConflictTest),
        Box::new(concurrent_conflict::ConcurrentConflictTest),
        Box::new(cancel::CancelTest),
        Box::new(permissions::PermissionTest),
        Box::new(drive_endpoints::DriveEndpointsTest),
    ]
}
