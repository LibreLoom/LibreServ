//! The restricted Stripe key for a form's payment question, kept outside the
//! form file as a 0600 secret.
//!
//! Each secret is named by the form file's id, not its path, so moving or
//! renaming a form keeps its key. A restored copy has a new id and needs the
//! key connected again. Keys are never logged and never shown back in full.

use std::fs::{self, OpenOptions};
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};

use anyhow::{Context, Result, bail};
use zeroize::Zeroizing;

/// The folder under the data directory that holds one file per form.
const SECRETS_DIR: &str = "form-secrets";
/// Longest key Luna accepts. Stripe keys are far shorter than this.
const MAX_KEY_LEN: usize = 200;
/// Suffix for each key file, so the file name is `{form file id}.key`.
const KEY_SUFFIX: &str = ".key";

/// Which Stripe environment a key belongs to. Test keys take no real money.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum KeyMode {
    Test,
    Live,
    Invalid,
}

/// Reads the environment from the key's prefix. The `sk_` keys are the older
/// secret-key names for the same two modes, so they map to the same modes.
pub(super) fn key_mode(key: &str) -> KeyMode {
    if key.starts_with("rk_test_") || key.starts_with("sk_test_") {
        KeyMode::Test
    } else if key.starts_with("rk_live_") || key.starts_with("sk_live_") {
        KeyMode::Live
    } else {
        KeyMode::Invalid
    }
}

/// Whether `key` is a publishable Stripe key (`pk_test_` or `pk_live_`, then
/// letters and digits). Publishable keys are meant for browsers; a secret or
/// restricted key (`sk_`, `rk_`) is never one, so it must never be sent to a
/// respondent. Mirrors `looksPublishable` in `PaymentOptions.jsx`.
pub(super) fn publishable_key_ok(key: &str) -> bool {
    let Some(rest) = key
        .strip_prefix("pk_test_")
        .or_else(|| key.strip_prefix("pk_live_"))
    else {
        return false;
    };
    key.len() <= MAX_KEY_LEN
        && !rest.is_empty()
        && rest.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
}

/// Checks a key before it is stored: present, short enough, printable ASCII
/// with no spaces, and one of the four known prefixes.
fn validate_key(key: &str) -> Result<()> {
    if key.is_empty() {
        bail!("Paste your Stripe key before saving.");
    }
    if key.len() > MAX_KEY_LEN {
        bail!("That Stripe key is too long. Check that you copied only the key.");
    }
    if !key.bytes().all(|b| b.is_ascii_graphic()) {
        bail!("That Stripe key has spaces or unusual characters. Copy it again from Stripe.");
    }
    if key_mode(key) == KeyMode::Invalid {
        bail!("That isn't a Stripe restricted key. It starts with rk_test_ or rk_live_.");
    }
    Ok(())
}

/// The file id must be a plain name, so it can never walk out of the folder.
fn validate_id(form_file_id: &str) -> Result<()> {
    let plain = !form_file_id.is_empty()
        && form_file_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_');
    if !plain {
        bail!("Luna couldn't find the key for this form.");
    }
    Ok(())
}

fn secrets_dir(data_dir: &Path) -> PathBuf {
    data_dir.join(SECRETS_DIR)
}

fn key_path(data_dir: &Path, form_file_id: &str) -> Result<PathBuf> {
    validate_id(form_file_id)?;
    Ok(secrets_dir(data_dir).join(format!("{form_file_id}{KEY_SUFFIX}")))
}

/// Stores the key for a form file, replacing any earlier key. The write goes
/// to a temp file first, is synced, then renamed over the old key, so a crash
/// leaves either the old key or the new one.
pub(super) fn save_key(data_dir: &Path, form_file_id: &str, key: &str) -> Result<()> {
    validate_key(key)?;
    let path = key_path(data_dir, form_file_id)?;
    let dir = secrets_dir(data_dir);
    fs::create_dir_all(&dir).context("Luna couldn't create the folder for Stripe keys.")?;

    let tmp = dir.join(format!(".{form_file_id}{KEY_SUFFIX}.tmp"));
    write_private(&tmp, key.as_bytes()).context("Luna couldn't save the Stripe key.")?;
    fs::rename(&tmp, &path).context("Luna couldn't save the Stripe key.")?;
    crate::datadir::sync_parent_directory(&path).context("Luna couldn't save the Stripe key.")?;
    Ok(())
}

