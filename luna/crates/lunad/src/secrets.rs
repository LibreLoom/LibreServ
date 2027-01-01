//! Luna's secrets: the sign-in signing key, one sign-in credential per email
//! backup under `{data_dir}/mail-credentials/`, keyed by the backup's drive,
//! path and file id, and sealing for secrets that live inside a user's own
//! file.
//!
//! A secret that belongs to a file (a form's Stripe key) is sealed with this
//! Luna's master key and saved next to that file, so it moves, renames and
//! restores with the file. Only this Luna can open it; anyone who copies the
//! file elsewhere sees ciphertext. The master key is a 0600 file in the data
//! folder. Every secret file Luna writes goes through [`write_private_file`].

use std::fs;
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};

use argon2::password_hash::rand_core::{OsRng, RngCore};
use chacha20poly1305::aead::{Aead, Payload};
use chacha20poly1305::{Key, KeyInit, XChaCha20Poly1305, XNonce};
use hkdf::Hkdf;
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use sha2::Sha256;
use zeroize::{Zeroize, Zeroizing};

use crate::db;
use crate::mailbak::auth::password::Credential;

const JWT_FILE: &str = "jwt_secret";
const MASTER_FILE: &str = "master_key";
/// First byte of every sealed blob, so the format can change later.
const SEAL_VERSION: u8 = 1;
const NONCE_LEN: usize = 24;

/// Folder under the data directory holding one sign-in secret per email
/// backup, named by the backup file's id.
const MAIL_CREDENTIALS_DIR: &str = "mail-credentials";

/// A file id longer than this is not one of Luna's; the ones it makes are 26
/// characters.
const MAX_FILE_ID_LEN: usize = 64;

/// A private file written to a temp name, waiting to be renamed into place.
/// Dropping it without [`commit`](Self::commit) or [`discard`](Self::discard)
/// leaves the temp file behind, so call one of them.
pub struct StagedFile {
    path: PathBuf,
    temp: PathBuf,
}

impl StagedFile {
    /// Rename the staged bytes over `path` and sync the folder. On failure the
    /// temp file is removed and the old file is untouched.
    pub fn commit(self) -> std::io::Result<()> {
        let StagedFile { path, temp } = self;
        let result = (|| {
            fs::rename(&temp, &path)?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                fs::set_permissions(&path, fs::Permissions::from_mode(0o600))?;
            }
            crate::datadir::sync_parent_directory(&path)
        })();
        if result.is_err() {
            let _ = fs::remove_file(&temp);
        }
        result
    }

    /// Throw the staged bytes away.
    pub fn discard(self) {
        let _ = fs::remove_file(&self.temp);
    }
}

/// Write `bytes` to a new temp file next to `path` that only its owner can
/// read from the first byte (never world-readable, even briefly), and sync it.
/// A link left at the temp name is never written through.
pub fn stage_private_file(path: &Path, bytes: &[u8]) -> std::io::Result<StagedFile> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let temp = path.with_extension(format!(
        "tmp-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4()
    ));
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let result = (|| {
        let mut file = options.open(&temp)?;
        file.write_all(bytes)?;
        file.sync_all()
    })();
    if let Err(e) = result {
        let _ = fs::remove_file(&temp);
        return Err(e);
    }
    Ok(StagedFile {
        path: path.to_path_buf(),
        temp,
    })
}

/// Atomically write a 0600 secret file: a crash leaves the old file or the
/// new one, never a mix. This is the one writer every secret file goes through.
pub fn write_private_file(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    stage_private_file(path, bytes)?.commit()
}

