// Owned by task C3.
//! Save, and "Free up space": the two ways a deleted message leaves the file.
//!
//! Staging a delete only writes ids into `pending_deletes`; the message keeps
//! its row, its blob and its attachments so the frame can still show it struck
//! through, and Undo is a single table delete. [`commit_pending`] is the other
//! half: for every staged id it writes the tombstone that keeps sync from
//! fetching the message again, then removes the message row. Attachments and
//! calendar events follow through the schema's `ON DELETE CASCADE`, which is
//! on because every writing store opens with `foreign_keys = ON`.
//!
//! The rows go in batches of 200, the same unit [`Store::insert_messages`]
//! writes in, so the rollback journal stays short and a reader waits for
//! milliseconds rather than for a whole mailbox.
//!
//! Removing rows does not by itself return their pages to the filesystem:
//! SQLite parks them on its freelist. Trimming that list is an incremental
//! vacuum, and on a multi-gigabyte backup it takes longer than the save itself.
//! [`commit_pending`] therefore only vacuums when the free pages are more than
//! 15 percent of the file; below that the pages stay counted as reclaimable,
//! the Storage view offers "Free up space", and [`compact`] vacuums whatever
//! is there. `freed_bytes` always means bytes the filesystem got back, never
//! the raw size of the messages that went.

use serde::Serialize;

use crate::mailbak::errors::MailbakError;
use crate::mailbak::store::Store;

/// Messages per write transaction. The store cuts its own writes at the same
/// size, so one batch here is one transaction there.
const COMMIT_BATCH: usize = 200;

/// Vacuum after a save only when the free pages are at least this share of the
/// file; a smaller share would rewrite more than it returns.
const VACUUM_SHARE_PERCENT: u64 = 15;

/// What a save removed, and how much smaller the file became doing it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct CommitResult {
    /// Message rows actually deleted; attachments and events follow them.
    pub removed: i64,
    /// Bytes returned to the filesystem. Zero when no vacuum ran because the
    /// free share was below the threshold, or when the tidy-up failed after
    /// the deletes had already committed.
    pub freed_bytes: i64,
}

/// Delete every staged message from the file and drop its staging entry.
///
/// The tombstones are written before the rows are deleted, so a crash between
/// the two leaves a message that is hidden from sync (and still staged for the
/// next save) rather than one that could quietly come back.
pub fn commit_pending(store: &mut Store) -> Result<CommitResult, MailbakError> {
    let pending = store.pending_deletes()?;
    let mut removed = 0_i64;
    for batch in pending.message_ids.chunks(COMMIT_BATCH) {
        for id in batch {
            if let Some((folder_id, uid, message_id)) = store.message_identity(*id)? {
                store.tombstone(folder_id, uid, &message_id)?;
            }
        }
        removed += store.delete_messages(batch)? as i64;
    }
    // A staged id whose message vanished another way (a second commit racing
    // this one, a damaged file) has no row to delete but must not stay staged.
    store.clear_pending_deletes()?;
    let freed_bytes = vacuum_if_worthwhile(store)?;
    Ok(CommitResult {
        removed,
        freed_bytes,
    })
}

/// Return every freed page to the filesystem, whatever the free share is.
/// This is the Storage view's "Free up space" action.
pub fn compact(store: &mut Store) -> Result<i64, MailbakError> {
    let before = store.file_bytes();
    store.incremental_vacuum()?;
    Ok(bytes_returned(before, store.file_bytes()))
}

/// The vacuum [`commit_pending`] runs on its own, when it is worth the rewrite.
fn vacuum_if_worthwhile(store: &mut Store) -> Result<i64, MailbakError> {
    let free = store.reclaimable_bytes()?;
    if !worth_vacuuming(free, store.file_bytes()) {
        return Ok(0);
    }
    match compact(store) {
        Ok(freed) => Ok(freed),
        Err(err) => {
            // The deletes are already durable; a failed tidy-up must not turn a
            // successful save into an error the person sees. "Free up space"
            // runs the same vacuum again on its own.
            tracing::warn!(
                error = %err,
                "could not compact the email backup after saving deletes"
            );
            Ok(0)
        }
    }
}

/// More than 15 percent of the file's pages are on the freelist.
fn worth_vacuuming(free_bytes: u64, file_bytes: u64) -> bool {
    file_bytes > 0
        && free_bytes.saturating_mul(100) > file_bytes.saturating_mul(VACUUM_SHARE_PERCENT)
}

