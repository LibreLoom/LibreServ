//! Destination and overlap rules for backup jobs and sync pairs.

use std::path::{Component, Path, PathBuf};

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct LunaRef {
    pub drive_id: String,
    /// Relative path on the drive ("" = drive root).
    pub path: String,
}

impl LunaRef {
    pub fn normalized(drive_id: &str, path: &str) -> Self {
        Self {
            drive_id: drive_id.to_string(),
            path: normalize_remote(path),
        }
    }
}

pub fn normalize_remote(path: &str) -> String {
    path.trim()
        .trim_matches('/')
        .split('/')
        .filter(|s| !s.is_empty() && *s != ".")
        .collect::<Vec<_>>()
        .join("/")
}

pub fn paths_overlap(a: &str, b: &str) -> bool {
    let a = normalize_remote(a);
    let b = normalize_remote(b);
    if a == b {
        return true;
    }
    if a.is_empty() || b.is_empty() {
        // Drive root overlaps everything on that drive.
        return true;
    }
    a.starts_with(&(b.clone() + "/")) || b.starts_with(&(a + "/"))
}

pub fn local_paths_overlap(a: &Path, b: &Path) -> bool {
    let Ok(a) = a.canonicalize() else {
        return lexical_under(a, b) || lexical_under(b, a) || a == b;
    };
    let Ok(b) = b.canonicalize() else {
        return false;
    };
    a == b || a.starts_with(&b) || b.starts_with(&a)
}

fn lexical_under(child: &Path, parent: &Path) -> bool {
    let c: Vec<_> = child.components().collect();
    let p: Vec<_> = parent.components().collect();
    c.len() > p.len() && c.starts_with(&p)
}

pub fn validate_local_dirs(paths: &[String]) -> Result<Vec<PathBuf>, String> {
    let mut out = Vec::new();
    for p in paths {
        let path = PathBuf::from(p);
        if !path.is_dir() {
            return Err(format!(
                "“{p}” is not a folder on this computer. Choose a folder that exists."
            ));
        }
        out.push(path);
    }
    Ok(out)
}

pub fn validate_luna_folder(drive_id: &str, path: &str) -> Result<LunaRef, String> {
    if drive_id.is_empty()
        || !drive_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return Err("Choose a drive on Luna.".into());
    }
    let norm = normalize_remote(path);
    for part in norm.split('/').filter(|s| !s.is_empty()) {
        if part == ".." || part.contains('\0') {
            return Err("That Luna folder path is not valid.".into());
        }
    }
    Ok(LunaRef {
        drive_id: drive_id.to_string(),
        path: norm,
    })
}

/// Local child folder that will hold the synced Luna folder.
pub fn resolved_sync_local(parent: &Path, luna_folder_name: &str) -> Result<PathBuf, String> {
    if !parent.is_dir() {
        return Err(
            "Choose a folder on this computer that exists. Luna Desktop makes the synced folder inside it."
                .into(),
        );
    }
    let name = luna_folder_name.trim();
    if name.is_empty() || name == "." || name == ".." || name.contains('/') || name.contains('\\') {
        return Err("That Luna folder name is not valid for syncing.".into());
    }
    let child = parent.join(name);
    // Disallow syncing onto filesystem roots as the child itself when parent is `/`.
    if parent.components().count() <= 1
        && matches!(
            parent.components().next(),
            Some(Component::RootDir) | Some(Component::Prefix(_))
        )
    {
        return Err(
            "Choose a normal folder on this computer (for example your home folder), not the whole disk."
                .into(),
        );
    }
    Ok(child)
}

pub fn luna_folder_basename(path: &str) -> String {
    let norm = normalize_remote(path);
    if norm.is_empty() {
        return String::new();
    }
    norm.rsplit('/').next().unwrap_or("Luna").to_string()
}

/// Folder name on this computer for a whole-drive sync (drive label, filesystem-safe).
pub fn sanitize_sync_folder_name(name: &str) -> String {
    let cleaned: String = name
        .chars()
        .map(|c| match c {
            '/' | '\\' | '\0' => '-',
            c => c,
        })
        .collect::<String>()
        .trim()
        .trim_matches('.')
        .to_string();
    if cleaned.is_empty() || cleaned == "." || cleaned == ".." {
        "Luna Drive".into()
    } else {
        cleaned
    }
}