fn write_secret_file(path: &Path, bytes: &[u8]) -> anyhow::Result<()> {
    Ok(write_private_file(path, bytes)?)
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

// ---- Offsite backup secrets ----
//
// The signing seed and each backup key version are secrets, so they are files
// here and not columns in `luna.db`. The database keeps only the rows that
// describe them (the Luna id, a key's version and age). They sit in the same
// folder as the database, which is the data folder.

const OFFSITE_SEED_FILE: &str = "offsite-signing-seed";
const BACKUP_KEYS_DIR: &str = "backup-keys";

/// The data folder for the database `conn` is open on: the folder `luna.db`
/// sits in. An in-memory database has none, so it cannot hold secrets.
pub fn root_for(conn: &Connection) -> anyhow::Result<PathBuf> {
    conn.path()
        .filter(|p| !p.is_empty())
        .map(Path::new)
        .and_then(Path::parent)
        .map(Path::to_path_buf)
        .ok_or_else(|| anyhow::anyhow!("Luna's secrets need a database on disk."))
}

pub fn save_offsite_seed(root: &Path, seed: &[u8]) -> anyhow::Result<()> {
    Ok(write_private_file(&root.join(OFFSITE_SEED_FILE), seed)?)
}

/// `None` means no seed has been saved, which is a Luna that never set up offsite backup.
pub fn load_offsite_seed(root: &Path) -> anyhow::Result<Option<Zeroizing<Vec<u8>>>> {
    match fs::read(root.join(OFFSITE_SEED_FILE)) {
        Ok(bytes) => Ok(Some(Zeroizing::new(bytes))),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.into()),
    }
}

pub fn remove_offsite_seed(root: &Path) -> anyhow::Result<()> {
    remove_if_present(&root.join(OFFSITE_SEED_FILE))
}

/// A protection id names a file, so it must be a plain name.
fn backup_key_path(root: &Path, protection_id: &str, version: i64) -> anyhow::Result<PathBuf> {
    let plain = !protection_id.is_empty()
        && protection_id.len() <= 128
        && protection_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_');
    if !plain {
        anyhow::bail!("invalid protection id");
    }
    Ok(root
        .join(BACKUP_KEYS_DIR)
        .join(format!("{protection_id}.v{version}")))
}

/// Save one backup key version: the key, then the dedup key, each with a
/// four-byte length in front.
pub fn save_backup_key(
    root: &Path,
    protection_id: &str,
    version: i64,
    key: &[u8],
    dedup_key: &[u8],
) -> anyhow::Result<()> {
    let path = backup_key_path(root, protection_id, version)?;
    let mut bytes = Zeroizing::new(Vec::with_capacity(8 + key.len() + dedup_key.len()));
    for part in [key, dedup_key] {
        bytes.extend_from_slice(&u32::try_from(part.len())?.to_be_bytes());
        bytes.extend_from_slice(part);
    }
    Ok(write_private_file(&path, &bytes)?)
}

/// The key and dedup key saved for a version. A version with a row but no file
/// is an error, not a quiet empty key.
pub fn load_backup_key(
    root: &Path,
    protection_id: &str,
    version: i64,
) -> anyhow::Result<(Vec<u8>, Vec<u8>)> {
    let path = backup_key_path(root, protection_id, version)?;
    let bytes = Zeroizing::new(
        fs::read(&path).map_err(|_| anyhow::anyhow!("Luna could not find a saved backup key."))?,
    );
    let mut parts = Vec::with_capacity(2);
    let mut rest: &[u8] = &bytes;
    for _ in 0..2 {
        let (len, tail) = rest
            .split_first_chunk::<4>()
            .ok_or_else(|| anyhow::anyhow!("A saved backup key is damaged."))?;
        let len = u32::from_be_bytes(*len) as usize;
        if tail.len() < len {
            anyhow::bail!("A saved backup key is damaged.");
        }
        parts.push(tail[..len].to_vec());
        rest = &tail[len..];
    }
    let dedup = parts.pop().expect("two parts");
    let key = parts.pop().expect("two parts");
    Ok((key, dedup))
}

/// Remove one version's key file, or every version of a protection when
/// `version` is `None`.
pub fn remove_backup_keys(
    root: &Path,
    protection_id: &str,
    version: Option<i64>,
) -> anyhow::Result<()> {
    match version {
        Some(v) => remove_if_present(&backup_key_path(root, protection_id, v)?),
        None => {
            // Checks the id is a plain name before it is used to match files.
            backup_key_path(root, protection_id, 0)?;
            let prefix = format!("{protection_id}.v");
            let Ok(entries) = fs::read_dir(root.join(BACKUP_KEYS_DIR)) else {
                return Ok(());
            };
            for entry in entries.flatten() {
                if entry.file_name().to_string_lossy().starts_with(&prefix) {
                    remove_if_present(&entry.path())?;
                }
            }
            Ok(())
        }
    }
}

/// Remove every offsite backup secret (factory reset).
pub fn remove_all_offsite_secrets(root: &Path) -> anyhow::Result<()> {
    remove_offsite_seed(root)?;
    match fs::remove_dir_all(root.join(BACKUP_KEYS_DIR)) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e.into()),
    }
}

