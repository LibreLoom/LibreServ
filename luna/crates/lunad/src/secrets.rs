//! Luna's secrets that live outside SQLite as 0600 files.
//!
//! The session signing key, and one sign-in credential per email backup under
//! `{data_dir}/mail-credentials/<file id>`. A `.lunamailbak` file never holds a
//! password or token, so a file copied to another Luna opens asking to sign in
//! again instead of carrying its secret along.

use std::fs;
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};

use argon2::password_hash::rand_core::{OsRng, RngCore};
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use zeroize::{Zeroize, Zeroizing};

use crate::db;
use crate::mailbak::auth::password::Credential;

const JWT_FILE: &str = "jwt_secret";

/// Folder under the data directory holding one sign-in secret per email
/// backup, named by the backup file's id.
const MAIL_CREDENTIALS_DIR: &str = "mail-credentials";

/// A file id longer than this is not one of Luna's; the ones it makes are 26
/// characters.
const MAX_FILE_ID_LEN: usize = 64;

fn write_secret_file(path: &Path, bytes: &[u8]) -> anyhow::Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let mut tmp = path.to_path_buf();
    tmp.set_extension("tmp");
    {
        let mut f = fs::File::create(&tmp)?;
        f.write_all(bytes)?;
        f.sync_all()?;
    }
    fs::rename(&tmp, path)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o600))?;
    }
    crate::datadir::sync_parent_directory(path)?;
    Ok(())
}

fn read_secret_file(path: &Path) -> anyhow::Result<Vec<u8>> {
    Ok(fs::read(path)?)
}

fn random_bytes(n: usize) -> Vec<u8> {
    let mut buf = vec![0u8; n];
    OsRng.fill_bytes(&mut buf);
    buf
}

/// Load or create the JWT HMAC key. Migrates legacy `meta.jwt_secret` into a file.
pub fn ensure_jwt_secret(data_dir: &Path, conn: &Connection) -> anyhow::Result<Vec<u8>> {
    let path = data_dir.join(JWT_FILE);
    if path.exists() {
        return read_secret_file(&path);
    }
    if let Some(existing) = db::get_meta(conn, "jwt_secret")?
        && !existing.is_empty()
    {
        let bytes = existing.into_bytes();
        write_secret_file(&path, &bytes)?;
        let _ = conn.execute("DELETE FROM meta WHERE key = 'jwt_secret'", []);
        return Ok(bytes);
    }
    let bytes = random_bytes(32);
    write_secret_file(&path, &bytes)?;
    Ok(bytes)
}

/// Rotate JWT signing key (factory reset). Invalidates all outstanding sessions.
pub fn rotate_jwt_secret(data_dir: &Path) -> anyhow::Result<Vec<u8>> {
    let bytes = random_bytes(32);
    write_secret_file(&data_dir.join(JWT_FILE), &bytes)?;
    Ok(bytes)
}

/// Save the sign-in secret for one email backup, replacing any earlier one.
///
/// The secret is written to a temporary file, synced, and renamed into place,
/// so a crash leaves either the old credential or the new one, never half of
/// each. The file is 0600 and sits in an owner-only folder.
pub fn save_mail_credential(
    data_dir: &Path,
    file_id: &str,
    credential: &Credential,
) -> anyhow::Result<()> {
    if credential.secret().is_empty() {
        anyhow::bail!("refusing to save an empty email backup credential");
    }
    let path = mail_credential_path(data_dir, file_id)?;
    if let Some(dir) = path.parent() {
        ensure_private_dir(dir)?;
    }
    let mut bytes = serde_json::to_vec(&CredentialJson {
        kind: credential.kind(),
        secret: credential.secret(),
    })?;
    let written = write_secret_file(&path, &bytes);
    bytes.zeroize();
    written
}

