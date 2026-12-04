//! The restricted Stripe key for a form's payment question.
//!
//! The key is sealed with this Luna's master key (`crate::secrets`) and saved
//! as `.stripe-key` in the form's files folder. It is never in the form file
//! and never sent to a browser. Because it sits in the form's folder, it moves,
//! renames and restores with the form; only this Luna can open it, so a folder
//! taken to another Luna just asks for the key again. Keys are never logged
//! and never shown back in full.

use std::fs;
use std::io::ErrorKind;
use std::path::Path;

use anyhow::{Context, Result, bail};
use zeroize::Zeroizing;

/// Name of the sealed key inside a form's files folder.
pub(super) const KEY_FILE: &str = ".stripe-key";
/// The form's payment name, kept apart from the key so deleting the key does
/// not detach answers that were already paid for.
pub(super) const TAG_FILE: &str = ".stripe-form-tag";
/// What the key is sealed for; a blob sealed for something else never opens here.
const PURPOSE: &str = "form-stripe-key";
/// Longest key Luna accepts. Stripe keys are far shorter than this.
const MAX_KEY_LEN: usize = 200;

/// A form's saved key and the tag that ties its payments to this form.
pub(super) struct Stored {
    pub key: Zeroizing<String>,
    /// Random, made when the first key is saved and kept when the key is
    /// replaced. Payments are tagged with it so one form's payment can't
    /// complete another form's response.
    pub form_tag: String,
}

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