/// Creates a file that only its owner can read, with the bytes written and
/// synced before the caller renames it into place.
fn write_private(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let mut options = OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
        options.mode(0o600);
        let mut file = options.open(path)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        // The mode in `open` is ignored for files that already existed, so set it again.
        fs::set_permissions(path, fs::Permissions::from_mode(0o600))?;
    }
    #[cfg(not(unix))]
    {
        let mut file = options.open(path)?;
        file.write_all(bytes)?;
        file.sync_all()?;
    }
    Ok(())
}

/// Reads the key for a form file. `Ok(None)` means no key has been saved for
/// this id, which is how a restored copy looks before it is reconnected.
pub(super) fn load_key(data_dir: &Path, form_file_id: &str) -> Result<Option<Zeroizing<String>>> {
    let path = key_path(data_dir, form_file_id)?;
    let bytes = match fs::read(&path) {
        Ok(bytes) => Zeroizing::new(bytes),
        Err(err) if err.kind() == ErrorKind::NotFound => return Ok(None),
        Err(_) => bail!("Luna couldn't read the Stripe key for this form."),
    };
    let text = std::str::from_utf8(&bytes)
        .map_err(|_| anyhow::anyhow!("Luna couldn't read the Stripe key for this form."))?;
    Ok(Some(Zeroizing::new(text.to_owned())))
}