/// Load the sign-in secret for one email backup. `None` means this Luna has no
/// saved credential for the file, which is what a moved or restored backup
/// looks like; a file that exists but cannot be read is an error.
pub fn load_mail_credential(data_dir: &Path, file_id: &str) -> anyhow::Result<Option<Credential>> {
    let path = mail_credential_path(data_dir, file_id)?;
    let mut bytes = match fs::read(&path) {
        Ok(bytes) => bytes,
        Err(err) if err.kind() == ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(err.into()),
    };
    let stored: StoredCredential = match serde_json::from_slice(&bytes) {
        Ok(stored) => stored,
        Err(err) => {
            bytes.zeroize();
            return Err(err.into());
        }
    };
    bytes.zeroize();
    let secret = Zeroizing::new(stored.secret);
    if secret.is_empty() {
        anyhow::bail!("the email backup credential for {file_id} has no secret");
    }
    let Some(credential) = Credential::from_stored(&stored.kind, secret) else {
        anyhow::bail!("the email backup credential for {file_id} has an unknown kind");
    };
    Ok(Some(credential))
}

/// Forget the sign-in secret for one email backup. A secret that is already
/// gone is not an error: the caller is deleting the backup, and the secret
/// must never outlive it.
pub fn remove_mail_credential(data_dir: &Path, file_id: &str) -> anyhow::Result<()> {
    let path = mail_credential_path(data_dir, file_id)?;
    match fs::remove_file(&path) {
        Ok(()) => crate::datadir::sync_parent_directory(&path)?,
        Err(err) if err.kind() == ErrorKind::NotFound => {}
        Err(err) => return Err(err.into()),
    }
    Ok(())
}

/// The path of one email backup's credential.
///
/// The id comes from the backup file's `meta.file_id`, which is data from a
/// file rather than a name Luna chose here: without the check, a crafted file
/// could point the path at any other secret in the data directory.
fn mail_credential_path(data_dir: &Path, file_id: &str) -> anyhow::Result<PathBuf> {
    let well_formed = !file_id.is_empty()
        && file_id.len() <= MAX_FILE_ID_LEN
        && file_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_');
    if !well_formed {
        anyhow::bail!("invalid email backup file id");
    }
    Ok(data_dir.join(MAIL_CREDENTIALS_DIR).join(file_id))
}

/// Create the credentials folder owner-only. The credential files are 0600,
/// but the folder closes the moment between a file being created and its mode
/// being set.
fn ensure_private_dir(dir: &Path) -> anyhow::Result<()> {
    fs::create_dir_all(dir)?;
    set_private_dir_mode(dir)
}

#[cfg(unix)]
fn set_private_dir_mode(dir: &Path) -> anyhow::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(dir, fs::Permissions::from_mode(0o700))?;
    Ok(())
}

#[cfg(not(unix))]
fn set_private_dir_mode(_dir: &Path) -> anyhow::Result<()> {
    Ok(())
}

/// A credential file about to be written. It borrows the secret, so saving
/// does not make another copy that outlives the call.
#[derive(Serialize)]
struct CredentialJson<'a> {
    kind: &'a str,
    secret: &'a str,
}

/// A credential file read back. The secret is moved into a zeroizing buffer
/// as soon as it is out of the JSON.
#[derive(Deserialize)]
struct StoredCredential {
    kind: String,
    secret: String,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    fn mode(path: &Path) -> u32 {
        use std::os::unix::fs::PermissionsExt;
        fs::metadata(path).unwrap().permissions().mode() & 0o777
    }

    fn conn() -> Connection {
        Connection::open_in_memory()
            .and_then(|c| {
                c.execute_batch("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);")?;
                Ok(c)
            })
            .unwrap()
    }

    fn credential_path(dir: &Path, file_id: &str) -> PathBuf {
        dir.join(MAIL_CREDENTIALS_DIR).join(file_id)
    }

    fn read_credential(dir: &Path, file_id: &str) -> Credential {
        load_mail_credential(dir, file_id)
            .unwrap()
            .expect("a saved credential")
    }

    #[test]
    fn jwt_secret_is_created_once_and_kept() {
        let dir = tempfile::tempdir().unwrap();
        let conn = conn();
        let first = ensure_jwt_secret(dir.path(), &conn).unwrap();
        assert_eq!(first.len(), 32);
        assert_eq!(ensure_jwt_secret(dir.path(), &conn).unwrap(), first);
        assert_eq!(fs::read(dir.path().join("jwt_secret")).unwrap(), first);
    }