/// Remove every secret this Luna owns on its own disk: offsite keys, mail
/// credentials and the master key that seals form Stripe keys.
///
/// Factory reset calls this instead of [`remove_all_offsite_secrets`]. Files on
/// the drives are kept, but no saved sign-in may outlive the people it
/// belonged to: a later Admin who adopts an old drive must see Reconnect, not
/// a working mailbox.
pub fn remove_all_local_secrets(root: &Path) -> anyhow::Result<()> {
    remove_all_offsite_secrets(root)?;
    match fs::remove_dir_all(root.join(MAIL_CREDENTIALS_DIR)) {
        Ok(()) => {}
        Err(e) if e.kind() == ErrorKind::NotFound => {}
        Err(e) => return Err(e.into()),
    }
    remove_if_present(&root.join(MASTER_FILE))?;
    Ok(())
}

fn remove_if_present(path: &Path) -> anyhow::Result<()> {
    match fs::remove_file(path) {
        Ok(()) => Ok(crate::datadir::sync_parent_directory(path)?),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e.into()),
    }
}

static MASTER_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// Load or create this Luna's master key (32 random bytes, 0600).
fn master_key(data_dir: &Path) -> anyhow::Result<Zeroizing<Vec<u8>>> {
    let _guard = MASTER_LOCK.lock().unwrap_or_else(|p| p.into_inner());
    let path = data_dir.join(MASTER_FILE);
    match fs::read(&path) {
        Ok(bytes) if bytes.len() == 32 => return Ok(Zeroizing::new(bytes)),
        Ok(_) => anyhow::bail!("Luna's secrets key is damaged."),
        Err(e) if e.kind() == ErrorKind::NotFound => {}
        Err(e) => return Err(e.into()),
    }
    let bytes = Zeroizing::new(random_bytes(32));
    write_secret_file(&path, &bytes)?;
    Ok(bytes)
}

/// A per-purpose key, so a blob sealed for one use never opens for another.
fn purpose_key(data_dir: &Path, purpose: &str) -> anyhow::Result<Zeroizing<[u8; 32]>> {
    let master = master_key(data_dir)?;
    let mut out = Zeroizing::new([0u8; 32]);
    Hkdf::<Sha256>::new(None, &master)
        .expand(purpose.as_bytes(), out.as_mut())
        .map_err(|_| anyhow::anyhow!("Luna couldn't derive a key."))?;
    Ok(out)
}

/// Encrypt `plaintext` for `purpose` (a fixed label such as `"stripe-key"`).
/// The result is safe to store in a user's file folder.
pub fn seal(data_dir: &Path, purpose: &str, plaintext: &[u8]) -> anyhow::Result<Vec<u8>> {
    let key = purpose_key(data_dir, purpose)?;
    let mut nonce = [0u8; NONCE_LEN];
    OsRng.fill_bytes(&mut nonce);
    let cipher = XChaCha20Poly1305::new(&Key::from(*key));
    let body = cipher
        .encrypt(
            &XNonce::from(nonce),
            Payload {
                msg: plaintext,
                aad: purpose.as_bytes(),
            },
        )
        .map_err(|_| anyhow::anyhow!("Luna couldn't seal a secret."))?;
    let mut out = Vec::with_capacity(1 + NONCE_LEN + body.len());
    out.push(SEAL_VERSION);
    out.extend_from_slice(&nonce);
    out.extend_from_slice(&body);
    Ok(out)
}

/// Decrypt a blob made by [`seal`]. `Ok(None)` means this Luna cannot open it:
/// it came from another Luna, was changed, or was sealed for another purpose.
pub fn open(
    data_dir: &Path,
    purpose: &str,
    sealed: &[u8],
) -> anyhow::Result<Option<Zeroizing<Vec<u8>>>> {
    if sealed.len() <= 1 + NONCE_LEN || sealed[0] != SEAL_VERSION {
        return Ok(None);
    }
    let key = purpose_key(data_dir, purpose)?;
    let nonce: [u8; NONCE_LEN] = sealed[1..=NONCE_LEN].try_into().expect("length checked");
    let cipher = XChaCha20Poly1305::new(&Key::from(*key));
    Ok(cipher
        .decrypt(
            &XNonce::from(nonce),
            Payload {
                msg: &sealed[1 + NONCE_LEN..],
                aad: purpose.as_bytes(),
            },
        )
        .ok()
        .map(Zeroizing::new))
}