/// Local child folder name for a sync: Luna folder leaf, or a sanitized drive label for drive root.
pub fn sync_local_basename(remote_path: &str, drive_label: &str) -> String {
    let leaf = luna_folder_basename(remote_path);
    if leaf.is_empty() {
        sanitize_sync_folder_name(drive_label)
    } else {
        leaf
    }
}

/// A saved folder upload, kept whole so a sync can be checked against both
/// sides of it.
#[derive(Debug, Clone)]
pub struct ExistingBackup {
    pub sources: Vec<PathBuf>,
    pub dest: LunaRef,
}

/// A saved sync pair, kept whole so an upload can be checked against both
/// sides of it.
#[derive(Debug, Clone)]
pub struct ExistingSync {
    pub local: PathBuf,
    pub remote: LunaRef,
}

#[derive(Debug, Clone, Default)]
pub struct ExistingJobs {
    pub backups: Vec<ExistingBackup>,
    pub syncs: Vec<ExistingSync>,
}

/// Where a sync pair puts the contents of `remote` on this computer, or `None`
/// when the two folders are on different drives or do not overlap at all.
///
/// When `remote` sits inside the pair's Luna folder, the pair copies exactly
/// that folder down to the matching local subfolder. When `remote` is a
/// parent, the pair copies only its synced child, so the whole local root is
/// the place a matching upload could land. An upload touching that place is
/// what closes the loop; anything else is a copy.
fn synced_local_path(local: &Path, pair_remote: &LunaRef, remote: &LunaRef) -> Option<PathBuf> {
    if pair_remote.drive_id != remote.drive_id {
        return None;
    }
    let base = normalize_remote(&pair_remote.path);
    let target = normalize_remote(&remote.path);
    if target.is_empty() {
        // The drive root contains every synced folder.
        return Some(local.to_path_buf());
    }
    if base.is_empty() || target == base || target.starts_with(&(base.clone() + "/")) {
        let rel = if base.is_empty() {
            target.as_str()
        } else if target == base {
            ""
        } else {
            target.strip_prefix(&(base + "/"))?
        };
        return Some(if rel.is_empty() {
            local.to_path_buf()
        } else {
            local.join(rel)
        });
    }
    if base.starts_with(&(target + "/")) {
        // `remote` is a parent of the synced folder: an upload into it may
        // still land in the synced folder, whose local copy is the root.
        return Some(local.to_path_buf());
    }
    None
}

/// Check a new folder upload. Only two things are refused: another upload
/// writing into the same Luna folder (they would overwrite each other), and
/// an upload into a folder a sync copies back down over the uploaded files
/// (an endless copy loop). Overlap anywhere else is duplication, which is
/// allowed.
pub fn check_backup_against(
    sources: &[PathBuf],
    dest: &LunaRef,
    existing: &ExistingJobs,
) -> Result<(), String> {
    for sync in &existing.syncs {
        let Some(mapped) = synced_local_path(&sync.local, &sync.remote, dest) else {
            continue;
        };
        if sources.iter().any(|src| local_paths_overlap(src, &mapped)) {
            return Err(
                "This upload would copy a synced folder back into itself. Choose another folder on Luna, or stop that sync first."
                    .into(),
            );
        }
    }
    for other in &existing.backups {
        if other.dest.drive_id != dest.drive_id {
            continue;
        }
        if other.dest.path == dest.path {
            return Err(
                "Another folder upload already writes to this Luna folder. Two uploads in one place would overwrite each other's files."
                    .into(),
            );
        }
        if paths_overlap(&other.dest.path, &dest.path) {
            return Err(
                "This Luna folder sits inside another folder upload's folder (or the other way around). Two uploads in one place would overwrite each other's files."
                    .into(),
            );
        }
    }
    Ok(())
}

