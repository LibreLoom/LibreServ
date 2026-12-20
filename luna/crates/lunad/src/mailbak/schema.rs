//! The `.lunamailbak` file: one SQLite database per email backup.
//!
//! The file is the backup. Settings, folder progress, messages (the raw mail,
//! zstd-compressed), attachments, calendar events from `.ics` parts, tombstones
//! and staged deletes all live here. The account password never does: it sits
//! in `{data_dir}/mail-credentials/<file id>`.
//!
//! Journal and durability are chosen for a user file that is itself backed up:
//!
//! - `journal_mode=DELETE`, so no `-wal` / `-shm` sidecars appear next to it
//!   and a plain copy of the file is a complete backup.
//! - `synchronous=FULL`, because the file holds months of mail and a power cut
//!   must not lose the last transaction.
//! - `auto_vacuum=INCREMENTAL`, so "Free up space" returns freed pages to the
//!   disk without rewriting the whole file.
//!
//! The schema version is `PRAGMA user_version`; version 3 is the only one this
//! Luna knows. [`open`] creates the schema in a missing or zero-byte file (a
//! freshly created email backup is an empty file) and refuses any other
//! version, so an old Luna never writes into a newer file.

use std::path::Path;
use std::time::Duration;

use rusqlite::{Connection, OpenFlags};

use crate::mailbak::errors::MailbakError;

/// The format version stored in `PRAGMA user_version`.
pub const SCHEMA_VERSION: i64 = 3;

/// How long a connection waits for the other side's short transaction. A sync
/// commits in batches of at most 200 messages, so this is generous.
const BUSY_TIMEOUT: Duration = Duration::from_secs(10);

/// Tables, indexes and the vacuum setting, in the order the file needs them.
///
/// `auto_vacuum` must come before the first table: SQLite records it in the
/// header and honours it only on an empty database. Row comments name the
/// unit or shape where it is not obvious.
const SCHEMA_SQL: &str = r#"
PRAGMA auto_vacuum = INCREMENTAL;

CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
-- keys: file_id, address, provider, signin, host, port, security, username,
--       folders_selected (json array of names), schedule ("15m","1h","6h","1d","manual"),
--       paused ("0"/"1"), index_search ("0"/"1"), index_ocr, index_photos,
--       cert_fingerprint, last_sync_at (unix s), last_error_code, last_error_text,
--       embed_model (for the meaning index), created_at, setup_progress (wizard step JSON)