/// The identity a saved email credential belongs to.
///
/// A credential is bound to the drive and path where the backup lives, as well
/// as the id inside the file. A copy has the same file id but a different path,
/// so it never inherits the original's secret. A rename changes the path; the
/// registry moves the credential with the file.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MailCredentialKey {
    pub drive_id: String,
    pub rel_path: String,
    pub file_id: String,
}

impl MailCredentialKey {
    pub fn new(
        drive_id: impl Into<String>,
        rel_path: impl Into<String>,
        file_id: impl Into<String>,
    ) -> Self {
        let rel_path = rel_path.into();
        Self {
            drive_id: drive_id.into(),
            rel_path: crate::access::normalize_subject_path(&rel_path),
            file_id: file_id.into(),
        }
    }
}

/// Save the sign-in secret for one email backup, replacing any earlier one.
///
/// The secret is written to a temporary file, synced, and renamed into place,
/// so a crash leaves either the old credential or the new one, never half of
/// each. The file is 0600 and sits in an owner-only folder.
pub fn save_mail_credential(
    data_dir: &Path,
    key: &MailCredentialKey,
    credential: &Credential,
) -> anyhow::Result<()> {
    if credential.secret().is_empty() {
        anyhow::bail!("refusing to save an empty email backup credential");
    }
    let path = mail_credential_path(data_dir, key)?;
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
/// saved credential for the file at this path, which is what a copy or a moved
/// backup looks like; a file that exists but cannot be read is an error.
pub fn load_mail_credential(
    data_dir: &Path,
    key: &MailCredentialKey,
) -> anyhow::Result<Option<Credential>> {
    let path = mail_credential_path(data_dir, key)?;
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
        anyhow::bail!(
            "the email backup credential for {} has no secret",
            key.file_id
        );
    }
    let Some(credential) = Credential::from_stored(&stored.kind, secret) else {
        anyhow::bail!(
            "the email backup credential for {} has an unknown kind",
            key.file_id
        );
    };
    Ok(Some(credential))
}

/// Forget the sign-in secret for one email backup. A secret that is already
/// gone is not an error: the caller is deleting the backup, and the secret
/// must never outlive it.
pub fn remove_mail_credential(data_dir: &Path, key: &MailCredentialKey) -> anyhow::Result<()> {
    let path = mail_credential_path(data_dir, key)?;
    match fs::remove_file(&path) {
        Ok(()) => crate::datadir::sync_parent_directory(&path)?,
        Err(err) if err.kind() == ErrorKind::NotFound => {}
        Err(err) => return Err(err.into()),
    }
    Ok(())
}

/// Move a saved credential with its backup when the file is renamed or moved.
/// A credential that does not exist is left alone: a copy starts without one.
pub fn move_mail_credential(
    data_dir: &Path,
    from: &MailCredentialKey,
    to: &MailCredentialKey,
) -> anyhow::Result<()> {
    if from == to {
        return Ok(());
    }
    let from_path = mail_credential_path(data_dir, from)?;
    let to_path = mail_credential_path(data_dir, to)?;
    if let Some(dir) = to_path.parent() {
        ensure_private_dir(dir)?;
    }
    match fs::rename(&from_path, &to_path) {
        Ok(()) => crate::datadir::sync_parent_directory(&to_path)?,
        Err(err) if err.kind() == ErrorKind::NotFound => {}
        Err(err) => return Err(err.into()),
    }
    Ok(())
}