/// Check a new sync. Two syncs sharing a local folder (or one inside the
/// other) would fight over the same files, and a sync that would pull a
/// folder upload down over the files it uploads would loop. Other overlap is
/// duplication, which is allowed.
pub fn check_sync_against(
    local: &Path,
    remote: &LunaRef,
    existing: &ExistingJobs,
) -> Result<(), String> {
    for backup in &existing.backups {
        let Some(mapped) = synced_local_path(local, remote, &backup.dest) else {
            continue;
        };
        if backup
            .sources
            .iter()
            .any(|src| local_paths_overlap(&mapped, src))
        {
            return Err(
                "This sync would put a folder upload back inside itself. Choose another folder on this computer or on Luna, or stop that folder upload first."
                    .into(),
            );
        }
    }
    for other in &existing.syncs {
        if local_paths_overlap(local, &other.local) {
            return Err(
                "Another sync already uses this folder on this computer. Two syncs on one folder would fight over the same files."
                    .into(),
            );
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn remote_overlap_detects_nesting() {
        assert!(paths_overlap("a/b", "a/b"));
        assert!(paths_overlap("a", "a/b"));
        assert!(paths_overlap("a/b", "a"));
        assert!(!paths_overlap("a/b", "a/c"));
        assert!(paths_overlap("", "photos"));
    }

    #[test]
    fn basename_from_path() {
        assert_eq!(luna_folder_basename("Photos/Family"), "Family");
        assert_eq!(luna_folder_basename("Family"), "Family");
        assert_eq!(luna_folder_basename(""), "");
        assert_eq!(luna_folder_basename("/"), "");
    }

    #[test]
    fn sanitize_drive_label_for_local_folder() {
        assert_eq!(sanitize_sync_folder_name("Photos"), "Photos");
        assert_eq!(
            sanitize_sync_folder_name("Family / Media"),
            "Family - Media"
        );
        assert_eq!(sanitize_sync_folder_name("  "), "Luna Drive");
        assert_eq!(sanitize_sync_folder_name(".."), "Luna Drive");
        assert_eq!(sanitize_sync_folder_name(".hidden."), "hidden");
    }

    #[test]
    fn sync_basename_uses_drive_label_for_root() {
        assert_eq!(sync_local_basename("", "Archive"), "Archive");
        assert_eq!(sync_local_basename("Photos/Family", "Archive"), "Family");
    }

    #[test]
    fn drive_root_overlaps_every_folder_on_drive() {
        assert!(paths_overlap("", "photos"));
        assert!(paths_overlap("photos", ""));
    }

    fn luna(drive: &str, path: &str) -> LunaRef {
        LunaRef::normalized(drive, path)
    }

    fn upload(sources: &[&str], drive: &str, dest: &str) -> ExistingBackup {
        ExistingBackup {
            sources: sources.iter().map(PathBuf::from).collect(),
            dest: luna(drive, dest),
        }
    }

    fn sync(local: &str, drive: &str, remote: &str) -> ExistingSync {
        ExistingSync {
            local: PathBuf::from(local),
            remote: luna(drive, remote),
        }
    }

    #[test]
    fn uploads_may_reuse_a_synced_folder_elsewhere() {
        let existing = ExistingJobs {
            syncs: vec![sync("/home/me/Box", "d1", "Photos")],
            ..ExistingJobs::default()
        };
        // Same local folder as a sync, but a different Luna folder: duplication, not a loop.
        check_backup_against(
            &[PathBuf::from("/home/me/Box")],
            &luna("d1", "Archive"),
            &existing,
        )
        .unwrap();
    }

    #[test]
    fn upload_into_the_sync_of_the_same_folder_is_refused() {
        let existing = ExistingJobs {
            syncs: vec![sync("/home/me/Box", "d1", "Photos")],
            ..ExistingJobs::default()
        };
        for dest in ["Photos", "Photos/Upload", ""] {
            let err = check_backup_against(
                &[PathBuf::from("/home/me/Box")],
                &luna("d1", dest),
                &existing,
            )
            .unwrap_err();
            assert!(
                err.contains("synced folder back into itself"),
                "{dest}: {err}"
            );
        }
        // A folder outside the sync's local tree, or a sibling of the folder
        // the sync copies down, is a copy, not a loop.
        for (source, dest) in [
            ("/home/me/Other", "Photos/Upload"),
            ("/home/me/Box/Other", "Photos/Upload"),
        ] {
            check_backup_against(&[PathBuf::from(source)], &luna("d1", dest), &existing).unwrap();
        }
    }

    #[test]
    fn only_the_matching_sync_subfolder_closes_the_loop() {
        let existing = ExistingJobs {
            syncs: vec![sync("/home/me/Box", "d1", "Photos")],
            ..ExistingJobs::default()
        };
        // Photos/Upload comes down into Box/Upload, which this source covers.
        let err = check_backup_against(
            &[PathBuf::from("/home/me/Box/Upload")],
            &luna("d1", "Photos/Upload"),
            &existing,
        )
        .unwrap_err();
        assert!(err.contains("synced folder back into itself"), "{err}");
        // A sibling folder is duplicated, not fed back.
        check_backup_against(
            &[PathBuf::from("/home/me/Box/Other")],
            &luna("d1", "Photos/Upload"),
            &existing,
        )
        .unwrap();
    }

    #[test]
    fn two_uploads_into_one_folder_are_refused() {
        let existing = ExistingJobs {
            backups: vec![upload(&["/home/me/Box"], "d1", "Archive")],
            ..ExistingJobs::default()
        };
        for dest in ["Archive", "Archive/Inside", ""] {
            let err = check_backup_against(
                &[PathBuf::from("/home/me/Other")],
                &luna("d1", dest),
                &existing,
            )
            .unwrap_err();
            assert!(err.contains("Two uploads in one place"), "{dest}: {err}");
        }
        // Same path on another drive is a separate place.
        check_backup_against(
            &[PathBuf::from("/home/me/Other")],
            &luna("d2", "Archive"),
            &existing,
        )
        .unwrap();
    }

    #[test]
    fn uploads_may_share_a_source() {
        let existing = ExistingJobs {
            backups: vec![upload(&["/home/me/Box"], "d1", "Archive")],
            ..ExistingJobs::default()
        };
        check_backup_against(
            &[PathBuf::from("/home/me/Box")],
            &luna("d1", "Other"),
            &existing,
        )
        .unwrap();
    }

    #[test]
    fn sync_may_write_into_an_uploaded_folder_elsewhere() {
        let existing = ExistingJobs {
            backups: vec![upload(&["/home/me/Box"], "d1", "Archive")],
            ..ExistingJobs::default()
        };
        // The backup does not write into the synced Luna folder, so there is no loop.
        check_sync_against(
            &PathBuf::from("/home/me/Box"),
            &luna("d1", "Sync"),
            &existing,
        )
        .unwrap();
        // The synced folder sits inside the upload's destination, but the
        // upload reads a different local folder, so nothing comes back.
        check_sync_against(
            &PathBuf::from("/home/me/Elsewhere"),
            &luna("d1", "Archive/Inside"),
            &existing,
        )
        .unwrap();
    }

    #[test]
    fn sync_that_would_loop_is_refused() {
        let existing = ExistingJobs {
            backups: vec![upload(&["/home/me/Box"], "d1", "Archive")],
            ..ExistingJobs::default()
        };
        for remote in ["Archive", "Archive/Inside"] {
            let err = check_sync_against(
                &PathBuf::from("/home/me/Box"),
                &luna("d1", remote),
                &existing,
            )
            .unwrap_err();
            assert!(
                err.contains("folder upload back inside itself"),
                "{remote}: {err}"
            );
        }
    }

    #[test]
    fn two_syncs_may_not_share_a_local_folder() {
        let existing = ExistingJobs {
            syncs: vec![sync("/home/me/Box", "d1", "Photos")],
            ..ExistingJobs::default()
        };
        for local in ["/home/me/Box", "/home/me/Box/Inside"] {
            let err = check_sync_against(&PathBuf::from(local), &luna("d1", "Music"), &existing)
                .unwrap_err();
            assert!(err.contains("Two syncs on one folder"), "{local}: {err}");
        }
    }

    #[test]
    fn two_syncs_may_sync_the_same_luna_folder() {
        let existing = ExistingJobs {
            syncs: vec![sync("/home/me/A", "d1", "Photos")],
            ..ExistingJobs::default()
        };
        for remote in ["Photos", "Photos/Family"] {
            check_sync_against(&PathBuf::from("/home/me/B"), &luna("d1", remote), &existing)
                .unwrap();
        }
    }

    #[test]
    fn nested_sources_may_go_to_one_folder() {
        let dir = tempfile::tempdir().unwrap();
        let sub = dir.path().join("sub");
        std::fs::create_dir(&sub).unwrap();
        let sources = vec![
            dir.path().to_string_lossy().into_owned(),
            sub.to_string_lossy().into_owned(),
        ];
        assert_eq!(validate_local_dirs(&sources).unwrap().len(), 2);
    }
}