CREATE TABLE folders (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  role TEXT NOT NULL DEFAULT 'other',
  uidvalidity INTEGER NOT NULL DEFAULT 0,
  last_uid INTEGER NOT NULL DEFAULT 0,
  selected INTEGER NOT NULL DEFAULT 0,
  server_count INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE messages (
  id INTEGER PRIMARY KEY,
  folder_id INTEGER NOT NULL REFERENCES folders(id),
  uid INTEGER NOT NULL,
  message_id TEXT NOT NULL DEFAULT '',
  thread_key TEXT NOT NULL,
  date INTEGER NOT NULL,            -- unix seconds, from the Date header, falls back to INTERNALDATE
  from_name TEXT NOT NULL DEFAULT '',
  from_addr TEXT NOT NULL DEFAULT '',
  to_json TEXT NOT NULL DEFAULT '[]',   -- [{"name","addr"}]
  cc_json TEXT NOT NULL DEFAULT '[]',
  subject TEXT NOT NULL DEFAULT '',
  snippet TEXT NOT NULL DEFAULT '',     -- first 160 chars of cleaned text
  flags INTEGER NOT NULL DEFAULT 0,     -- bit 1 seen, bit 2 flagged, bit 4 answered
  size INTEGER NOT NULL DEFAULT 0,      -- raw bytes before compression
  has_attachments INTEGER NOT NULL DEFAULT 0,
  list_id TEXT NOT NULL DEFAULT '',
  list_unsubscribe TEXT NOT NULL DEFAULT '',
  left_folder_at INTEGER,               -- NULL = still in its folder; else unix s when sync noticed it left
  raw_zstd BLOB NOT NULL,
  UNIQUE (folder_id, uid)
);
CREATE INDEX messages_date ON messages(date DESC);
CREATE INDEX messages_thread ON messages(thread_key, date);
CREATE INDEX messages_from ON messages(from_addr);
CREATE INDEX messages_msgid ON messages(message_id);
CREATE INDEX messages_left ON messages(left_folder_at) WHERE left_folder_at IS NOT NULL;
CREATE INDEX messages_list ON messages(list_id) WHERE list_id <> '';

CREATE TABLE attachments (
  id INTEGER PRIMARY KEY,
  message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  part_path TEXT NOT NULL,              -- MIME part path such as "1.2"
  name TEXT NOT NULL,
  mime TEXT NOT NULL,
  size INTEGER NOT NULL,
  blake3 TEXT NOT NULL,                 -- hex
  inline INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX attachments_msg ON attachments(message_id);
CREATE INDEX attachments_hash ON attachments(blake3);

CREATE TABLE events (                   -- from .ics attachments
  id INTEGER PRIMARY KEY,
  message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  title TEXT NOT NULL, starts INTEGER NOT NULL, ends INTEGER,
  all_day INTEGER NOT NULL DEFAULT 0, location TEXT NOT NULL DEFAULT ''
);
CREATE INDEX events_start ON events(starts);

-- uidvalidity is the epoch the UID belonged to. A folder that renumbers its
-- messages makes old UIDs mean new mail, so a UID only matches a tombstone
-- from its own epoch; a Message-ID matches in any epoch.
CREATE TABLE tombstones (folder_id INTEGER NOT NULL, uid INTEGER NOT NULL,
  uidvalidity INTEGER NOT NULL DEFAULT 0, message_id TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (folder_id, uid)) WITHOUT ROWID;
CREATE TABLE pending_deletes (message_id INTEGER PRIMARY KEY, staged_at INTEGER NOT NULL);
-- Messages above the IMAP literal cap. Sync moves past them, so this list is
-- the only record that they are missing from the backup.
CREATE TABLE skipped_large (folder_id INTEGER NOT NULL, uid INTEGER NOT NULL,
  size INTEGER NOT NULL DEFAULT 0, noticed_at INTEGER NOT NULL,
  PRIMARY KEY (folder_id, uid)) WITHOUT ROWID;
"#;

/// Create the schema in an empty database and stamp [`SCHEMA_VERSION`].
///
/// Callers get this through [`open`]; it is public so tests and the file kind
/// can build a file without going through the filesystem twice.
pub fn create(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute_batch(SCHEMA_SQL)?;
    conn.pragma_update(None, "user_version", SCHEMA_VERSION)?;
    Ok(())
}

/// Open the file for writing, creating the schema when the file is missing or
/// still zero bytes (a new email backup is created as an empty file).
///
/// A file that is already SQLite but carries another `user_version` is refused:
/// a newer Luna may use tables this one would silently corrupt.
pub fn open(path: &Path) -> Result<Connection, MailbakError> {
    let fresh = std::fs::metadata(path)
        .map(|meta| meta.len() == 0)
        .unwrap_or(true);
    let conn = Connection::open(path)?;
    configure_write(&conn)?;
    if fresh {
        create(&conn)?;
        return Ok(conn);
    }
    let version = version_of(&conn)?;
    if version != SCHEMA_VERSION {
        return Err(version_error(path, version));
    }
    Ok(conn)
}

/// Open the file for reading only. Readers never create or migrate it; a
/// missing file is an error, not an empty backup.
pub fn open_readonly(path: &Path) -> Result<Connection, MailbakError> {
    let conn = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    conn.busy_timeout(BUSY_TIMEOUT)?;
    // Cascade rules are only needed by writers, but keeping the setting the
    // same on every connection means a query plan never depends on it.
    // `query_only` makes the read path unable to write even by accident, and
    // `trusted_schema` stops a crafted view or trigger from calling into the
    // daemon through an application-defined SQL function.
    conn.execute_batch(
        "PRAGMA foreign_keys = ON;
         PRAGMA query_only = ON;
         PRAGMA trusted_schema = OFF;",
    )?;
    let version = version_of(&conn)?;
    if version != SCHEMA_VERSION {
        return Err(version_error(path, version));
    }
    Ok(conn)
}

/// The pragmas a writing connection needs on every open. `synchronous` and
/// `foreign_keys` are per connection; `journal_mode` is stored in the file but
/// repeated here so a file copied from anywhere keeps it.
fn configure_write(conn: &Connection) -> rusqlite::Result<()> {
    conn.busy_timeout(BUSY_TIMEOUT)?;
    conn.execute_batch(
        "PRAGMA journal_mode = DELETE;
         PRAGMA synchronous = FULL;
         PRAGMA foreign_keys = ON;",
    )?;
    Ok(())
}

fn version_of(conn: &Connection) -> rusqlite::Result<i64> {
    conn.pragma_query_value(None, "user_version", |row| row.get(0))
}

fn version_error(path: &Path, found: i64) -> MailbakError {
    let path = path.display();
    MailbakError::Internal(format!(
        "{path} is an email backup file at format version {found}; this Luna only opens version {SCHEMA_VERSION}."
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dir() -> tempfile::TempDir {
        tempfile::tempdir().unwrap()
    }

    fn pragma_i64(conn: &Connection, name: &str) -> i64 {
        conn.pragma_query_value(None, name, |row| row.get(0))
            .unwrap()
    }

    fn table_names(conn: &Connection) -> Vec<String> {
        let mut stmt = conn
            .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
            .unwrap();
        stmt.query_map([], |row| row.get(0))
            .unwrap()
            .map(Result::unwrap)
            .collect()
    }

    fn assert_schema(conn: &Connection) {
        assert_eq!(
            table_names(conn),
            vec![
                "attachments",
                "events",
                "folders",
                "messages",
                "meta",
                "pending_deletes",
                "skipped_large",
                "tombstones",
            ]
        );
        assert_eq!(pragma_i64(conn, "user_version"), SCHEMA_VERSION);
        assert_eq!(pragma_i64(conn, "auto_vacuum"), 2, "incremental");
        let journal: String = conn
            .pragma_query_value(None, "journal_mode", |row| row.get(0))
            .unwrap();
        assert_eq!(journal, "delete");
        assert_eq!(pragma_i64(conn, "synchronous"), 2, "full");
        assert_eq!(pragma_i64(conn, "foreign_keys"), 1);
    }

    #[test]
    fn missing_file_gets_the_schema() {
        let d = dir();
        let path = d.path().join("Fastmail.lunamailbak");
        let conn = open(&path).expect("open creates the file");
        assert_schema(&conn);
        assert!(path.exists());
    }

    #[test]
    fn zero_byte_file_gets_the_schema() {
        let d = dir();
        let path = d.path().join("Fastmail.lunamailbak");
        std::fs::write(&path, b"").unwrap();
        let conn = open(&path).expect("open fills an empty file");
        assert_schema(&conn);
    }

    #[test]
    fn second_open_does_not_recreate() {
        let d = dir();
        let path = d.path().join("Fastmail.lunamailbak");
        let first = open(&path).expect("first open");
        first
            .execute(
                "INSERT INTO meta (key, value) VALUES ('file_id', 'abc')",
                [],
            )
            .unwrap();
        drop(first);

        let second = open(&path).expect("second open");
        let value: String = second
            .query_row("SELECT value FROM meta WHERE key = 'file_id'", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(value, "abc");
        assert_eq!(pragma_i64(&second, "user_version"), SCHEMA_VERSION);
    }

    #[test]
    fn another_format_version_is_refused() {
        let d = dir();
        let path = d.path().join("Newer.lunamailbak");
        let conn = Connection::open(&path).unwrap();
        conn.execute_batch(
            "CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
             PRAGMA user_version = 7;",
        )
        .unwrap();
        drop(conn);

        match open(&path) {
            Err(MailbakError::Internal(text)) => assert!(
                text.contains('7') && text.contains("version"),
                "the error should name the version it found: {text}"
            ),
            Err(_) => panic!("expected an internal version error"),
            Ok(_) => panic!("a newer file must not be opened for writing"),
        }

        // The refusal left the file exactly as it was.
        let check = Connection::open(&path).unwrap();
        assert_eq!(pragma_i64(&check, "user_version"), 7);
        let messages: i64 = check
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'messages'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(
            messages, 0,
            "the schema must not be created in a newer file"
        );
    }

    #[test]
    fn readonly_reads_without_changing_the_file() {
        let d = dir();
        let path = d.path().join("Fastmail.lunamailbak");
        let writer = open(&path).unwrap();
        writer
            .execute(
                "INSERT INTO meta (key, value) VALUES ('address', 'maria@example.com')",
                [],
            )
            .unwrap();
        drop(writer);

        let reader = open_readonly(&path).expect("read-only open");
        let address: String = reader
            .query_row("SELECT value FROM meta WHERE key = 'address'", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(address, "maria@example.com");
        assert!(
            reader
                .execute("DELETE FROM meta WHERE key = 'address'", [])
                .is_err(),
            "a read-only connection must refuse writes"
        );
    }

    #[test]
    fn readonly_does_not_create_a_missing_file() {
        let d = dir();
        let path = d.path().join("Missing.lunamailbak");
        assert!(open_readonly(&path).is_err());
        assert!(!path.exists());
    }

    #[test]
    fn readonly_refuses_another_format_version() {
        let d = dir();
        let path = d.path().join("Newer.lunamailbak");
        let conn = Connection::open(&path).unwrap();
        conn.execute_batch(
            "CREATE TABLE meta (key TEXT PRIMARY KEY) WITHOUT ROWID; PRAGMA user_version = 99;",
        )
        .unwrap();
        drop(conn);
        assert!(open_readonly(&path).is_err());
    }
}