/// The path of one email backup's credential.
///
/// The id comes from the backup file's `meta.file_id`, which is data from a
/// file rather than a name Luna chose here: without the check, a crafted file
/// could point the path at any other secret in the data directory. The drive
/// and path are hashed into the name, so a copy at another path has no
/// credential even though its file id is the same.
fn mail_credential_path(data_dir: &Path, key: &MailCredentialKey) -> anyhow::Result<PathBuf> {
    let file_id = key.file_id.trim();
    let well_formed = !file_id.is_empty()
        && file_id.len() <= MAX_FILE_ID_LEN
        && file_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_');
    if !well_formed {
        anyhow::bail!("invalid email backup file id");
    }
    if key.drive_id.trim().is_empty() || key.drive_id.len() > 128 {
        anyhow::bail!("invalid email backup drive id");
    }
    let rel_path = crate::access::normalize_subject_path(&key.rel_path);
    if rel_path.is_empty() {
        anyhow::bail!("invalid email backup path");
    }
    let digest =
        blake3::hash(format!("{}\0{}\0{}", key.drive_id.trim(), rel_path, file_id).as_bytes());
    Ok(data_dir
        .join(MAIL_CREDENTIALS_DIR)
        .join(digest.to_hex().as_str()))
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

    fn key(file_id: &str) -> MailCredentialKey {
        MailCredentialKey::new("drive-1", "Backups/mail.lunamailbak", file_id)
    }

    fn credential_path(dir: &Path, key: &MailCredentialKey) -> PathBuf {
        mail_credential_path(dir, key).unwrap()
    }

    fn read_credential(dir: &Path, key: &MailCredentialKey) -> Credential {
        load_mail_credential(dir, key)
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
            .filter(|e| e.file_name().to_string_lossy().contains(".tmp"))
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
    fn the_offsite_seed_is_a_private_file_and_can_be_removed() {
        let dir = tempfile::tempdir().unwrap();
        assert!(load_offsite_seed(dir.path()).unwrap().is_none());
        save_offsite_seed(dir.path(), &[7; 32]).unwrap();
        assert_eq!(
            load_offsite_seed(dir.path()).unwrap().unwrap().as_slice(),
            &[7; 32]
        );
        #[cfg(unix)]
        assert_eq!(mode(&dir.path().join("offsite-signing-seed")), 0o600);
        remove_offsite_seed(dir.path()).unwrap();
        assert!(load_offsite_seed(dir.path()).unwrap().is_none());
        remove_offsite_seed(dir.path()).unwrap();
    }

    #[test]
    fn backup_keys_round_trip_per_version_and_are_removed_by_protection() {
        let dir = tempfile::tempdir().unwrap();
        save_backup_key(dir.path(), "p1", 1, &[1; 32], &[2; 32]).unwrap();
        save_backup_key(dir.path(), "p1", 2, &[3; 32], &[4; 16]).unwrap();
        save_backup_key(dir.path(), "p10", 1, &[5; 32], &[6; 32]).unwrap();
        assert_eq!(
            load_backup_key(dir.path(), "p1", 2).unwrap(),
            (vec![3; 32], vec![4; 16])
        );
        #[cfg(unix)]
        assert_eq!(mode(&dir.path().join("backup-keys/p1.v1")), 0o600);

        remove_backup_keys(dir.path(), "p1", Some(1)).unwrap();
        assert!(load_backup_key(dir.path(), "p1", 1).is_err());
        remove_backup_keys(dir.path(), "p1", None).unwrap();
        assert!(load_backup_key(dir.path(), "p1", 2).is_err());
        // Another protection whose id starts the same way is untouched.
        assert!(load_backup_key(dir.path(), "p10", 1).is_ok());
        remove_all_offsite_secrets(dir.path()).unwrap();
        assert!(load_backup_key(dir.path(), "p10", 1).is_err());
    }

    #[test]
    fn factory_reset_erases_mail_credentials_and_the_master_key() {
        let dir = tempfile::tempdir().unwrap();
        save_mail_credential(
            dir.path(),
            &key("c6-reset-file"),
            &Credential::app_password("secret"),
        )
        .unwrap();
        master_key(dir.path()).unwrap();
        save_offsite_seed(dir.path(), &[7; 32]).unwrap();
        save_backup_key(dir.path(), "p1", 1, &[1; 32], &[2; 32]).unwrap();

        remove_all_local_secrets(dir.path()).unwrap();

        assert!(!dir.path().join("mail-credentials").exists());
        assert!(!dir.path().join("master_key").exists());
        assert!(!dir.path().join("offsite-signing-seed").exists());
        assert!(!dir.path().join("backup-keys").exists());
    }

    #[test]
    fn protection_ids_cannot_point_outside_the_key_folder() {
        let dir = tempfile::tempdir().unwrap();
        for id in ["", "../escape", "a/b", "a.b", "a b"] {
            assert!(
                save_backup_key(dir.path(), id, 1, &[1], &[2]).is_err(),
                "{id:?}"
            );
            assert!(load_backup_key(dir.path(), id, 1).is_err(), "{id:?}");
            assert!(remove_backup_keys(dir.path(), id, None).is_err(), "{id:?}");
        }
    }

    #[test]
    fn a_damaged_backup_key_file_is_an_error() {
        let dir = tempfile::tempdir().unwrap();
        write_private_file(&dir.path().join("backup-keys/p1.v1"), &[0, 0, 0, 9, 1]).unwrap();
        assert!(load_backup_key(dir.path(), "p1", 1).is_err());
    }

    #[test]
    fn the_secrets_folder_is_the_databases_folder() {
        let dir = tempfile::tempdir().unwrap();
        let conn = Connection::open(dir.path().join("luna.db")).unwrap();
        assert_eq!(root_for(&conn).unwrap(), dir.path());
        assert!(root_for(&Connection::open_in_memory().unwrap()).is_err());
    }

    #[test]
    fn sealed_secret_round_trips_and_stays_private() {
        let dir = tempfile::tempdir().unwrap();
        let sealed = seal(dir.path(), "stripe-key", b"rk_test_abc").unwrap();
        assert!(!sealed.windows(11).any(|w| w == b"rk_test_abc"));
        let opened = open(dir.path(), "stripe-key", &sealed).unwrap().unwrap();
        assert_eq!(opened.as_slice(), b"rk_test_abc");
        #[cfg(unix)]
        assert_eq!(mode(&dir.path().join("master_key")), 0o600);
    }

    #[test]
    fn sealed_secret_does_not_open_elsewhere() {
        let a = tempfile::tempdir().unwrap();
        let b = tempfile::tempdir().unwrap();
        let sealed = seal(a.path(), "stripe-key", b"rk_test_abc").unwrap();
        assert!(open(b.path(), "stripe-key", &sealed).unwrap().is_none());
        assert!(open(a.path(), "other", &sealed).unwrap().is_none());
        let mut flipped = sealed.clone();
        *flipped.last_mut().unwrap() ^= 1;
        assert!(open(a.path(), "stripe-key", &flipped).unwrap().is_none());
        assert!(open(a.path(), "stripe-key", b"").unwrap().is_none());
    }

    #[test]
    fn a_mail_credential_round_trips_with_its_kind() {
        let dir = tempfile::tempdir().unwrap();
        save_mail_credential(
            dir.path(),
            &key("k3j5h2g4m6n7p8q9r2s3t4u5v6"),
            &Credential::app_password("abcd efgh ijkl mnop"),
        )
        .unwrap();

        let loaded = read_credential(dir.path(), &key("k3j5h2g4m6n7p8q9r2s3t4u5v6"));
        assert!(matches!(loaded, Credential::Password(_)));
        assert_eq!(loaded.kind(), "password");
        assert_eq!(
            loaded.secret(),
            "abcdefghijklmnop",
            "the display spaces of an app password are not part of the secret"
        );

        save_mail_credential(
            dir.path(),
            &key("k3j5h2g4m6n7p8q9r2s3t4u5v7"),
            &Credential::microsoft_refresh("refresh-token"),
        )
        .unwrap();
        let token = read_credential(dir.path(), &key("k3j5h2g4m6n7p8q9r2s3t4u5v7"));
        assert!(matches!(token, Credential::MicrosoftRefresh(_)));
        assert_eq!(token.kind(), "microsoft_refresh");
        assert_eq!(token.secret(), "refresh-token");
    }

    #[cfg(unix)]
    #[test]
    fn a_mail_credential_and_its_folder_are_private() {
        let dir = tempfile::tempdir().unwrap();
        let k = key("abc");
        save_mail_credential(dir.path(), &k, &Credential::password("secret")).unwrap();
        assert_eq!(mode(&credential_path(dir.path(), &k)), 0o600);
        assert_eq!(
            mode(&dir.path().join(MAIL_CREDENTIALS_DIR)),
            0o700,
            "the folder must not be readable while a credential is written"
        );
    }

    #[test]
    fn a_second_save_replaces_the_credential_whole() {
        let dir = tempfile::tempdir().unwrap();
        let k = key("abc");
        save_mail_credential(
            dir.path(),
            &k,
            &Credential::password("first, much longer secret"),
        )
        .unwrap();
        save_mail_credential(dir.path(), &k, &Credential::microsoft_refresh("second")).unwrap();

        let raw = fs::read(credential_path(dir.path(), &k)).unwrap();
        let text = std::str::from_utf8(&raw).unwrap();
        assert!(
            !text.contains("first"),
            "the old secret must not survive in the file: {text}"
        );
        assert_eq!(read_credential(dir.path(), &k).secret(), "second");

        let leftovers: Vec<_> = fs::read_dir(dir.path().join(MAIL_CREDENTIALS_DIR))
            .unwrap()
            .filter_map(|entry| entry.ok())
            .filter(|entry| entry.file_name().to_string_lossy().contains(".tmp"))
            .collect();
        assert!(
            leftovers.is_empty(),
            "the atomic write must rename its temp file away"
        );
    }

    #[test]
    fn a_missing_credential_is_none_and_removing_one_is_idempotent() {
        let dir = tempfile::tempdir().unwrap();
        let k = key("abc");
        assert!(load_mail_credential(dir.path(), &k).unwrap().is_none());
        assert!(remove_mail_credential(dir.path(), &k).is_ok());

        save_mail_credential(dir.path(), &k, &Credential::password("secret")).unwrap();
        remove_mail_credential(dir.path(), &k).unwrap();
        assert!(load_mail_credential(dir.path(), &k).unwrap().is_none());
        assert!(!credential_path(dir.path(), &k).exists());
        assert!(remove_mail_credential(dir.path(), &k).is_ok());
    }

    #[test]
    fn a_copy_at_another_path_does_not_share_the_credential() {
        let dir = tempfile::tempdir().unwrap();
        let original = MailCredentialKey::new("drive-1", "Backups/mail.lunamailbak", "same-file");
        let copy = MailCredentialKey::new("drive-1", "Backups/mail copy.lunamailbak", "same-file");
        save_mail_credential(dir.path(), &original, &Credential::app_password("secret")).unwrap();

        assert!(
            load_mail_credential(dir.path(), &copy).unwrap().is_none(),
            "a byte copy must not inherit the original's sign-in"
        );
        remove_mail_credential(dir.path(), &copy).unwrap();
        assert!(
            load_mail_credential(dir.path(), &original)
                .unwrap()
                .is_some(),
            "deleting the copy must not remove the original's sign-in"
        );

        move_mail_credential(dir.path(), &original, &copy).unwrap();
        assert!(
            load_mail_credential(dir.path(), &original)
                .unwrap()
                .is_none()
        );
        assert_eq!(
            load_mail_credential(dir.path(), &copy)
                .unwrap()
                .unwrap()
                .secret(),
            "secret"
        );
    }

    #[test]
    fn a_file_id_cannot_reach_outside_the_credentials_folder() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path();
        let too_long = "x".repeat(MAX_FILE_ID_LEN + 1);
        for file_id in ["", "..", "../jwt_secret", "a/b", "a.xyz", too_long.as_str()] {
            let credential = Credential::password("secret");
            let k = key(file_id);
            assert!(
                save_mail_credential(dir, &k, &credential).is_err(),
                "save must refuse the id {file_id:?}"
            );
            assert!(
                load_mail_credential(dir, &k).is_err(),
                "load must refuse the id {file_id:?}"
            );
            assert!(
                remove_mail_credential(dir, &k).is_err(),
                "remove must refuse the id {file_id:?}"
            );
        }
        assert!(!dir.join("jwt_secret").exists());
        assert!(!dir.join(MAIL_CREDENTIALS_DIR).exists());
    }

    #[test]
    fn a_corrupt_or_empty_credential_is_an_error_not_an_empty_one() {
        let dir = tempfile::tempdir().unwrap();
        let k = key("abc");
        let path = credential_path(dir.path(), &k);
        fs::create_dir_all(path.parent().unwrap()).unwrap();

        for contents in [
            &b"not json"[..],
            br#"{"kind":"cookie","secret":"crumbs"}"#,
            br#"{"kind":"password","secret":""}"#,
        ] {
            fs::write(&path, contents).unwrap();
            assert!(
                load_mail_credential(dir.path(), &k).is_err(),
                "must refuse the credential {contents:?}"
            );
        }

        assert!(
            save_mail_credential(dir.path(), &k, &Credential::password("")).is_err(),
            "an empty secret is never saved"
        );
        fs::write(&path, br#"{"kind":"password","secret":"abcd efgh"}"#).unwrap();
        assert_eq!(
            read_credential(dir.path(), &k).secret(),
            "abcd efgh",
            "a stored secret is loaded exactly as it was saved"
        );
    }
}