/// How much the file shrank. A vacuum never grows it, so a zero floor keeps a
/// surprising filesystem reading out of the API.
fn bytes_returned(before: u64, after: u64) -> i64 {
    before.saturating_sub(after) as i64
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mailbak::store::{DeleteSelector, FLAG_SEEN, NewAttachment, NewMessage};

    /// A file-backed store in a temporary directory. The directory must stay
    /// alive for the store's file to exist.
    fn temp_store() -> (tempfile::TempDir, Store) {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(&dir.path().join("Fastmail.lunamailbak")).unwrap();
        (dir, store)
    }

    fn message(folder_id: i64, uid: u32, raw: &[u8]) -> NewMessage {
        NewMessage {
            folder_id,
            uid,
            message_id: format!("<{uid}@chenbuilds.example>"),
            thread_key: format!("t_{uid}"),
            date: 1_764_400_000 + i64::from(uid),
            from_name: "Maria Chen".to_string(),
            from_addr: "maria@chenbuilds.example".to_string(),
            to: Vec::new(),
            cc: Vec::new(),
            subject: format!("Message {uid}"),
            snippet: "Thanks for the call".to_string(),
            flags: FLAG_SEEN,
            size: raw.len() as i64,
            has_attachments: false,
            list_id: String::new(),
            list_unsubscribe: String::new(),
            raw_zstd: raw.to_vec(),
            attachments: Vec::new(),
            events: Vec::new(),
        }
    }

    #[test]
    fn a_committed_message_stays_deleted() {
        let (_dir, mut store) = temp_store();
        let inbox = store.upsert_folder("Inbox", "inbox", 2).unwrap();

        let mut deleted = message(inbox, 7, b"raw message");
        deleted.has_attachments = true;
        deleted.attachments.push(NewAttachment {
            part_path: "1.2".to_string(),
            name: "quote-v2.pdf".to_string(),
            mime: "application/pdf".to_string(),
            size: 2_048,
            blake3: "ab".repeat(32),
            inline: false,
        });
        let id = store
            .insert_message(&deleted)
            .unwrap()
            .expect("the message is not tombstoned yet");
        let kept = store
            .insert_message(&message(inbox, 8, b"other message"))
            .unwrap()
            .expect("the second message is not tombstoned");

        store
            .stage_deletes(&DeleteSelector::MessageIds(vec![id]))
            .unwrap();
        let result = commit_pending(&mut store).unwrap();

        assert_eq!(result.removed, 1);
        assert_eq!(store.pending_deletes().unwrap().count, 0);
        assert!(store.message(id).unwrap().is_none());
        assert_eq!(
            store.counts().unwrap().attachments,
            0,
            "the attachment row follows the cascade"
        );
        assert!(
            store.message(kept).unwrap().is_some(),
            "a message that was not staged stays"
        );

        assert!(store.is_tombstoned(inbox, 7, &deleted.message_id).unwrap());
        assert!(
            store.insert_message(&deleted).unwrap().is_none(),
            "a tombstoned message is never inserted again"
        );
    }

    #[test]
    fn committing_most_of_the_file_makes_it_smaller() {
        let (_dir, mut store) = temp_store();
        let inbox = store.upsert_folder("Inbox", "inbox", 40).unwrap();
        let raw = vec![b'x'; 64 * 1024];
        let mut ids = Vec::new();
        for uid in 1..=40_u32 {
            let id = store
                .insert_message(&message(inbox, uid, &raw))
                .unwrap()
                .unwrap();
            ids.push(id);
        }
        let before = store.file_bytes();
        assert!(before > 1_000_000, "the fixture should fill the file");

        store
            .stage_deletes(&DeleteSelector::MessageIds(ids))
            .unwrap();
        let result = commit_pending(&mut store).unwrap();

        assert_eq!(result.removed, 40);
        assert_eq!(store.counts().unwrap().messages, 0);
        assert!(
            result.freed_bytes > 0,
            "a file left almost empty must return pages"
        );
        assert!(
            store.file_bytes() < before,
            "the file must be smaller after the save"
        );
    }

    #[test]
    fn a_small_save_waits_for_free_up_space() {
        let (_dir, mut store) = temp_store();
        let inbox = store.upsert_folder("Inbox", "inbox", 24).unwrap();
        let raw = vec![b'x'; 64 * 1024];
        let mut ids = Vec::new();
        for uid in 1..=24_u32 {
            let id = store
                .insert_message(&message(inbox, uid, &raw))
                .unwrap()
                .unwrap();
            ids.push(id);
        }

        store
            .stage_deletes(&DeleteSelector::MessageIds(vec![ids[0]]))
            .unwrap();
        let before = store.file_bytes();
        let result = commit_pending(&mut store).unwrap();

        assert_eq!(result.removed, 1);
        assert_eq!(
            result.freed_bytes, 0,
            "one message in twenty-four is under the fifteen percent threshold"
        );
        assert!(
            store.file_bytes() >= before,
            "with no vacuum the file must not shrink"
        );
        assert!(
            store.reclaimable_bytes().unwrap() > 32 * 1024,
            "the deleted blob's pages should be reclaimable"
        );

        let size_before = store.file_bytes();
        let freed = compact(&mut store).unwrap();
        assert!(freed > 0, "Free up space returns the parked pages");
        assert!(store.file_bytes() < size_before);
    }
}