    #[cfg(unix)]
    #[test]
    fn secret_files_are_private_and_leave_no_temp_file() {
        let dir = tempfile::tempdir().unwrap();
        ensure_jwt_secret(dir.path(), &conn()).unwrap();
        assert_eq!(mode(&dir.path().join("jwt_secret")), 0o600);
        let leftovers: Vec<_> = fs::read_dir(dir.path())
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().ends_with(".tmp"))
            .collect();
        assert!(
            leftovers.is_empty(),
            "atomic write must rename its temp file away"
        );
    }

    #[test]
    fn writing_replaces_the_old_secret_whole() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("nested/secret");
        write_secret_file(&path, b"first, longer value").unwrap();
        write_secret_file(&path, b"second").unwrap();
        assert_eq!(
            fs::read(&path).unwrap(),
            b"second",
            "no tail of the old value"
        );
    }

    #[test]
    fn rotating_changes_the_key_and_the_file() {
        let dir = tempfile::tempdir().unwrap();
        let first = ensure_jwt_secret(dir.path(), &conn()).unwrap();
        let rotated = rotate_jwt_secret(dir.path()).unwrap();
        assert_ne!(first, rotated);
        assert_eq!(fs::read(dir.path().join("jwt_secret")).unwrap(), rotated);
    }

    #[test]
    fn a_legacy_database_secret_moves_into_the_file() {
        let dir = tempfile::tempdir().unwrap();
        let conn = conn();
        conn.execute(
            "INSERT INTO meta (key, value) VALUES ('jwt_secret', 'legacy-secret')",
            [],
        )
        .unwrap();
        let bytes = ensure_jwt_secret(dir.path(), &conn).unwrap();
        assert_eq!(bytes, b"legacy-secret");
        assert_eq!(
            fs::read(dir.path().join("jwt_secret")).unwrap(),
            b"legacy-secret"
        );
        let left: i64 = conn
            .query_row(
                "SELECT count(*) FROM meta WHERE key = 'jwt_secret'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(left, 0, "the database copy is removed once the file has it");
    }

    #[test]
    fn an_unreadable_jwt_secret_is_an_error_not_a_silent_new_key() {
        let dir = tempfile::tempdir().unwrap();
        // A directory where the file should be: reading it fails. The caller must
        // see that rather than quietly minting a key that signs everyone out.
        fs::create_dir(dir.path().join("jwt_secret")).unwrap();
        assert!(ensure_jwt_secret(dir.path(), &conn()).is_err());
    }

    #[test]
    fn a_mail_credential_round_trips_with_its_kind() {
        let dir = tempfile::tempdir().unwrap();
        save_mail_credential(
            dir.path(),
            "k3j5h2g4m6n7p8q9r2s3t4u5v6",
            &Credential::app_password("abcd efgh ijkl mnop"),
        )
        .unwrap();

        let loaded = read_credential(dir.path(), "k3j5h2g4m6n7p8q9r2s3t4u5v6");
        assert!(matches!(loaded, Credential::Password(_)));
        assert_eq!(loaded.kind(), "password");
        assert_eq!(
            loaded.secret(),
            "abcdefghijklmnop",
            "the display spaces of an app password are not part of the secret"
        );

        save_mail_credential(
            dir.path(),
            "k3j5h2g4m6n7p8q9r2s3t4u5v7",
            &Credential::microsoft_refresh("refresh-token"),
        )
        .unwrap();
        let token = read_credential(dir.path(), "k3j5h2g4m6n7p8q9r2s3t4u5v7");
        assert!(matches!(token, Credential::MicrosoftRefresh(_)));
        assert_eq!(token.kind(), "microsoft_refresh");
        assert_eq!(token.secret(), "refresh-token");
    }

    #[cfg(unix)]
    #[test]
    fn a_mail_credential_and_its_folder_are_private() {
        let dir = tempfile::tempdir().unwrap();
        save_mail_credential(dir.path(), "abc", &Credential::password("secret")).unwrap();
        assert_eq!(mode(&credential_path(dir.path(), "abc")), 0o600);
        assert_eq!(
            mode(&dir.path().join(MAIL_CREDENTIALS_DIR)),
            0o700,
            "the folder must not be readable while a credential is written"
        );
    }

    #[test]
    fn a_second_save_replaces_the_credential_whole() {
        let dir = tempfile::tempdir().unwrap();
        save_mail_credential(
            dir.path(),
            "abc",
            &Credential::password("first, much longer secret"),
        )
        .unwrap();
        save_mail_credential(dir.path(), "abc", &Credential::microsoft_refresh("second")).unwrap();

        let raw = fs::read(credential_path(dir.path(), "abc")).unwrap();
        let text = std::str::from_utf8(&raw).unwrap();
        assert!(
            !text.contains("first"),
            "the old secret must not survive in the file: {text}"
        );
        assert_eq!(read_credential(dir.path(), "abc").secret(), "second");

        let leftovers: Vec<_> = fs::read_dir(dir.path().join(MAIL_CREDENTIALS_DIR))
            .unwrap()
            .filter_map(|entry| entry.ok())
            .filter(|entry| entry.file_name().to_string_lossy().ends_with(".tmp"))
            .collect();
        assert!(
            leftovers.is_empty(),
            "the atomic write must rename its temp file away"
        );
    }

    #[test]
    fn a_missing_credential_is_none_and_removing_one_is_idempotent() {
        let dir = tempfile::tempdir().unwrap();
        assert!(load_mail_credential(dir.path(), "abc").unwrap().is_none());
        assert!(remove_mail_credential(dir.path(), "abc").is_ok());

        save_mail_credential(dir.path(), "abc", &Credential::password("secret")).unwrap();
        remove_mail_credential(dir.path(), "abc").unwrap();
        assert!(load_mail_credential(dir.path(), "abc").unwrap().is_none());
        assert!(!credential_path(dir.path(), "abc").exists());
        assert!(remove_mail_credential(dir.path(), "abc").is_ok());
    }

    #[test]
    fn a_file_id_cannot_reach_outside_the_credentials_folder() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path();
        let too_long = "x".repeat(MAX_FILE_ID_LEN + 1);
        for file_id in ["", "..", "../jwt_secret", "a/b", "a.xyz", too_long.as_str()] {
            let credential = Credential::password("secret");
            assert!(
                save_mail_credential(dir, file_id, &credential).is_err(),
                "save must refuse the id {file_id:?}"
            );
            assert!(
                load_mail_credential(dir, file_id).is_err(),
                "load must refuse the id {file_id:?}"
            );
            assert!(
                remove_mail_credential(dir, file_id).is_err(),
                "remove must refuse the id {file_id:?}"
            );
        }
        assert!(!dir.join("jwt_secret").exists());
        assert!(!dir.join(MAIL_CREDENTIALS_DIR).exists());
    }

    #[test]
    fn a_corrupt_or_empty_credential_is_an_error_not_an_empty_one() {
        let dir = tempfile::tempdir().unwrap();
        let path = credential_path(dir.path(), "abc");
        fs::create_dir_all(path.parent().unwrap()).unwrap();

        for contents in [
            &b"not json"[..],
            br#"{"kind":"cookie","secret":"crumbs"}"#,
            br#"{"kind":"password","secret":""}"#,
        ] {
            fs::write(&path, contents).unwrap();
            assert!(
                load_mail_credential(dir.path(), "abc").is_err(),
                "must refuse the credential {contents:?}"
            );
        }

        assert!(
            save_mail_credential(dir.path(), "abc", &Credential::password("")).is_err(),
            "an empty secret is never saved"
        );
        fs::write(&path, br#"{"kind":"password","secret":"abcd efgh"}"#).unwrap();
        assert_eq!(
            read_credential(dir.path(), "abc").secret(),
            "abcd efgh",
            "a stored secret is loaded exactly as it was saved"
        );
    }
}
