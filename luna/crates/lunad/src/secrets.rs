//! Luna's secrets: the sign-in signing key, and sealing for secrets that
//! live inside a user's own file.
//!
//! A secret that belongs to a file (a form's Stripe key) is sealed with this
//! Luna's master key and saved next to that file, so it moves, renames and
//! restores with the file. Only this Luna can open it; anyone who copies the
//! file elsewhere sees ciphertext. The master key is a 0600 file in the data
//! folder.

use std::fs;
use std::io::Write;
use std::path::Path;

use argon2::password_hash::rand_core::{OsRng, RngCore};
use chacha20poly1305::aead::{Aead, Payload};
use chacha20poly1305::{Key, KeyInit, XChaCha20Poly1305, XNonce};
use hkdf::Hkdf;
use rusqlite::Connection;
use sha2::Sha256;
use zeroize::Zeroizing;

use crate::db;

const JWT_FILE: &str = "jwt_secret";
const MASTER_FILE: &str = "master_key";
/// First byte of every sealed blob, so the format can change later.
const SEAL_VERSION: u8 = 1;
const NONCE_LEN: usize = 24;

/// A private file written to a temp name, waiting to be renamed into place.
/// Dropping it without [`commit`](Self::commit) or [`discard`](Self::discard)
/// leaves the temp file behind, so call one of them.
pub struct StagedFile {
    path: std::path::PathBuf,
    temp: std::path::PathBuf,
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

static MASTER_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// Load or create this Luna's master key (32 random bytes, 0600).
fn master_key(data_dir: &Path) -> anyhow::Result<Zeroizing<Vec<u8>>> {
    let _guard = MASTER_LOCK.lock().unwrap_or_else(|p| p.into_inner());
    let path = data_dir.join(MASTER_FILE);
    match fs::read(&path) {
        Ok(bytes) if bytes.len() == 32 => return Ok(Zeroizing::new(bytes)),
        Ok(_) => anyhow::bail!("Luna's secrets key is damaged."),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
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
}
