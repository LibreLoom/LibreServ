//! Short write-back for drives with no journal.
//!
//! The kernel holds written data in memory for up to about half a minute
//! before it reaches the drive. ext4 has a journal to recover from a power cut
//! in that window; exFAT does not, so a cut there can leave the volume
//! half-updated. For exFAT and FAT drives Luna asks the kernel to write out
//! everything it holds a few seconds after a write, instead of waiting for the
//! kernel's own timer. An idle drive is never written out on a timer. ext4
//! drives keep the kernel's normal behaviour.

use std::collections::HashMap;
use std::time::Duration;

/// How long after a recorded write the flusher looks, so a burst of writes
/// is written out together.
pub const TICK: Duration = Duration::from_secs(2);
/// With no exFAT or FAT drive in use, how often the flusher looks for one
/// that appeared without a recorded write. A change to the drives table
/// (adopt, mount, state) wakes it at once ([`drives_changed`]), so this is
/// only a safety net.
pub const IDLE_RECHECK: Duration = Duration::from_secs(30 * 60);

static DRIVES_CHANGED: tokio::sync::Notify = tokio::sync::Notify::const_new();

/// A row in the drives table changed (cheap; callers may hold the database lock).
pub fn note_drives_changed() {
    DRIVES_CHANGED.notify_one();
}

/// Resolves after the next [`note_drives_changed`] (at once when one came
/// since the last wait).
pub async fn drives_changed() {
    DRIVES_CHANGED.notified().await;
}
/// Decides which drives are due for a write-out.
#[derive(Default)]
pub struct Planner {
    last: HashMap<String, u64>,
}

impl Planner {
    /// True when `drive_id` should be written out now. `write_gen` is how many
    /// writes Luna has made to it; a changed count means something is waiting.
    /// The first look at a drive writes out once; after that only a recorded
    /// write makes it due, never the passage of time.
    pub fn due(&mut self, drive_id: &str, write_gen: u64) -> bool {
        let due = match self.last.get(drive_id) {
            None => true,
            Some(gen_seen) => *gen_seen != write_gen,
        };
        if due {
            self.last.insert(drive_id.to_string(), write_gen);
        }
        due
    }

    /// Forget drives that are no longer mounted.
    pub fn retain(&mut self, live: &[String]) {
        self.last.retain(|id, _| live.contains(id));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn writes_out_once_first_and_after_a_change_but_not_while_idle() {
        let mut p = Planner::default();
        assert!(p.due("d", 0), "first look writes out once");
        assert!(!p.due("d", 0), "idle: nothing to do");
        assert!(p.due("d", 1), "a new write is due");
        assert!(!p.due("d", 1), "only once for the same write");
        assert!(p.due("d", 2), "the next write is due");
        assert!(!p.due("d", 2));
    }

    #[test]
    fn idle_time_never_makes_a_drive_due() {
        let mut p = Planner::default();
        assert!(p.due("d", 5));
        for _ in 0..100 {
            assert!(!p.due("d", 5), "no timer flush while nothing changed");
        }
    }

    #[test]
    fn retain_forgets_removed_drives() {
        let mut p = Planner::default();
        assert!(p.due("a", 1));
        assert!(p.due("b", 1));
        p.retain(&["b".to_string()]);
        assert!(p.due("a", 1), "a drive that left and came back looks again");
        assert!(!p.due("b", 1));
    }

    #[test]
    fn drives_are_tracked_separately() {
        let mut p = Planner::default();
        assert!(p.due("a", 1));
        assert!(p.due("b", 1));
        assert!(!p.due("a", 1));
        assert!(p.due("b", 2));
        assert!(!p.due("a", 1));
        p.retain(&["b".to_string()]);
        assert!(p.due("a", 1));
    }
}