/// Removes the key for a form file. Removing a key that is already gone is not an error.
pub(super) fn delete_key(data_dir: &Path, form_file_id: &str) -> Result<()> {
    let path = key_path(data_dir, form_file_id)?;
    match fs::remove_file(&path) {
        Ok(()) => {}
        Err(err) if err.kind() == ErrorKind::NotFound => return Ok(()),
        Err(_) => bail!("Luna couldn't remove the Stripe key for this form."),
    }
    crate::datadir::sync_parent_directory(&path).context("Luna couldn't remove the Stripe key.")?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const TEST_KEY: &str = "rk_test_51Hxample0123456789abcdef";
    const LIVE_KEY: &str = "rk_live_51Hxample0123456789abcdef";

    #[cfg(unix)]
    fn mode(path: &Path) -> u32 {
        use std::os::unix::fs::PermissionsExt;
        fs::metadata(path).unwrap().permissions().mode() & 0o777
    }

    #[test]
    fn key_mode_reads_the_prefix() {
        assert_eq!(key_mode("rk_test_abc"), KeyMode::Test);
        assert_eq!(key_mode("sk_test_abc"), KeyMode::Test);
        assert_eq!(key_mode("rk_live_abc"), KeyMode::Live);
        assert_eq!(key_mode("sk_live_abc"), KeyMode::Live);
        assert_eq!(key_mode("pk_test_abc"), KeyMode::Invalid);
        assert_eq!(key_mode(" rk_test_abc"), KeyMode::Invalid);
        assert_eq!(key_mode(""), KeyMode::Invalid);
    }

    #[test]
    fn only_pk_keys_are_publishable() {
        assert!(publishable_key_ok("pk_test_51Hxample"));
        assert!(publishable_key_ok("pk_live_51Hxample"));
        for bad in [
            "",
            "pk_test_",
            "sk_test_abc",
            "sk_live_abc",
            "rk_test_abc",
            "rk_live_abc",
            " pk_test_abc",
            "pk_test_a b",
            "PK_TEST_abc",
            "pk_other_abc",
        ] {
            assert!(!publishable_key_ok(bad), "{bad:?}");
        }
        assert!(!publishable_key_ok(&format!("pk_test_{}", "a".repeat(200))));
    }

    #[test]
    fn save_then_load_returns_the_same_key() {
        let dir = tempfile::tempdir().unwrap();
        save_key(dir.path(), "form-1", TEST_KEY).unwrap();
        let loaded = load_key(dir.path(), "form-1").unwrap().unwrap();
        assert_eq!(loaded.as_str(), TEST_KEY);
    }

    #[test]
    fn saving_again_replaces_the_old_key_and_leaves_no_temp_file() {
        let dir = tempfile::tempdir().unwrap();
        save_key(dir.path(), "form-1", TEST_KEY).unwrap();
        save_key(dir.path(), "form-1", LIVE_KEY).unwrap();
        assert_eq!(
            load_key(dir.path(), "form-1").unwrap().unwrap().as_str(),
            LIVE_KEY
        );
        let leftovers: Vec<_> = fs::read_dir(secrets_dir(dir.path()))
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().ends_with(".tmp"))
            .collect();
        assert!(leftovers.is_empty(), "the temp file must be renamed away");
    }

    #[test]
    fn a_missing_key_loads_as_none() {
        let dir = tempfile::tempdir().unwrap();
        assert!(load_key(dir.path(), "never-saved").unwrap().is_none());
    }

    #[test]
    fn delete_removes_the_key_and_is_idempotent() {
        let dir = tempfile::tempdir().unwrap();
        save_key(dir.path(), "form-1", TEST_KEY).unwrap();
        delete_key(dir.path(), "form-1").unwrap();
        assert!(load_key(dir.path(), "form-1").unwrap().is_none());
        delete_key(dir.path(), "form-1").unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn key_files_are_mode_0600() {
        let dir = tempfile::tempdir().unwrap();
        save_key(dir.path(), "form-1", TEST_KEY).unwrap();
        assert_eq!(mode(&secrets_dir(dir.path()).join("form-1.key")), 0o600);
        // Overwriting must also leave the private mode in place.
        save_key(dir.path(), "form-1", LIVE_KEY).unwrap();
        assert_eq!(mode(&secrets_dir(dir.path()).join("form-1.key")), 0o600);
    }

    #[test]
    fn a_moved_form_keeps_its_key_because_the_id_is_unchanged() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("drive");
        fs::create_dir_all(root.join("Surveys")).unwrap();
        fs::write(root.join("Surveys/rsvp.luna-form"), b"{}").unwrap();
        save_key(dir.path(), "form-1", TEST_KEY).unwrap();

        // The form moves to another folder and gets a new name; its id stays.
        fs::create_dir_all(root.join("Archive")).unwrap();
        fs::rename(
            root.join("Surveys/rsvp.luna-form"),
            root.join("Archive/rsvp-2026.luna-form"),
        )
        .unwrap();

        let loaded = load_key(dir.path(), "form-1").unwrap().unwrap();
        assert_eq!(loaded.as_str(), TEST_KEY);
    }

    #[test]
    fn a_restored_copy_with_a_new_id_has_no_key_until_reconnected() {
        let dir = tempfile::tempdir().unwrap();
        save_key(dir.path(), "form-1", TEST_KEY).unwrap();
        assert!(load_key(dir.path(), "form-2").unwrap().is_none());
    }

    #[test]
    fn ids_cannot_point_outside_the_secrets_folder() {
        let dir = tempfile::tempdir().unwrap();
        for id in ["", "../escape", "a/b", "a.b", "a b"] {
            assert!(save_key(dir.path(), id, TEST_KEY).is_err(), "id {id:?}");
            assert!(load_key(dir.path(), id).is_err(), "id {id:?}");
            assert!(delete_key(dir.path(), id).is_err(), "id {id:?}");
        }
    }

    #[test]
    fn invalid_keys_are_refused_before_anything_is_written() {
        let dir = tempfile::tempdir().unwrap();
        let too_long = format!("rk_test_{}", "a".repeat(MAX_KEY_LEN));
        let cases = [
            "",
            "pk_test_abc",
            "rk_test_has space",
            "rk_test_caf\u{e9}",
            "rk_test_tab\tinside",
            too_long.as_str(),
        ];
        for key in cases {
            assert!(save_key(dir.path(), "form-1", key).is_err(), "key {key:?}");
        }
        assert!(load_key(dir.path(), "form-1").unwrap().is_none());
    }

    #[test]
    fn a_key_at_the_length_limit_is_accepted() {
        let dir = tempfile::tempdir().unwrap();
        let key = format!("rk_live_{}", "a".repeat(MAX_KEY_LEN - "rk_live_".len()));
        assert_eq!(key.len(), MAX_KEY_LEN);
        save_key(dir.path(), "form-1", &key).unwrap();
    }

    #[test]
    fn error_messages_never_contain_the_key() {
        let dir = tempfile::tempdir().unwrap();
        let err = save_key(dir.path(), "form-1", "pk_test_secretvalue").unwrap_err();
        assert!(!format!("{err:?}").contains("secretvalue"));
    }
}