/// The mode of a publishable key. Separate from [`key_mode`] so a secret-key
/// check never starts accepting a `pk_` value.
pub(super) fn publishable_mode(key: &str) -> KeyMode {
    if key.starts_with("pk_test_") {
        KeyMode::Test
    } else if key.starts_with("pk_live_") {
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

/// Stores the key in `files_dir`, replacing any earlier key. The write goes to
/// a temp file first, is synced, then renamed over the old key, so a crash
/// leaves either the old key or the new one. A link or folder left under the
/// key's name is replaced, never written through.
pub(super) fn save_key(data_dir: &Path, files_dir: &Path, key: &str) -> Result<()> {
    let form_tag = match load_key(data_dir, files_dir) {
        Ok(Some(old)) => old.form_tag,
        _ => load_tag(files_dir).unwrap_or_else(|| uuid::Uuid::new_v4().simple().to_string()),
    };
    save_key_tagged(data_dir, files_dir, key, &form_tag)
}

/// The form's payment name, if it has one. The value is not a secret, but a
/// stray write must not make a form take another form's payments.
fn load_tag(files_dir: &Path) -> Option<String> {
    let path = files_dir.join(TAG_FILE);
    let meta = fs::symlink_metadata(&path).ok()?;
    if !meta.is_file() {
        return None;
    }
    let text = fs::read_to_string(&path).ok()?;
    let tag = text.trim();
    (!tag.is_empty()).then(|| tag.to_string())
}

/// [`save_key`] with the form tag given, for the first save and for tests.
pub(super) fn save_key_tagged(
    data_dir: &Path,
    files_dir: &Path,
    key: &str,
    form_tag: &str,
) -> Result<()> {
    validate_key(key)?;
    let payload = Zeroizing::new(format!("{form_tag}\n{key}"));
    let sealed = crate::secrets::seal(data_dir, PURPOSE, payload.as_bytes())
        .context("Luna couldn't save the Stripe key.")?;

    fs::create_dir_all(files_dir).context("Luna couldn't save the Stripe key.")?;
    let tag_path = files_dir.join(TAG_FILE);
    if fs::read_to_string(&tag_path).ok().as_deref().map(str::trim) != Some(form_tag) {
        crate::secrets::write_private_file(&tag_path, form_tag.as_bytes())
            .context("Luna couldn't save the Stripe key.")?;
    }
    let path = files_dir.join(KEY_FILE);
    if let Ok(meta) = fs::symlink_metadata(&path)
        && meta.is_dir()
    {
        fs::remove_dir_all(&path).context("Luna couldn't save the Stripe key.")?;
    }
    crate::secrets::write_private_file(&path, &sealed)
        .context("Luna couldn't save the Stripe key.")?;
    Ok(())
}

/// Reads the key saved in `files_dir`. `Ok(None)` means there is no key this
/// Luna can use: none was saved, or the folder came from another Luna. Either
/// way the owner connects the key again. A link in place of the file is not
/// followed.
pub(super) fn load_key(data_dir: &Path, files_dir: &Path) -> Result<Option<Stored>> {
    let path = files_dir.join(KEY_FILE);
    match fs::symlink_metadata(&path) {
        Ok(meta) if meta.is_file() => {}
        Ok(_) => return Ok(None),
        Err(err) if err.kind() == ErrorKind::NotFound => return Ok(None),
        Err(_) => bail!("Luna couldn't read the Stripe key for this form."),
    }
    let sealed = fs::read(&path).context("Luna couldn't read the Stripe key for this form.")?;
    let Some(opened) = crate::secrets::open(data_dir, PURPOSE, &sealed)
        .context("Luna couldn't read the Stripe key for this form.")?
    else {
        return Ok(None);
    };
    let Ok(text) = std::str::from_utf8(&opened) else {
        return Ok(None);
    };
    let Some((form_tag, key)) = text.split_once('\n') else {
        return Ok(None);
    };
    Ok(Some(Stored {
        key: Zeroizing::new(key.to_owned()),
        form_tag: form_tag.to_owned(),
    }))
}

/// Removes the key saved in `files_dir`, keeping the form's payment name so a
/// key pasted again still matches answers that were already paid for.
/// Removing a key that is already gone is not an error.
pub(super) fn delete_key(files_dir: &Path) -> Result<()> {
    let path = files_dir.join(KEY_FILE);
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
    fn publishable_keys_carry_their_mode() {
        assert_eq!(publishable_mode("pk_test_abc"), KeyMode::Test);
        assert_eq!(publishable_mode("pk_live_abc"), KeyMode::Live);
        assert_eq!(publishable_mode("rk_test_abc"), KeyMode::Invalid);
        assert_eq!(publishable_mode(""), KeyMode::Invalid);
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
        let data = tempfile::tempdir().unwrap();
        let files = tempfile::tempdir().unwrap();
        save_key(data.path(), files.path(), TEST_KEY).unwrap();
        let loaded = load_key(data.path(), files.path()).unwrap().unwrap();
        assert_eq!(loaded.key.as_str(), TEST_KEY);
    }

    #[test]
    fn the_key_is_not_readable_in_the_file() {
        let data = tempfile::tempdir().unwrap();
        let files = tempfile::tempdir().unwrap();
        save_key(data.path(), files.path(), TEST_KEY).unwrap();
        let raw = fs::read(files.path().join(KEY_FILE)).unwrap();
        assert!(
            !raw.windows(TEST_KEY.len())
                .any(|w| w == TEST_KEY.as_bytes()),
            "the saved file must be ciphertext"
        );
    }

    #[test]
    fn saving_again_replaces_the_key_and_keeps_the_form_tag() {
        let data = tempfile::tempdir().unwrap();
        let files = tempfile::tempdir().unwrap();
        save_key(data.path(), files.path(), TEST_KEY).unwrap();
        let first = load_key(data.path(), files.path()).unwrap().unwrap();
        save_key(data.path(), files.path(), LIVE_KEY).unwrap();
        let second = load_key(data.path(), files.path()).unwrap().unwrap();
        assert_eq!(second.key.as_str(), LIVE_KEY);
        assert_eq!(second.form_tag, first.form_tag);
        let leftovers: Vec<_> = fs::read_dir(files.path())
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().contains(".tmp"))
            .collect();
        assert!(leftovers.is_empty(), "the temp file must be renamed away");
    }

    #[test]
    fn a_missing_key_loads_as_none() {
        let data = tempfile::tempdir().unwrap();
        let files = tempfile::tempdir().unwrap();
        assert!(load_key(data.path(), files.path()).unwrap().is_none());
        assert!(
            load_key(data.path(), &files.path().join("absent"))
                .unwrap()
                .is_none()
        );
    }

    #[test]
    fn delete_removes_the_key_and_is_idempotent() {
        let data = tempfile::tempdir().unwrap();
        let files = tempfile::tempdir().unwrap();
        save_key(data.path(), files.path(), TEST_KEY).unwrap();
        delete_key(files.path()).unwrap();
        assert!(load_key(data.path(), files.path()).unwrap().is_none());
        delete_key(files.path()).unwrap();
    }

    #[test]
    fn deleting_the_key_keeps_the_form_tag_for_a_later_key() {
        let data = tempfile::tempdir().unwrap();
        let files = tempfile::tempdir().unwrap();
        save_key(data.path(), files.path(), TEST_KEY).unwrap();
        let first = load_key(data.path(), files.path()).unwrap().unwrap();
        delete_key(files.path()).unwrap();
        assert!(files.path().join(TAG_FILE).is_file());

        save_key(data.path(), files.path(), LIVE_KEY).unwrap();
        let second = load_key(data.path(), files.path()).unwrap().unwrap();
        assert_eq!(second.form_tag, first.form_tag);
    }

    #[cfg(unix)]
    #[test]
    fn key_files_are_mode_0600() {
        let data = tempfile::tempdir().unwrap();
        let files = tempfile::tempdir().unwrap();
        save_key(data.path(), files.path(), TEST_KEY).unwrap();
        assert_eq!(mode(&files.path().join(KEY_FILE)), 0o600);
        assert_eq!(mode(&files.path().join(TAG_FILE)), 0o600);
        // Overwriting must also leave the private mode in place.
        save_key(data.path(), files.path(), LIVE_KEY).unwrap();
        assert_eq!(mode(&files.path().join(KEY_FILE)), 0o600);
        assert_eq!(mode(&files.path().join(TAG_FILE)), 0o600);
    }

    #[test]
    fn a_moved_or_renamed_folder_keeps_its_key() {
        let data = tempfile::tempdir().unwrap();
        let root = tempfile::tempdir().unwrap();
        let before = root.path().join("Surveys/rsvp.files");
        save_key(data.path(), &before, TEST_KEY).unwrap();
        let after = root.path().join("Archive/rsvp-2026.files");
        fs::create_dir_all(after.parent().unwrap()).unwrap();
        fs::rename(&before, &after).unwrap();
        let loaded = load_key(data.path(), &after).unwrap().unwrap();
        assert_eq!(loaded.key.as_str(), TEST_KEY);
    }

    #[test]
    fn a_folder_from_another_luna_asks_for_the_key_again() {
        let mine = tempfile::tempdir().unwrap();
        let theirs = tempfile::tempdir().unwrap();
        let files = tempfile::tempdir().unwrap();
        save_key(mine.path(), files.path(), TEST_KEY).unwrap();
        assert!(load_key(theirs.path(), files.path()).unwrap().is_none());
    }

    #[cfg(unix)]
    #[test]
    fn a_link_in_place_of_the_key_is_replaced_not_followed() {
        let data = tempfile::tempdir().unwrap();
        let files = tempfile::tempdir().unwrap();
        let elsewhere = tempfile::tempdir().unwrap();
        let target = elsewhere.path().join("target");
        fs::write(&target, b"untouched").unwrap();
        std::os::unix::fs::symlink(&target, files.path().join(KEY_FILE)).unwrap();
        assert!(load_key(data.path(), files.path()).unwrap().is_none());
        save_key(data.path(), files.path(), TEST_KEY).unwrap();
        assert_eq!(fs::read(&target).unwrap(), b"untouched");
        assert!(load_key(data.path(), files.path()).unwrap().is_some());
    }

    #[test]
    fn invalid_keys_are_refused_before_anything_is_written() {
        let data = tempfile::tempdir().unwrap();
        let files = tempfile::tempdir().unwrap();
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
            assert!(
                save_key(data.path(), files.path(), key).is_err(),
                "key {key:?}"
            );
        }
        assert!(load_key(data.path(), files.path()).unwrap().is_none());
    }

    #[test]
    fn a_key_at_the_length_limit_is_accepted() {
        let data = tempfile::tempdir().unwrap();
        let files = tempfile::tempdir().unwrap();
        let key = format!("rk_live_{}", "a".repeat(MAX_KEY_LEN - "rk_live_".len()));
        assert_eq!(key.len(), MAX_KEY_LEN);
        save_key(data.path(), files.path(), &key).unwrap();
    }

    #[test]
    fn error_messages_never_contain_the_key() {
        let data = tempfile::tempdir().unwrap();
        let files = tempfile::tempdir().unwrap();
        let err = save_key(data.path(), files.path(), "pk_test_secretvalue").unwrap_err();
        assert!(!format!("{err:?}").contains("secretvalue"));
    }
}
