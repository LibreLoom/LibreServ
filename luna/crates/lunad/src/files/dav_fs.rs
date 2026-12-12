//! WebDAV filesystem that never follows symlinks out of (or inside) a drive.
//!
//! dav-server's LocalFs uses ordinary `open`/`metadata`, which follow
//! symlinks. This backend resolves every path with `resolve_child_nofollow`
//! and opens files with `O_NOFOLLOW`.
//!
//! [`GrantFs`] wraps [`JailedFs`] and enforces the same folder grants as the
//! file API (admins see everything; members only what they were granted).

use std::collections::{BTreeMap, BTreeSet};
use std::ffi::CString;
use std::io::{Read, Seek, SeekFrom, Write};
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::SystemTime;

use bytes::{Buf, Bytes};
use dav_server::davpath::DavPath;
use dav_server::fs::{
    DavDirEntry, DavFile, DavFileSystem, DavMetaData, FsError, FsFuture, FsResult, FsStream,
    OpenOptions, ReadDirMeta,
};
use luna_core::path::{PathError, resolve_child_nofollow, resolve_for_create_nofollow};

use crate::access::{CAP_EDIT, CAP_UPLOAD, CAP_VIEW};
use crate::auth::CurrentUser;

#[derive(Clone)]
pub struct JailedFs {
    root: PathBuf,
    /// Who is acting, so a copy of a private file becomes theirs.
    actor: Option<String>,
    /// Source and destination (drive-relative) of a COPY in progress, so the
    /// plain creates a folder copy turns into can tell which ones copy a
    /// private folder.
    copy: Option<(String, String)>,
    /// Logical root of a recursive COPY's staging tree, when this handle
    /// builds inside one (see the folder COPY staging on `GrantFs`). Paths
    /// at or under it are this request's own work in progress under a
    /// reserved Luna name, so the reserved-name check lets them pass on
    /// this handle only.
    staging_root: Option<String>,
    /// Open handle on the staging root directory this request created.
    /// Child writes and reads under `staging_root` walk down from this
    /// handle instead of resolving the staging pathname from the drive
    /// root, so a replacement swapped in at the staging leaf while the
    /// tree builds cannot receive this request's children: the handle
    /// still names the exact directory the staging root was created as.
    /// Set when a recursive folder COPY's staging tree is recorded;
    /// `None` on every other handle.
    staging_anchor: Option<Arc<std::fs::File>>,
    /// Ids of the private rows this handle created inside its staging
    /// tree. A Luna rename of the staging parent re-keys those rows to
    /// the new logical path, so cleanup cannot find them by the staging
    /// paths recorded at creation; the ids still name the same rows
    /// wherever they moved (see `GrantFs::remove_staging_rows`).
    staging_row_ids: Option<Arc<Mutex<BTreeSet<String>>>>,
    /// Walk identities recorded at the exact metadata a directory walk was
    /// handed: `symlink_metadata` results and listing entries. The owning
    /// `GrantFs` shares this map, so a buffered remove can require the
    /// entry dav-server inspected instead of whatever stands at the path
    /// when the remove call arrives. `None` on a bare jailed handle.
    walk_identities: Option<Arc<Mutex<BTreeMap<String, Option<(u64, u64)>>>>>,
}

/// How a rename moved its document on disk.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
enum RenameDiskMove {
    /// A plain no-replace move (`try_rename_move`).
    Plain,
    /// A capitals-only respelling (`rename_case_only`).
    CaseOnly,
    /// The entry never moved on disk (a private item's opaque disk name,
    /// or a same-folder private rename onto that same name).
    #[default]
    StayedPut,
}

/// What a landed rename did, so a caller whose later commit step fails
/// can undo it directly from this record instead of re-running the
/// rename in reverse (a reverse rename re-decides companionship at the
/// restored name and can refuse on a sidecar the forward move left
/// behind). Meaningful only on success; on failure the rename has
/// already undone itself and the caller disregards the record.
#[derive(Debug, Default)]
struct RenameRecord {
    /// Companions the strict form mover carried, as `(dest, src)` pairs
    /// in forward order.
    moved_companions: Vec<(PathBuf, PathBuf)>,
    /// Disk path the document moved from, spelled as stored.
    src_disk: PathBuf,
    /// Disk path the document moved to (the same path when it stayed put).
    dest_disk: PathBuf,
    /// How the document moved on disk.
    disk_move: RenameDiskMove,
    /// Logical source path, for reversing the private row repath.
    logical_from: String,
    /// Logical destination path, for reversing the private row repath.
    logical_to: String,
    /// Whether the private row repath landed (and so is due back).
    private_repathed: bool,
}

impl JailedFs {
    #[allow(dead_code)] // kept for unit tests / simple jail without photos hooks
    pub fn new(root: impl AsRef<Path>) -> Self {
        Self {
            root: root.as_ref().to_path_buf(),
            actor: None,
            copy: None,
            staging_root: None,
            staging_anchor: None,
            staging_row_ids: None,
            walk_identities: None,
        }
    }

    fn rel(path: &DavPath) -> FsResult<String> {
        let p = path.as_rel_ospath();
        let s = p.to_str().ok_or(FsError::Forbidden)?;
        // The one spelling REST, grants and private rows agree on: `a//b`
        // ≡ `a/b`, `.` folds away, `..` and `\` are refused outright.
        crate::files::canonical_rel(s).map_err(|_| FsError::Forbidden)
    }

    fn map_err(err: PathError) -> FsError {
        match err {
            PathError::Escape | PathError::Absolute => FsError::Forbidden,
            PathError::NotFound(_) => FsError::NotFound,
            PathError::Io(e) => io_to_fs(e),
        }
    }

    /// Is `rel` inside this handle's COPY staging tree?
    fn at_staging(&self, rel: &str) -> bool {
        let Some(root) = &self.staging_root else {
            return false;
        };
        let rel = rel.trim_matches('/');
        rel == root
            || rel
                .strip_prefix(root.as_str())
                .is_some_and(|rest| rest.starts_with('/'))
    }

    /// Reserved Luna names stay unaddressable -- except this handle's own
    /// staging tree, which the request creating it must be able to build.
    /// The check runs on the resolved entry, not the requested spelling:
    /// a case variant or a VFAT 8.3 short name reaches the same reserved
    /// entry, so it is refused here during path resolution (see
    /// `files::rel_resolves_to_internal_temp`).
    fn reserved_blocked(&self, rel: &str) -> bool {
        (is_reserved(rel) || crate::files::rel_resolves_to_internal_temp(&self.root, rel))
            && !self.at_staging(rel)
    }

    /// Record a private row id this staging handle created, so cleanup
    /// can remove the row by id after a rename of the staging parent
    /// re-keyed it to a new logical path.
    fn track_staging_row(&self, id: &str) {
        if let Some(ids) = &self.staging_row_ids
            && let Ok(mut guard) = ids.lock()
        {
            guard.insert(id.to_string());
        }
    }

    /// Record the identity of the exact metadata a walk was handed for
    /// `rel`. The first capture wins for the whole request: a replacement
    /// landing after the inspection must never become the expected entry.
    fn note_walk_identity(&self, rel: &str, identity: Option<(u64, u64)>) {
        if let Some(map) = &self.walk_identities
            && let Ok(mut guard) = map.lock()
        {
            guard
                .entry(rel.trim_matches('/').to_string())
                .or_insert(identity);
        }
    }

    /// Does this handle anchor `rel` to its captured staging root?
    fn staging_anchored(&self, rel: &str) -> bool {
        self.staging_anchor.is_some() && self.at_staging(rel)
    }

    /// The logical components of `rel` below this handle's staging
    /// root: empty for the root itself, `None` outside the tree.
    fn staging_suffix(&self, rel: &str) -> Option<Vec<String>> {
        let root = self.staging_root.as_deref()?.trim_matches('/');
        let rel = rel.trim_matches('/');
        if rel == root {
            return Some(Vec::new());
        }
        let rest = rel.strip_prefix(root)?.strip_prefix('/')?;
        if rest.is_empty() {
            return None;
        }
        Some(rest.split('/').map(str::to_string).collect())
    }

    /// Open the directory named by `components` below the staging
    /// root, walking down from the captured staging-root handle one
    /// component at a time. Every step is an `openat` on the previous
    /// directory's handle, with private segments spelled by their
    /// disk names, so the chain lands in the directory this request
    /// created even if the staging pathname (or an ancestor of it)
    /// was swapped for a replacement while the copy builds.
    fn staging_dir_handle(&self, components: &[String]) -> FsResult<Arc<std::fs::File>> {
        let anchor = self.staging_anchor.clone().ok_or(FsError::Forbidden)?;
        let mut logical = self
            .staging_root
            .as_deref()
            .unwrap_or("")
            .trim_matches('/')
            .to_string();
        let mut current = anchor;
        for comp in components {
            if comp.is_empty() || comp == "." || comp == ".." {
                return Err(FsError::Forbidden);
            }
            let next = if logical.is_empty() {
                comp.clone()
            } else {
                format!("{logical}/{comp}")
            };
            let disk_leaf =
                crate::private::disk_leaf(&self.root, &next).unwrap_or_else(|| comp.clone());
            let opened = open_dir_at(&current, &disk_leaf)?;
            current = Arc::new(opened);
            logical = next;
        }
        Ok(current)
    }

    /// The parent handle and leaf for a staging-tree path: the handle
    /// on the directory the leaf is created in, the leaf's logical
    /// name, and the parent's logical path. The staging root itself
    /// has no parent inside the anchor and is refused here.
    fn staging_parent_handle(&self, rel: &str) -> FsResult<(Arc<std::fs::File>, String, String)> {
        let comps = self.staging_suffix(rel).ok_or(FsError::Forbidden)?;
        let (leaf, parent_comps) = comps.split_last().ok_or(FsError::Forbidden)?;
        let root = self
            .staging_root
            .as_deref()
            .unwrap_or("")
            .trim_matches('/')
            .to_string();
        let parent_logical = if parent_comps.is_empty() {
            root
        } else {
            format!("{root}/{}", parent_comps.join("/"))
        };
        let parent = self.staging_dir_handle(parent_comps)?;
        Ok((parent, leaf.clone(), parent_logical))
    }

    /// Identity of the entry `logical_rel` names inside an anchored
    /// parent handle, with private disk names in place. `None` when
    /// nothing is there.
    fn staging_entry_identity(
        &self,
        parent: &std::fs::File,
        logical_rel: &str,
    ) -> Option<(u64, u64)> {
        let leaf = logical_rel.trim_matches('/').rsplit('/').next()?;
        let disk_leaf =
            crate::private::disk_leaf(&self.root, logical_rel).unwrap_or_else(|| leaf.to_string());
        entry_identity_at_in(parent, &disk_leaf)
    }

    /// Metadata of a staging-tree entry, taken through the anchored
    /// handle chain instead of by resolving the staging pathname.
    fn staging_metadata(&self, rel: &str) -> FsResult<std::fs::Metadata> {
        let comps = self.staging_suffix(rel).ok_or(FsError::Forbidden)?;
        if comps.is_empty() {
            let anchor = self.staging_anchor.clone().ok_or(FsError::Forbidden)?;
            return anchor.metadata().map_err(io_to_fs);
        }
        let (parent, leaf, _parent_logical) = self.staging_parent_handle(rel)?;
        let disk_leaf = crate::private::disk_leaf(&self.root, rel).unwrap_or_else(|| leaf.clone());
        let entry = open_entry_at(&parent, &disk_leaf)?;
        entry.metadata().map_err(io_to_fs)
    }

    /// [`DavFileSystem::read_dir`] inside an anchored staging tree:
    /// children are listed and statted through the captured
    /// staging-root handle chain, so a replacement at the staging
    /// leaf cannot be listed as this request's half-built tree.
    fn read_dir_anchored(&self, rel: &str) -> FsResult<FsStream<Box<dyn DavDirEntry>>> {
        use std::os::unix::ffi::OsStrExt;
        use std::os::unix::io::AsRawFd;
        let comps = self.staging_suffix(rel).ok_or(FsError::Forbidden)?;
        let dir = self.staging_dir_handle(&comps)?;
        // SAFETY: `dup` returns a second descriptor for the same
        // directory; `fdopendir` below takes ownership of that
        // duplicate only.
        let dup_fd = unsafe { libc::dup(dir.as_raw_fd()) };
        if dup_fd < 0 {
            return Err(io_to_fs(std::io::Error::last_os_error()));
        }
        // SAFETY: `fdopendir` takes ownership of `dup_fd`; `closedir`
        // below releases it. The `dir` handle stays open throughout.
        let dirp = unsafe { libc::fdopendir(dup_fd) };
        if dirp.is_null() {
            // SAFETY: `dup_fd` is still ours when `fdopendir` fails.
            unsafe { libc::close(dup_fd) };
            return Err(io_to_fs(std::io::Error::last_os_error()));
        }
        let mut names: Vec<std::ffi::OsString> = Vec::new();
        loop {
            // SAFETY: `dirp` is a live directory stream until closed.
            let ent = unsafe { libc::readdir(dirp) };
            if ent.is_null() {
                break;
            }
            // SAFETY: the entry belongs to the stream and stays valid
            // until the next `readdir` or `closedir`; its name bytes
            // are copied out here.
            let child = unsafe { std::ffi::CStr::from_ptr((*ent).d_name.as_ptr()) };
            let bytes = child.to_bytes();
            if bytes == b"." || bytes == b".." {
                continue;
            }
            names.push(std::ffi::OsStr::from_bytes(bytes).to_os_string());
        }
        unsafe { libc::closedir(dirp) };
        let private = crate::private::children_of(&self.root, rel.trim_matches('/'));
        let mut entries: Vec<FsResult<Box<dyn DavDirEntry>>> = Vec::new();
        for name in names {
            let Some(disk_s) = name.to_str() else {
                continue;
            };
            let item = private.get(disk_s);
            if item.is_none() && is_reserved(disk_s) {
                continue;
            }
            let name_s = item.map_or(disk_s, |i| i.name());
            let meta =
                match open_entry_at(&dir, disk_s).and_then(|f| f.metadata().map_err(io_to_fs)) {
                    Ok(meta) => meta,
                    Err(e) => {
                        entries.push(Err(e));
                        continue;
                    }
                };
            self.note_walk_identity(
                &GrantFs::join_child(rel.trim_matches('/'), &name_s),
                Some(crate::files::entry_identity(&meta)),
            );
            entries.push(Ok(Box::new(DirEntry {
                name: name_s.as_bytes().to_vec(),
                meta,
            }) as Box<dyn DavDirEntry>));
        }
        let stream = futures_util::stream::iter(entries);
        Ok(Box::pin(stream) as FsStream<Box<dyn DavDirEntry>>)
    }

    /// The open itself, without the async wrapper. `GrantFs` calls this while
    /// holding the DB lock so a delete cannot stage a form between the staging
    /// check and a write that truncates the live document.
    fn open_rel(&self, rel: &str, options: OpenOptions) -> FsResult<Box<dyn DavFile>> {
        if self.reserved_blocked(rel) {
            return Err(FsError::NotFound);
        }
        let disk = if options.create || options.create_new {
            check_dav_name(&self.root, rel)?;
            resolve_for_create_nofollow(&self.root, rel).map_err(Self::map_err)?
        } else {
            resolve_child_nofollow(&self.root, rel).map_err(Self::map_err)?
        };
        let mut opts = std::fs::OpenOptions::new();
        opts.read(options.read)
            .write(options.write)
            .append(options.append)
            .truncate(options.truncate)
            .create(options.create)
            .create_new(options.create_new)
            .custom_flags(libc::O_NOFOLLOW);
        let file = opts.open(&disk).map_err(io_to_fs)?;
        let durable = open_write_requested(&options)
            && crate::files::fsrules::rules_at(&self.root).is_restricted();
        Ok(Box::new(File { file, durable }) as Box<dyn DavFile>)
    }

    /// On-disk path of an existing entry, with private disk names in place.
    /// `GrantFs` uses it to place a PUT's temp file beside the document it
    /// will eventually replace, on the same filesystem.
    fn existing_path(&self, rel: &str) -> FsResult<PathBuf> {
        if self.reserved_blocked(rel) {
            return Err(FsError::NotFound);
        }
        resolve_child_nofollow(&self.root, rel).map_err(Self::map_err)
    }

    /// On-disk path a new entry will occupy, resolved without opening it.
    /// `GrantFs` stages creates beside their final path so a rejected body
    /// leaves nothing at the address a retry with `If-None-Match: *` checks.
    fn create_path(&self, rel: &str) -> FsResult<PathBuf> {
        if self.reserved_blocked(rel) {
            return Err(FsError::NotFound);
        }
        check_dav_name(&self.root, rel)?;
        resolve_for_create_nofollow(&self.root, rel).map_err(Self::map_err)
    }

    /// The rename itself, without the async wrapper. `GrantFs` calls this
    /// while holding the DB lock so a form cannot be staged between its
    /// staging check and the disk move.
    fn rename_rel(&self, from_rel: &str, to_rel: &str) -> FsResult<()> {
        self.rename_rel_recording(from_rel, to_rel).0
    }

    /// [`Self::rename_rel`] plus the undo record of a landed rename, for
    /// the caller (`GrantFs::move_checked`) whose grant commit runs
    /// after the rename and must be able to undo it directly.
    fn rename_rel_recording(&self, from_rel: &str, to_rel: &str) -> (FsResult<()>, RenameRecord) {
        match self.rename_rel_inner(from_rel, to_rel) {
            Ok(record) => (Ok(()), record),
            Err(e) => (Err(e), RenameRecord::default()),
        }
    }

    fn rename_rel_inner(&self, from_rel: &str, to_rel: &str) -> FsResult<RenameRecord> {
        if self.reserved_blocked(from_rel) || self.reserved_blocked(to_rel) {
            return Err(FsError::Forbidden);
        }
        check_dav_name(&self.root, to_rel)?;
        let src = resolve_child_nofollow(&self.root, from_rel).map_err(Self::map_err)?;
        let dest = resolve_for_create_nofollow(&self.root, to_rel).map_err(Self::map_err)?;
        let from_real = from_rel.trim_matches('/');
        let to_real = to_rel.trim_matches('/');
        // The source disk path spelled as stored, once, for every move
        // and rollback below: on a case-insensitive drive the resolved
        // `src` carries the request's capitals, and moving back to that
        // spelling would recreate the entry under the wrong name. When
        // the listing lookup misses an alias the kernel accepts (a VFAT
        // short name, a non-ASCII case variant), the stored entry is
        // resolved by identity from the already-validated source path
        // instead of falling back to the request spelling.
        let src_stored =
            verified_stored_disk_path(&self.root, from_real, &src).unwrap_or_else(|| src.clone());
        // Resolve the actual spelling of both endpoints first, from the
        // validated stored entries. Private rows are keyed on logical
        // paths, but a private parent sits on disk under an opaque
        // `.luna-` name: booking the on-disk path would key every
        // descendant under that opaque name, and a listing by logical path
        // would lose them. Translating the resolved disk paths back to
        // logical paths keeps the rows (and a private child renamed here)
        // findable by their real names. The listing lookup alone misses
        // kernel aliases it never shows (a VFAT short name, a non-ASCII
        // case variant), so both endpoints come from the stored entries
        // above, falling back to the listing spellings only when a stored
        // entry cannot be translated.
        let logical_from = logical_path_for_stored_disk(&self.root, &src_stored)
            .or_else(|| crate::files::actual_logical_rel(&self.root, from_real))
            .unwrap_or_else(|| from_real.to_string());
        let stored_dest_parent = stored_dest_parent_disk(&self.root, to_real, &dest);
        let logical_to = stored_dest_parent
            .as_deref()
            .and_then(|parent| logical_dest_from_parent_disk(&self.root, to_real, parent))
            .unwrap_or_else(|| crate::files::actual_logical_dest(&self.root, to_real));
        let dest_stored = resolve_child_nofollow(&self.root, to_real)
            .ok()
            .and_then(|resolved| verified_stored_disk_path(&self.root, to_real, &resolved));
        // The verified same-entry verdict the outer MOVE already
        // reached: both endpoints resolve to the very entry, checked
        // by parent and entry identity. A destination spelling the
        // name fold does not equate (a VFAT short leaf name) still
        // names this entry, so the fold-only test below must not
        // send it down the plain no-replace rename onto itself.
        let verified_same_entry = dest_stored.as_deref() == Some(src_stored.as_path())
            || same_entry_endpoints(&self.root, from_real, to_real);
        // Return any companions the checked form move below carried to
        // their source paths, newest first. A later step that refuses
        // (a companion path already taken, or the private re-key
        // failing) must not leave a form's answers or uploads at the
        // destination while the document itself goes back.
        let undo_companions = |moved_companions: &[(PathBuf, PathBuf)]| {
            for (dest_companion, src_companion) in moved_companions.iter().rev() {
                if let Err(e) = crate::files::rename_noreplace_with_checked_fallback(
                    dest_companion,
                    src_companion,
                ) {
                    tracing::warn!(error = %e, from = %dest_companion.display(), to = %src_companion.display(), "could not return a form companion after a failed WebDAV rename");
                }
            }
        };
        // Detect a capitals-only change on the resolved logical paths,
        // before any disk names are compared. A private leaf sits on disk
        // under an opaque `.luna-` name, so comparing the source's disk
        // basename with the destination's logical basename never matches:
        // the rename fell through to a no-replace move of the opaque file
        // onto itself and failed. The logical paths name the same entry
        // whenever they differ only in capitals. A request that only
        // respells an ancestor lands here too, with both sides resolving
        // to the stored path, and is a no-op rename of that same entry.
        // Compare through the drive's name fold, not plain lowercase: on
        // exFAT the Greek sigma spellings are one name, so a sigma-only
        // respelling takes this case-only path instead of a plain rename
        // onto itself.
        let logical_rules = crate::files::fsrules::rules_at(&self.root);
        // Same entry through a spelling the fold does not equate (a
        // VFAT short leaf name): the destination already is the
        // source under its stored name, so nothing moves on disk and
        // the logical destination is the stored source spelling, not
        // the alias leaf. The checked companion move runs with both
        // endpoints at the stored name, which skips companions
        // already beside the entry, exactly as a private item's
        // same-entry rename below does; the private row re-key is a
        // same-to-same no-op.
        if verified_same_entry
            && logical_rules.name_key(&logical_from) != logical_rules.name_key(&logical_to)
        {
            let leaf = logical_from.rsplit('/').next().unwrap_or(&logical_from);
            let (moved_companions, companion_result) =
                crate::api::forms::repath_form_files_named_checked_strict_recording(
                    &self.root,
                    &src_stored,
                    leaf,
                    &self.root,
                    &src_stored,
                    leaf,
                );
            if let Err(e) = companion_result {
                undo_companions(&moved_companions);
                return Err(io_to_fs(e));
            }
            if let Err(e) = crate::private::repath(&self.root, &logical_from, &logical_from) {
                tracing::warn!(error = ?e, from = %logical_from, "could not re-key a private item after a same-entry alias rename; returning its form companions");
                undo_companions(&moved_companions);
                return Err(FsError::GeneralFailure);
            }
            return Ok(RenameRecord {
                moved_companions,
                src_disk: src_stored.clone(),
                dest_disk: src_stored.clone(),
                disk_move: RenameDiskMove::StayedPut,
                logical_from: logical_from.clone(),
                logical_to: logical_from,
                private_repathed: true,
            });
        }
        let logical_case_only = logical_rules.case_insensitive
            && logical_rules.name_key(&logical_from) == logical_rules.name_key(&logical_to)
            && (logical_from != logical_to || from_real != to_real)
            && dest_stored.as_deref() == Some(src_stored.as_path());
        if logical_case_only
            || (case_insensitive_at(&self.root)
                && crate::files::fsrules::is_case_only_change(&src, &dest)
                && (dest_stored.is_none() || dest_stored.as_deref() == Some(src_stored.as_path())))
        {
            if crate::private::item_at(&self.root, &logical_from).is_some() {
                // The item itself is private: its disk name carries no
                // logical spelling to recapitalize, so the entry stays put
                // and only its row moves to the new capitals. Its form
                // companions still follow the logical name (the uploads
                // folder is hashed from it), so they move first, while
                // the row still names the old logical name and the
                // source companion paths resolve from it. The logical
                // leaf names say which folder each end owns, because
                // both disk endpoints carry the one opaque disk name.
                let (moved_companions, companion_result) =
                    crate::api::forms::repath_form_files_named_checked_strict_recording(
                        &self.root,
                        &src_stored,
                        logical_from.rsplit('/').next().unwrap_or(&logical_from),
                        &self.root,
                        &src_stored,
                        logical_to.rsplit('/').next().unwrap_or(&logical_to),
                    );
                if let Err(e) = companion_result {
                    undo_companions(&moved_companions);
                    return Err(io_to_fs(e));
                }
                if let Err(e) = crate::private::repath(&self.root, &logical_from, &logical_to) {
                    tracing::warn!(error = ?e, from = %logical_from, to = %logical_to, "could not re-key a private item after a case-only rename; returning its form companions");
                    undo_companions(&moved_companions);
                    return Err(FsError::GeneralFailure);
                }
                return Ok(RenameRecord {
                    moved_companions,
                    src_disk: src_stored.clone(),
                    dest_disk: src_stored.clone(),
                    disk_move: RenameDiskMove::StayedPut,
                    logical_from,
                    logical_to,
                    private_repathed: true,
                });
            }
            let dest_parent = stored_dest_parent.clone().unwrap_or_else(|| {
                dest.parent()
                    .map(Path::to_path_buf)
                    .unwrap_or_else(|| self.root.clone())
            });
            let disk_dest = dest_parent.join(
                dest.file_name()
                    .ok_or(FsError::GeneralFailure)?
                    .to_os_string(),
            );
            crate::files::fsrules::rename_case_only(&src_stored, &disk_dest).map_err(io_to_fs)?;
            // Checked companion move, as on the plain rename below: it
            // runs before the private row is repathed, so source
            // companion paths are captured while that row still names
            // the old logical name. A capitals-only respelling of an
            // ancestor names the very companions already beside the
            // entry, and the strict mover skips those as unchanged.
            let undo_disk = |moved_companions: &[(PathBuf, PathBuf)]| {
                undo_companions(moved_companions);
                if let Err(move_err) =
                    crate::files::fsrules::rename_case_only(&disk_dest, &src_stored)
                {
                    tracing::warn!(error = ?move_err, from = %logical_from, to = %logical_to, "could not move a case-renamed entry back after a failed rename step");
                }
            };
            let (moved_companions, companion_result) =
                crate::api::forms::repath_form_files_named_checked_strict_recording(
                    &self.root,
                    &src_stored,
                    logical_from.rsplit('/').next().unwrap_or(&logical_from),
                    &self.root,
                    &disk_dest,
                    logical_to.rsplit('/').next().unwrap_or(&logical_to),
                );
            if let Err(e) = companion_result {
                undo_disk(&moved_companions);
                return Err(io_to_fs(e));
            }
            if let Err(e) = crate::private::repath(&self.root, &logical_from, &logical_to) {
                // Same rollback as the plain rename below: put the entry
                // back at its old spelling before reporting the failure.
                tracing::warn!(error = ?e, from = %logical_from, to = %logical_to, "could not re-key private items after a case-only rename; moving the entry back");
                undo_disk(&moved_companions);
                return Err(FsError::GeneralFailure);
            }
            return Ok(RenameRecord {
                moved_companions,
                src_disk: src_stored.clone(),
                dest_disk: disk_dest.clone(),
                disk_move: RenameDiskMove::CaseOnly,
                logical_from,
                logical_to,
                private_repathed: true,
            });
        }
        // A private item keeps its `.luna-` disk name; its real name
        // must be free of plain and private items alike. Both endpoints
        // were resolved to their stored logical spellings above, so a
        // request whose capitals differ from the stored ancestor (or
        // whose parent only resolves case-insensitively) still finds
        // its rows.
        let dest = if case_insensitive_at(&self.root)
            && let Some(parent) = dest.parent()
            && let Ok(parent) = crate::files::fsrules::resolve_case_alias(parent)
            && let Some(leaf) = dest.file_name()
        {
            parent.join(leaf)
        } else {
            dest
        };
        let private_leaf = crate::private::disk_leaf(&self.root, &logical_from);
        let private_leaf_substituted = private_leaf.is_some();
        let dest = match private_leaf {
            Some(leaf) => {
                if resolve_child_nofollow(&self.root, to_real).is_ok() {
                    return Err(FsError::Exists);
                }
                // On a case-insensitive drive a private sibling whose
                // name folds to the destination leaf blocks this rename
                // too: private items sit on disk under opaque names, so
                // neither check above can see the collision.
                if case_insensitive_at(&self.root) {
                    let dest_leaf = logical_to.rsplit('/').next().unwrap_or(&logical_to);
                    let dest_parent = logical_to.rsplit_once('/').map_or("", |(parent, _)| parent);
                    // Compare through the drive's own name fold, not plain
                    // lowercase: exFAT maps both Greek sigma spellings to
                    // one name, so a sibling under either spelling blocks.
                    let rules = crate::files::fsrules::rules_at(&self.root);
                    let folded = rules.name_key(dest_leaf);
                    if crate::private::children_of(&self.root, dest_parent)
                        .values()
                        .any(|item| {
                            item.path != logical_from && rules.name_key(item.name()) == folded
                        })
                    {
                        return Err(FsError::Exists);
                    }
                }
                dest.with_file_name(leaf)
            }
            None => dest,
        };
        if crate::private::item_at(&self.root, to_real).is_some() {
            return Err(FsError::Exists);
        }
        // Same-folder rename of a private item: the substituted leaf
        // makes `dest` the very disk entry the source already occupies
        // (same parent, same opaque leaf), so a disk rename would
        // refuse itself. The logical destination freedom was checked
        // just above; skip the disk move and go straight to the checked
        // companion move and the private row repath.
        if private_leaf_substituted && same_stored_entry(&src_stored, &dest) {
            let (moved_companions, companion_result) =
                crate::api::forms::repath_form_files_named_checked_strict_recording(
                    &self.root,
                    &src_stored,
                    logical_from.rsplit('/').next().unwrap_or(&logical_from),
                    &self.root,
                    &dest,
                    logical_to.rsplit('/').next().unwrap_or(&logical_to),
                );
            if let Err(e) = companion_result {
                undo_companions(&moved_companions);
                return Err(io_to_fs(e));
            }
            if let Err(e) = crate::private::repath(&self.root, &logical_from, &logical_to) {
                tracing::warn!(error = ?e, from = %logical_from, to = %logical_to, "could not re-key a private item after a same-folder rename; returning its form companions");
                undo_companions(&moved_companions);
                return Err(FsError::GeneralFailure);
            }
            return Ok(RenameRecord {
                moved_companions,
                src_disk: src_stored.clone(),
                dest_disk: dest.clone(),
                disk_move: RenameDiskMove::StayedPut,
                logical_from,
                logical_to,
                private_repathed: true,
            });
        }
        // Never clobber: an atomic no-replace move closes the window
        // between the caller's existence check and the rename, where a
        // plain rename(2) would silently replace a just-created file.
        // dav-server deletes an overwritten destination first anyway.
        match crate::files::try_rename_move(&src_stored, &dest).map_err(files_to_fs)? {
            true => {
                // The disk move already landed, so the source now sits
                // at the destination address. Roll it back before the
                // caller tries to restore an overwritten destination
                // from Trash: the moved source would block that
                // restoration and strand the original entry there.
                let undo_disk = |moved_companions: &[(PathBuf, PathBuf)]| {
                    undo_companions(moved_companions);
                    if !disk_paths_equal(&src_stored, &dest) {
                        match crate::files::try_rename_move(&dest, &src_stored) {
                            Ok(true) => {}
                            Ok(false) => {
                                tracing::warn!(from = %logical_from, to = %logical_to, "rename rollback is on another filesystem; the entry could not be moved back");
                            }
                            Err(move_err) => {
                                tracing::warn!(error = ?move_err, from = %logical_from, to = %logical_to, "could not move a renamed entry back after a failed private re-key");
                            }
                        }
                    }
                };
                // Checked companion move: an answers database or uploads
                // folder already standing at the destination name refuses
                // the rename even when this form has no companions of its
                // own, instead of attaching the orphan. This runs before
                // the private row is repathed, so the source companion
                // path is captured while that row still names the old
                // logical name: a private form keeps one opaque disk
                // name at both endpoints, and resolving its uploads
                // folder after the row moved would name the new folder
                // for both ends and strand the old one. The logical leaf
                // names are the endpoint names for the same reason.
                let (moved_companions, companion_result) =
                    crate::api::forms::repath_form_files_named_checked_strict_recording(
                        &self.root,
                        &src_stored,
                        logical_from.rsplit('/').next().unwrap_or(&logical_from),
                        &self.root,
                        &dest,
                        logical_to.rsplit('/').next().unwrap_or(&logical_to),
                    );
                if let Err(e) = companion_result {
                    undo_disk(&moved_companions);
                    return Err(io_to_fs(e));
                }
                if let Err(e) = crate::private::repath(&self.root, &logical_from, &logical_to) {
                    tracing::warn!(error = ?e, from = %logical_from, to = %logical_to, "could not re-key private items after a rename; moving the entry back");
                    undo_disk(&moved_companions);
                    return Err(FsError::GeneralFailure);
                }
                Ok(RenameRecord {
                    moved_companions,
                    src_disk: src_stored.clone(),
                    dest_disk: dest.clone(),
                    disk_move: RenameDiskMove::Plain,
                    logical_from,
                    logical_to,
                    private_repathed: true,
                })
            }
            // A move inside one jail root cannot be cross-device.
            false => Err(FsError::GeneralFailure),
        }
    }

    /// Create one directory at `rel`, without the async wrapper.
    /// `GrantFs` calls this on its staging handle so a folder COPY's
    /// staging children are created by relative path directly, never by
    /// rebuilding a `DavPath` from a translated spelling.
    fn create_dir_rel(&self, rel: &str) -> FsResult<()> {
        if self.reserved_blocked(rel) {
            return Err(FsError::Forbidden);
        }
        check_dav_name(&self.root, rel)?;
        if self.staging_anchored(rel) {
            return self.create_dir_rel_anchored(rel);
        }
        let disk = resolve_for_create_nofollow(&self.root, rel).map_err(Self::map_err)?;
        // A folder copied from a private folder is a private folder: its
        // own row and disk name, owned by whoever copied it.
        let real = rel.trim_matches('/');
        let source = self.copy.as_ref().and_then(|(src, dst)| {
            if !crate::access::path_contains(dst, real) {
                return None;
            }
            let from = format!("{src}{}", &real[dst.len()..]);
            crate::private::item_at(&self.root, from.trim_matches('/'))
        });
        let Some(item) = source else {
            return std::fs::create_dir(&disk).map_err(io_to_fs);
        };
        let prefix = crate::private::prefix_of(&self.root).ok_or(FsError::GeneralFailure)?;
        let id = crate::private::new_id();
        if resolve_child_nofollow(&self.root, real).is_ok() {
            return Err(FsError::Exists);
        }
        let owner = self.actor.clone().unwrap_or(item.owner);
        // Keep the inserting connection open across the mkdir: if the
        // mkdir fails (for example `EMFILE`), the row is rolled back
        // through that connection instead of reopening the drive
        // database under the same descriptor pressure.
        let created =
            crate::private::create_with_id_keeping_connection(&self.root, real, &owner, &id)
                .map_err(|_| FsError::GeneralFailure)?;
        // Track the row by id now, before the mkdir: a concurrent rename
        // of the parent folder between this insert and the mkdir re-keys
        // the row to the new logical path (and makes the mkdir fail at
        // the old one), so tracking only after a successful mkdir would
        // leave the row untracked and unreachable by staging-path
        // cleanup at its new path.
        self.track_staging_row(&id);
        match std::fs::create_dir(disk.with_file_name(crate::private::disk_name(&prefix, &id))) {
            Ok(()) => Ok(()),
            Err(e) => {
                // Roll back by id, not by `real`: the rename above may
                // have re-keyed the row, and a by-path remove would miss
                // it. Through the inserting connection, and never
                // silently: a failed rollback leaves a row with no
                // directory behind.
                if let Err(rollback_err) = created.rollback() {
                    tracing::warn!(error = ?rollback_err, id = %id, "could not roll back a private row after a failed mkdir");
                }
                Err(io_to_fs(e))
            }
        }
    }

    /// [`Self::create_dir_rel`] inside an anchored staging tree: the
    /// new directory is created through the captured staging-root
    /// handle chain, never by resolving the staging pathname, so it
    /// lands in the directory this request created even if the
    /// staging leaf was swapped for a replacement while building.
    /// Privacy follows the same `copy` mapping as `create_dir_rel`.
    fn create_dir_rel_anchored(&self, rel: &str) -> FsResult<()> {
        let (parent, leaf, _parent_logical) = self.staging_parent_handle(rel)?;
        let real = rel.trim_matches('/');
        let source = self.copy.as_ref().and_then(|(src, dst)| {
            if !crate::access::path_contains(dst, real) {
                return None;
            }
            let from = format!("{src}{}", &real[dst.len()..]);
            crate::private::item_at(&self.root, from.trim_matches('/'))
        });
        let Some(item) = source else {
            return mkdir_at(&parent, &leaf);
        };
        let prefix = crate::private::prefix_of(&self.root).ok_or(FsError::GeneralFailure)?;
        let id = crate::private::new_id();
        if self.staging_entry_identity(&parent, real).is_some()
            || crate::private::item_at(&self.root, real).is_some()
        {
            return Err(FsError::Exists);
        }
        let owner = self.actor.clone().unwrap_or(item.owner);
        // Keep the inserting connection open across the mkdir, as in
        // `create_dir_rel`: rollback goes through it, never a reopen.
        let created =
            crate::private::create_with_id_keeping_connection(&self.root, real, &owner, &id)
                .map_err(|_| FsError::GeneralFailure)?;
        self.track_staging_row(&id);
        match mkdir_at(&parent, &crate::private::disk_name(&prefix, &id)) {
            Ok(()) => Ok(()),
            Err(e) => {
                if let Err(rollback_err) = created.rollback() {
                    tracing::warn!(error = ?rollback_err, id = %id, "could not roll back a private row after a failed anchored mkdir");
                }
                Err(e)
            }
        }
    }

    /// Create a recursive COPY's staging root inside the parent folder
    /// behind `parent`, never by absolute path. `GrantFs` opens that
    /// handle before the staging tree exists; creating the root through
    /// it keeps the tree in the same directory the cleanup handle names,
    /// even if the parent folder is replaced between the open and this
    /// call (a by-path create would land in the replacement, out of
    /// reach of the handle). Returns the on-disk leaf name created (the
    /// plain staging leaf, or the `.luna-` disk name of a private root)
    /// together with an open handle on the directory this call created,
    /// so the caller takes the staging root identity from that handle
    /// rather than by looking the leaf up afterwards: a replacement
    /// swapped in between creation and a by-name capture must never be
    /// recorded as this request's staging root (it could then be
    /// published, or recursively deleted on discard, as if ours).
    /// The `copy` mapping on this handle decides privacy, exactly as in
    /// [`Self::create_dir_rel`].
    fn create_staging_dir_at(
        &self,
        parent: &std::fs::File,
        rel: &str,
        staging_leaf: &str,
    ) -> FsResult<(String, std::fs::File)> {
        if self.reserved_blocked(rel) {
            return Err(FsError::Forbidden);
        }
        check_dav_name(&self.root, rel)?;
        let real = rel.trim_matches('/');
        let source = self.copy.as_ref().and_then(|(src, dst)| {
            if !crate::access::path_contains(dst, real) {
                return None;
            }
            let from = format!("{src}{}", &real[dst.len()..]);
            crate::private::item_at(&self.root, from.trim_matches('/'))
        });
        let Some(item) = source else {
            let handle = mkdir_at_open(parent, staging_leaf)?;
            return Ok((staging_leaf.to_string(), handle));
        };
        let prefix = crate::private::prefix_of(&self.root).ok_or(FsError::GeneralFailure)?;
        let id = crate::private::new_id();
        let owner = self.actor.clone().unwrap_or(item.owner);
        // Keep the inserting connection open across the mkdir (see
        // `create_dir_rel`): a temporary holder failing to open with
        // `EMFILE` must not leave the rollback reopening the drive
        // database while the parent and publication holder
        // descriptors are still live.
        let created =
            crate::private::create_with_id_keeping_connection(&self.root, real, &owner, &id)
                .map_err(|_| FsError::GeneralFailure)?;
        // Track the row by id now, before the mkdir, exactly as in
        // `create_dir_rel`: a parent rename re-keying the row before the
        // mkdir lands must not strand it untracked at its new path.
        self.track_staging_row(&id);
        let leaf = crate::private::disk_name(&prefix, &id);
        match mkdir_at_open(parent, &leaf) {
            Ok(handle) => Ok((leaf, handle)),
            Err(e) => {
                // Roll back through the inserting connection, and
                // never silently: a failed rollback leaves a registry
                // row whose directory was never created.
                if let Err(rollback_err) = created.rollback() {
                    tracing::warn!(error = ?rollback_err, id = %id, "could not roll back a private staging row after a failed mkdir");
                }
                Err(e)
            }
        }
    }

    /// Stage a file copy's bytes in a temp sibling of the destination,
    /// without touching the destination address or creating a private row.
    /// The caller installs the staged file with a no-overwrite move (see
    /// `GrantFs::commit_staged_copy`); until then a failed stage cleans up
    /// only its own temp file, so a concurrent winner at the destination
    /// is never unlinked by this request's rollback.
    fn stage_copy(&self, from_rel: &str, to_rel: &str) -> FsResult<StagedCopy> {
        if self.reserved_blocked(from_rel) || self.reserved_blocked(to_rel) {
            return Err(FsError::Forbidden);
        }
        check_dav_name(&self.root, to_rel)?;
        if self.staging_anchored(to_rel) {
            return self.stage_copy_anchored(from_rel, to_rel);
        }
        // The entry the destination holds now, before anything moves. The
        // publish step compares against it: a replacement that landed
        // while the bytes were staging is a different entry and must not
        // be flushed, installed over, or stripped of shares by this copy.
        let dest_identity = entry_identity_at(&self.root, to_rel);
        let src = resolve_child_nofollow(&self.root, from_rel).map_err(Self::map_err)?;
        let mut dest = resolve_for_create_nofollow(&self.root, to_rel).map_err(Self::map_err)?;
        // On a case-insensitive drive the destination parent may be spelled
        // with different capitals than the folder on disk; resolve it to
        // the real folder so the staged file lands beside the entry it
        // will replace (and the no-overwrite install meets a concurrent
        // winner there instead of a lookalike path).
        if case_insensitive_at(&self.root)
            && let Some(parent) = dest.parent()
            && let Ok(parent) = crate::files::fsrules::resolve_case_alias(parent)
            && let Some(leaf) = dest.file_name()
        {
            dest = parent.join(leaf);
        }
        let to_real = to_rel.trim_matches('/');
        let (dest_disk, private_row) =
            match crate::private::item_at(&self.root, from_rel.trim_matches('/')) {
                Some(item) => {
                    let prefix =
                        crate::private::prefix_of(&self.root).ok_or(FsError::GeneralFailure)?;
                    let id = crate::private::new_id();
                    let owner = self.actor.clone().unwrap_or(item.owner);
                    let disk = dest.with_file_name(crate::private::disk_name(&prefix, &id));
                    (disk, Some((id, owner, to_real.to_string())))
                }
                None => (dest, None),
            };
        let parent = dest_disk
            .parent()
            .ok_or(FsError::GeneralFailure)?
            .to_path_buf();
        let dir = Arc::new(open_temp_dir(&parent)?);
        let temp_path = crate::files::temp_path_at(&self.root, &parent).map_err(files_to_fs)?;
        let leaf = temp_path
            .file_name()
            .and_then(|name| name.to_str())
            .ok_or(FsError::GeneralFailure)?;
        let mut handle = create_temp_at(&dir, leaf)?;
        // From here until the staged copy is handed to its caller, any
        // error removes only this temp file.
        let guard = TempGuard::new(TempFile::new(temp_path, dir));
        let mut src_file = std::fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW)
            .open(&src)
            .map_err(io_to_fs)?;
        std::io::copy(&mut src_file, &mut handle).map_err(io_to_fs)?;
        // Match fs::copy: the destination inherits the source's mode.
        // (exFAT has no permission bits; the call is skipped there.)
        let restricted = crate::files::fsrules::rules_at(&self.root).is_restricted();
        if !restricted && let Ok(meta) = src_file.metadata() {
            let _ = handle.set_permissions(meta.permissions());
        }
        handle.flush().map_err(io_to_fs)?;
        if restricted {
            handle.sync_all().map_err(io_to_fs)?;
        }
        Ok(StagedCopy {
            temp: guard.disarm(),
            dest_disk,
            private_row,
            dest_identity,
            installed: false,
            anchored: None,
        })
    }

    /// [`Self::stage_copy`] inside an anchored staging tree: the temp
    /// file is created through the captured staging-root handle chain
    /// and the returned [`StagedCopy`] carries that parent handle, so
    /// the publish install renames between handles inside the exact
    /// directory this request created. If the staging pathname starts
    /// resolving to a replacement directory while the tree builds,
    /// this copy's bytes still land in the captured staging tree --
    /// never in the replacement -- and the identity checks at publish
    /// then refuse the tree instead of installing it.
    fn stage_copy_anchored(&self, from_rel: &str, to_rel: &str) -> FsResult<StagedCopy> {
        let (parent_dir, leaf_logical, _parent_logical) = self.staging_parent_handle(to_rel)?;
        let to_real = to_rel.trim_matches('/');
        // The entry the destination holds now, inside the anchored
        // parent: a replacement outside the captured tree has no
        // identity here and cannot be flushed or installed over.
        let dest_identity = self.staging_entry_identity(&parent_dir, to_real);
        let src = resolve_child_nofollow(&self.root, from_rel).map_err(Self::map_err)?;
        let (dest_leaf, private_row) =
            match crate::private::item_at(&self.root, from_rel.trim_matches('/')) {
                Some(item) => {
                    let prefix =
                        crate::private::prefix_of(&self.root).ok_or(FsError::GeneralFailure)?;
                    let id = crate::private::new_id();
                    let owner = self.actor.clone().unwrap_or(item.owner);
                    (
                        crate::private::disk_name(&prefix, &id),
                        Some((id, owner, to_real.to_string())),
                    )
                }
                None => (leaf_logical.clone(), None),
            };
        // Only the leaf name of the temp path is needed: the file is
        // created through the parent handle, and its cleanup and
        // install unlink and rename by leaf inside that handle. The
        // probe path joins the leaf to the drive root; nothing is
        // created at the probe path.
        let probe = crate::files::temp_path_at(&self.root, &self.root).map_err(files_to_fs)?;
        let leaf = probe
            .file_name()
            .and_then(|name| name.to_str())
            .ok_or(FsError::GeneralFailure)?;
        let mut handle = create_temp_at(&parent_dir, leaf)?;
        let guard = TempGuard::new(TempFile::new(PathBuf::from(leaf), parent_dir.clone()));
        let mut src_file = std::fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW)
            .open(&src)
            .map_err(io_to_fs)?;
        std::io::copy(&mut src_file, &mut handle).map_err(io_to_fs)?;
        let restricted = crate::files::fsrules::rules_at(&self.root).is_restricted();
        if !restricted && let Ok(meta) = src_file.metadata() {
            let _ = handle.set_permissions(meta.permissions());
        }
        handle.flush().map_err(io_to_fs)?;
        if restricted {
            handle.sync_all().map_err(io_to_fs)?;
        }
        Ok(StagedCopy {
            temp: guard.disarm(),
            // Unused while `anchored` is set: the install renames
            // between handles. Kept as the logical destination path
            // for any by-path fallback reader.
            dest_disk: self.root.join(to_real),
            private_row,
            dest_identity,
            installed: false,
            anchored: Some(AnchoredDest {
                parent: parent_dir,
                leaf: dest_leaf,
            }),
        })
    }
}

/// Drive-jailed FS plus per-user grant checks.
#[derive(Clone)]
pub struct GrantFs {
    inner: JailedFs,
    user: CurrentUser,
    drive_id: String,
    db: Arc<crate::Db>,
    /// Shared listing cache — every landed write forgets the cached views it
    /// invalidated. Optional: unit tests run a bare fs.
    cache: Option<crate::drives::ram_cache::RamCache>,
    /// Deletes buffered for the end of the request (see [`Self::buffer_remove`]),
    /// keyed by path with the entry identity captured when the removal was
    /// buffered. Flushing revalidates that identity under the mutation lock,
    /// so an entry replaced after the walk is never trashed by this request.
    pending_removes: Arc<Mutex<BTreeMap<String, Option<(u64, u64)>>>>,
    /// A buffered delete was refused because a form is staged under it. The
    /// whole request must fail: no sibling may be trashed at teardown.
    delete_aborted: Arc<Mutex<bool>>,
    /// The path dav-server's DELETE walks from: its first `read_dir`. The
    /// walk visits children first and this path last, so committing there
    /// puts the result in the request's response instead of in `Drop`.
    delete_root: Arc<Mutex<Option<String>>>,
    /// Any other mutation in this request means its listing was not a DELETE
    /// walk. Those requests must keep their buffered removes for an explicit
    /// flush, so a later refusal can discard them.
    other_mutation: Arc<Mutex<bool>>,
    /// Paths this request has inspected with a metadata call. dav-server
    /// checks a MOVE/COPY source before walking an existing destination; a
    /// DELETE only checks the path it is about to delete. A path outside the
    /// delete tree therefore marks this as a destination walk, whose buffered
    /// removes must stay pending until the rename has cleared the source.
    inspected: Arc<Mutex<BTreeSet<String>>>,
    /// Identities captured when dav-server inspected an entry, from the
    /// metadata handed to its walk (see `JailedFs::walk_identities`).
    /// `buffer_remove` requires this identity, so an entry replaced after
    /// the inspection is refused at flush instead of being trashed.
    walk_identities: Arc<Mutex<BTreeMap<String, Option<(u64, u64)>>>>,
    /// HTTP method, when the caller supplies it. An explicit DELETE may
    /// commit its walk; every other method keeps destination removes buffered
    /// until the operation that might refuse them has finished. Without a
    /// supplied method the metadata pattern below stands in for it.
    method: Option<String>,
    /// Streamed PUT/PATCH bodies are staged here and installed by the HTTP
    /// handler only after dav-server has accepted the whole body.
    write_gate: WriteGate,
    /// Per-request caps context — filled on first use. A PROPFIND over a
    /// large folder evaluates caps for every child; fetching the member
    /// rows and the drive mount once keeps that to one lock + a few reads
    /// per request instead of per entry.
    caps_ctx: Arc<Mutex<Option<Arc<CapsCtx>>>>,
    /// A recursive folder COPY builds its replacement tree under a
    /// request-owned staging path beside the destination while dav-server
    /// walks the source. The live destination -- and its shares -- stay
    /// untouched until the whole tree is known to have built. Settled at
    /// request teardown (see `settle_dir_copy_backup`): published and the
    /// original's shares revoked only on complete success, otherwise the
    /// staging tree alone is discarded.
    copy_backup: Arc<Mutex<Option<DirCopyBackup>>>,
    /// Any step of the recursive copy failed after its root was created.
    copy_failed: Arc<Mutex<bool>>,
    /// Live handles on this request's shared state. Drop settles only
    /// when the last handle goes away: clones travel inside dav-server's
    /// handler config, its inner stream producer and the HTTP handler's
    /// settle handle, and the first of those to drop (the handler config
    /// drops as soon as a 207 answer is formed) must not settle a copy
    /// whose remaining children are still driven by the response body.
    handles: Arc<()>,
}

/// A recursive folder COPY in progress: the replacement tree builds under
/// `staging_rel` (a reserved sibling of the destination) and is published
/// to `dest_rel` only once every child has landed. The destination's
/// buffered walk (dav-server's removes) stays pending until publish, so
/// the original folder and its shares are untouched while building.
struct DirCopyBackup {
    /// Destination as dav-server spelled it in this request.
    dest_rel: String,
    /// Destination spelled as stored on disk (or, for a new destination,
    /// with its parent spelled as stored); publish, private re-keying and
    /// revocation key on this spelling.
    stored_rel: String,
    /// Logical root of the staging tree this request owns.
    staging_rel: String,
    /// On-disk root of the staging tree, captured when it was created
    /// (a private staging root sits under its `.luna-` disk name).
    staging_disk: PathBuf,
    /// Open handle on the staging tree's parent folder, captured when the
    /// staging tree was created. Cleanup removes the tree through this
    /// handle, so renaming the parent folder during the copy cannot move
    /// the staging tree out of reach of its original absolute path.
    staging_parent: Arc<std::fs::File>,
    /// On-disk leaf name of the staging root inside `staging_parent`.
    staging_leaf: String,
    /// Open handle on the staging root directory this request created,
    /// captured at creation. The staging root identity is taken from
    /// this handle, and publish/discard validate the leaf inside
    /// `staging_parent` against it: a replacement swapped in at the
    /// leaf after creation is a different entry from the one this
    /// handle names, so it is neither published nor deleted.
    staging_root: Arc<std::fs::File>,
    /// Open handle on a holder directory this request created beside
    /// the staging root, empty while the tree builds. Publishing
    /// renames the staging root into this holder and verifies it
    /// there before the destination is flushed, then renames it from
    /// the holder onto the destination: the holder's reserved random
    /// name makes its contents unaddressable by any other Luna
    /// request, so the entry the publishing rename installs cannot
    /// be swapped in between the identity check and the rename.
    staging_holder: Arc<std::fs::File>,
    /// On-disk leaf name of the holder inside `staging_parent`.
    staging_holder_leaf: String,
    /// Identity of the holder entry created inside `staging_parent`.
    /// Publish and discard require this exact entry, through the
    /// holder handle and at the leaf, before touching the holder.
    staging_holder_identity: Option<(u64, u64)>,
    /// Set when a failed-rekey rollback moved an entry from the
    /// destination into the holder and only then found it was not the
    /// staging root (a writer swapped it in between the identity check
    /// and the rename), and it could not be moved straight back.
    /// Discard then still owes that entry a return to the destination
    /// leaf it came from, never to the staging leaf: its provenance is
    /// the destination, not the place a refused seal found a foreign
    /// entry. Interior mutability because publish and discard both
    /// borrow the backup.
    staging_holder_foreign_from_dest: Arc<Mutex<bool>>,
    /// Identity of the destination's parent folder when the staging
    /// handle was opened. Publish requires the folder at the recorded
    /// parent path to still be this entry: a parent that moved between
    /// the open and the staging create (or while staging) leaves the
    /// staging rows keyed on stale paths while the tree sits in the
    /// moved folder.
    staging_parent_identity: Option<(u64, u64)>,
    /// Identity of the staging root entry created inside
    /// `staging_parent`. Publish requires this exact entry at both the
    /// captured handle leaf and the recorded staging disk path before
    /// it may treat equal staging and destination paths as already
    /// published.
    staging_identity: Option<(u64, u64)>,
    /// Identity of the destination entry when staging began (`None` when
    /// the address was free). Publish refuses a destination that has
    /// become a different entry since, rather than trashing or replacing
    /// a concurrent writer's work.
    dest_identity: Option<(u64, u64)>,
    /// A jailed handle configured to build inside the staging tree: its
    /// COPY mapping names the staging root as the destination, so private
    /// folders in the source copy as private under the staging paths.
    inner: JailedFs,
    /// Ids of every private row created inside the staging tree. Cleanup
    /// removes those rows by id (see `GrantFs::remove_staging_rows`):
    /// a Luna rename of the staging parent re-keys them to the new
    /// logical path, so the staging paths recorded here would miss them.
    staging_row_ids: Arc<Mutex<BTreeSet<String>>>,
}

/// How a recursive folder COPY's staging tree settled.
enum DirCopySettled {
    /// No staging copy was in progress.
    None,
    /// The staging tree published onto the destination.
    Published,
    /// A step of the copy failed (or the request was already reported
    /// failed), so the staging tree was discarded unpublished.
    Discarded,
    /// Every step landed, but publishing refused (the destination changed
    /// while staging, a staged form appeared, or the install failed), so
    /// the staging tree was discarded unpublished.
    PublishRefused,
}

/// Everything a caps evaluation needs beyond the path itself — resolved
/// once per DAV request.
struct CapsCtx {
    rows: Vec<crate::db::AccessMemberRow>,
    mount: Option<String>,
    /// Real paths of the private items this caller owns on the drive.
    owned: Vec<String>,
    /// Ids of every person this Luna knows, to tell ownerless private items.
    users: std::collections::HashMap<String, crate::private::OwnerState>,
}

/// One destination entry a deferred flush moved to Trash: its stored
/// path, the Trash address it landed at, and the grant ids captured
/// before the rename. The ids are the revocation handle for an
/// overwrite: revoking them reaches a grant stored under another
/// valid casing or short-name alias of the entry, which neither the
/// stored path nor the request spelling names, and it reaches only
/// this entry's grants, never a replacement's at the same path.
struct ReplacedDestination {
    stored: String,
    trash: String,
    captured: crate::files::CapturedTrashSubjects,
}

/// One savepoint guarding the captured grant deletions of a revoke
/// (see `GrantFs::revoke_replaced_destination`). The guard owns the
/// rollback: dropping it without a successful commit rolls back to
/// the savepoint and releases it, so no outcome -- a failed revoke,
/// or a RELEASE SQLite itself rejects at commit time -- can leave
/// the transaction open on the shared connection. Leaving it open
/// was the dangerous case: the caller would roll the filesystem
/// back (restoring the replaced entry) while this connection still
/// saw the grants deleted inside the uncommitted transaction, and
/// the next commit on it would make that deletion stick for an
/// entry that is back at its path.
struct RevokeSavepoint<'a> {
    conn: &'a rusqlite::Connection,
    active: bool,
}

impl<'a> RevokeSavepoint<'a> {
    fn new(conn: &'a rusqlite::Connection) -> Result<Self, crate::files::FilesError> {
        conn.execute_batch("SAVEPOINT dav_revoke_replaced")
            .map_err(|e| crate::files::FilesError::Db(e.into()))?;
        Ok(Self { conn, active: true })
    }

    /// Release the savepoint, committing everything inside it. On
    /// failure the guard stays active, so dropping it as this call
    /// returns rolls the savepoint back before the caller sees the
    /// error: a rejected RELEASE (for example a deferred constraint
    /// at the outermost commit) must not report failure with the
    /// deletions still pending in an open transaction.
    fn commit(mut self) -> Result<(), crate::files::FilesError> {
        match self.conn.execute_batch("RELEASE dav_revoke_replaced") {
            Ok(()) => {
                self.active = false;
                Ok(())
            }
            Err(e) => Err(crate::files::FilesError::Db(e.into())),
        }
    }

    /// Roll everything inside the savepoint back and release it.
    fn rollback(mut self) {
        let _ = self
            .conn
            .execute_batch("ROLLBACK TO dav_revoke_replaced; RELEASE dav_revoke_replaced");
        self.active = false;
    }
}

impl Drop for RevokeSavepoint<'_> {
    fn drop(&mut self) {
        if self.active {
            let _ = self
                .conn
                .execute_batch("ROLLBACK TO dav_revoke_replaced; RELEASE dav_revoke_replaced");
        }
    }
}

impl GrantFs {
    pub fn new(
        root: impl AsRef<Path>,
        user: CurrentUser,
        drive_id: impl Into<String>,
        db: Arc<crate::Db>,
    ) -> Self {
        let mut inner = JailedFs::new(root);
        inner.actor = Some(user.id.clone());
        let walk_identities = Arc::new(Mutex::new(BTreeMap::new()));
        inner.walk_identities = Some(walk_identities.clone());
        Self {
            inner,
            user,
            drive_id: drive_id.into(),
            db,
            cache: None,
            pending_removes: Arc::new(Mutex::new(BTreeMap::new())),
            delete_aborted: Arc::new(Mutex::new(false)),
            delete_root: Arc::new(Mutex::new(None)),
            other_mutation: Arc::new(Mutex::new(false)),
            inspected: Arc::new(Mutex::new(BTreeSet::new())),
            walk_identities,
            method: None,
            write_gate: WriteGate::default(),
            caps_ctx: Arc::new(Mutex::new(None)),
            copy_backup: Arc::new(Mutex::new(None)),
            copy_failed: Arc::new(Mutex::new(false)),
            handles: Arc::new(()),
        }
    }

    /// The gate the HTTP handler uses to install or discard streamed bodies.
    /// A clone travels with each `StreamingFile`; every clone shares the same
    /// pending list.
    pub fn write_gate(&self) -> WriteGate {
        self.write_gate.clone()
    }

    /// Tell the filesystem it is serving a COPY from `src` to `dst`.
    pub fn with_copy(mut self, copy: Option<(String, String)>) -> Self {
        self.inner.copy = copy;
        self
    }

    /// Tell the filesystem which HTTP method this request serves, so a
    /// DELETE walk can be told apart from a MOVE/COPY destination walk
    /// without inferring it from the calls dav-server makes.
    pub fn with_method(mut self, method: &str) -> Self {
        self.method = Some(method.to_ascii_uppercase());
        self
    }

    /// Attach the shared RAM listing cache so writes landing through DAV are
    /// visible to file-API readers immediately.
    pub fn with_cache(mut self, cache: crate::drives::ram_cache::RamCache) -> Self {
        self.cache = Some(cache);
        self
    }

    /// Forget the views a landed write invalidated (see [`note_landed`]).
    fn note_landed(&self, rel: &str) {
        note_landed(self.cache.as_ref(), &self.db, &self.drive_id, rel);
    }

    /// The shared caps context for this request — built under one lock on
    /// first use, then reused for every entry the request touches.
    fn caps_ctx(&self) -> FsResult<Arc<CapsCtx>> {
        let mut guard = self.caps_ctx.lock().map_err(|_| FsError::GeneralFailure)?;
        if let Some(ctx) = guard.as_ref() {
            return Ok(ctx.clone());
        }
        let conn = self.db.lock().map_err(|_| FsError::GeneralFailure)?;
        let drive = crate::db::get_drive(&conn, &self.drive_id).ok().flatten();
        let mount = drive
            .as_ref()
            .filter(|d| !d.mount_point.is_empty())
            .map(|d| d.mount_point.clone());
        let ctx = Arc::new(CapsCtx {
            rows: crate::db::list_access_members_for_user(&conn, &self.user.id).unwrap_or_default(),
            mount,
            owned: crate::auth::owned_private_paths(&conn, &self.user.id, &self.drive_id),
            users: crate::private::owner_states(&conn).map_err(|_| FsError::GeneralFailure)?,
        });
        *guard = Some(ctx.clone());
        Ok(ctx)
    }

    /// This caller's capability bits on `subject` — evaluated against the
    /// request-cached rows/mount instead of hitting the db and the drive
    /// marker for every child of a PROPFIND.
    fn caps_for(&self, ctx: &CapsCtx, subject: &str) -> crate::access::Caps {
        crate::auth::caps_on_path_preloaded(
            &self.user,
            &self.drive_id,
            subject,
            &ctx.rows,
            ctx.mount.as_deref(),
            &|o| {
                ctx.users
                    .get(o)
                    .copied()
                    .unwrap_or(crate::private::OwnerState::Foreign)
            },
        )
    }

    fn browsable(&self, ctx: &CapsCtx, subject: &str, caps: crate::access::Caps) -> bool {
        crate::auth::can_browse_path_preloaded(
            &self.user,
            &self.drive_id,
            subject,
            caps,
            &ctx.rows,
            &ctx.owned,
            ctx.mount.as_deref(),
            &|o| {
                ctx.users
                    .get(o)
                    .copied()
                    .unwrap_or(crate::private::OwnerState::Foreign)
            },
        )
    }

    fn rel(path: &DavPath) -> FsResult<String> {
        JailedFs::rel(path)
    }

    fn join_child(parent: &str, name: &str) -> String {
        if parent.is_empty() {
            name.to_string()
        } else {
            format!("{parent}/{name}")
        }
    }

    fn require_cap(&self, rel: &str, cap: crate::access::Caps) -> FsResult<()> {
        let ctx = self.caps_ctx()?;
        let subject = rel.to_string();
        let caps = self.caps_for(&ctx, &subject);
        if caps & cap == cap {
            Ok(())
        } else {
            Err(FsError::Forbidden)
        }
    }

    /// Gate a write-mode `open`: brand-new files are an upload into their
    /// folder; rewriting an existing file is an edit (upload-only members
    /// must not overwrite what they can only add).
    ///
    /// Returns the options to actually open with: when the existence check
    /// found no file, `create_new` is forced on so a file appearing between
    /// the check and the open fails atomically instead of being truncated.
    fn require_open_caps(&self, rel: &str, mut options: OpenOptions) -> FsResult<OpenOptions> {
        if !open_write_requested(&options) {
            self.require_cap(rel, CAP_VIEW)?;
            return Ok(options);
        }
        if options.create_new {
            self.require_cap(rel, CAP_UPLOAD)?;
            return Ok(options);
        }
        if options.create {
            return match resolve_child_nofollow(&self.inner.root, rel) {
                Ok(_) => {
                    self.require_cap(rel, CAP_EDIT)?;
                    Ok(options)
                }
                Err(PathError::NotFound(_)) => {
                    self.require_cap(rel, CAP_UPLOAD)?;
                    options.create_new = true;
                    Ok(options)
                }
                Err(e) => Err(JailedFs::map_err(e)),
            };
        }
        self.require_cap(rel, CAP_EDIT)?;
        Ok(options)
    }

    /// Browse gate plus the caller's capability bits on the path — the caps
    /// distinguish a viewable path from a traversal-only waypoint on the
    /// way to a deeper grant.
    fn browse_caps(&self, rel: &str) -> FsResult<crate::access::Caps> {
        let ctx = self.caps_ctx()?;
        let subject = rel.to_string();
        let caps = self.caps_for(&ctx, &subject);
        if self.browsable(&ctx, &subject, caps) {
            Ok(caps)
        } else {
            Err(FsError::Forbidden)
        }
    }

    fn require_browse(&self, rel: &str) -> FsResult<()> {
        self.browse_caps(rel).map(|_| ())
    }

    /// How a directory child may appear to this caller: fully (CAP_VIEW), as
    /// a traversal waypoint on the path to a deeper grant (listed, but with
    /// masked metadata), or not at all.
    fn child_visibility(&self, parent: &str, name: &str) -> Visibility {
        let child = Self::join_child(parent, name);
        let Ok(ctx) = self.caps_ctx() else {
            return Visibility::Hidden;
        };
        let caps = self.caps_for(&ctx, &child);
        if !self.browsable(&ctx, &child, caps) {
            return Visibility::Hidden;
        }
        if caps & CAP_VIEW == CAP_VIEW {
            Visibility::Full
        } else {
            Visibility::Waypoint
        }
    }

    /// Buffer a delete so dav-server's bottom-up tree walk lands as one trash
    /// entry for the requested path. Children stay buffered until the walk
    /// reaches that path (the first `read_dir` of the request): committing
    /// there keeps the whole subtree in one entry and lets a staging conflict
    /// reach the client instead of being logged at `Drop`. A single-file
    /// DELETE has no `read_dir`, so it stays buffered for a later overwrite in
    /// the same request to discard.
    fn buffer_remove(&self, rel: &str) -> FsResult<()> {
        // Check before `require_cap`: a real `.luna-trash/…` path would
        // otherwise compute caps through the alias's origin remap. The
        // resolution-aware check also refuses alias spellings of a
        // reserved entry, which have no staging exemption here.
        if is_reserved(rel) || crate::files::rel_resolves_to_internal_temp(&self.inner.root, rel) {
            return Err(FsError::NotFound);
        }
        // The mount/drive root itself never moves to trash.
        let rel = rel.trim_matches('/');
        if rel.is_empty() {
            return Err(FsError::Forbidden);
        }
        // Once one node of the requested tree is refused, every later call in
        // this request fails too. Otherwise dav-server's bottom-up walk could
        // trash the siblings while the refused path stays put.
        if self
            .delete_aborted
            .lock()
            .map(|guard| *guard)
            .unwrap_or(false)
        {
            return Err(FsError::Forbidden);
        }
        // Authorize the entry that will actually move, under its stored
        // spelling -- the same resolution the flush below trashes by. On
        // a case-insensitive drive the request may spell that entry with
        // different capitals than the grants store; on a case-sensitive
        // drive a request with no exact twin resolves to nothing here and
        // the flush fails on the requested path rather than trashing a
        // case twin. The pending set keeps the request's spelling, so
        // the walk's own bookkeeping (delete root, subtree flushing)
        // still matches up.
        let stored = crate::files::actual_logical_rel(&self.inner.root, rel)
            .unwrap_or_else(|| rel.to_string());
        if let Err(e) = self.require_cap(&stored, CAP_EDIT) {
            self.abort_removes();
            return Err(e);
        }
        {
            let conn = self.db.lock().map_err(|_| FsError::GeneralFailure)?;
            if !crate::files::private_held(&conn, &self.drive_id, &stored).is_empty() {
                // dav-server removes a folder's children before the folder.
                // The folder is refused, so nothing already buffered under
                // it may be deleted either: the whole DELETE fails.
                self.abort_removes();
                return Err(FsError::Forbidden);
            }
            // A form in this subtree may still have answers staged at a
            // Trash candidate. Moving it now would strand them there, and
            // teardown cannot tell the caller. Refuse here, inside the
            // request, and drop everything already buffered for the tree.
            let real = crate::files::real_rel(&self.inner.root, &stored);
            if crate::files::form_delete_staging_pending(&conn, &self.drive_id, &real, None)
                .map_err(|_| FsError::GeneralFailure)?
            {
                self.abort_removes();
                return Err(FsError::Forbidden);
            }
            if crate::auth::holds_unreachable_private(&self.user, &conn, &self.drive_id, &stored) {
                self.abort_removes();
                return Err(FsError::Forbidden);
            }
        }
        {
            // Require the entry dav-server inspected, captured from the
            // metadata its walk was handed (see `note_walk_identity`), not
            // whatever stands at the path now: a replacement landing in
            // the gap between that inspection and this remove must not
            // become the expected entry and be trashed by the flush. A
            // path removed without any inspection falls back to the entry
            // standing here now. The first buffering of a path wins for
            // the whole request.
            let identity = match self
                .walk_identities
                .lock()
                .ok()
                .and_then(|map| map.get(rel).copied())
            {
                Some(identity) => identity,
                None => entry_identity_at(&self.inner.root, rel),
            };
            let mut pending = self
                .pending_removes
                .lock()
                .map_err(|_| FsError::GeneralFailure)?;
            pending.entry(rel.to_string()).or_insert(identity);
        }
        // dav-server walks children first and the requested path last. The
        // last call is still inside the request, so a real DELETE commits
        // there: the client sees a conflict instead of a success with only
        // the siblings trashed. A MOVE/COPY destination walk is not a DELETE
        // and stays buffered until the rename checks its source.
        let is_delete_root = self
            .delete_root
            .lock()
            .map(|guard| guard.as_deref() == Some(rel))
            .unwrap_or(false);
        if is_delete_root
            && !self
                .other_mutation
                .lock()
                .map(|guard| *guard)
                .unwrap_or(true)
            && self.is_standalone_delete(rel)
            && let Err(e) = self.flush_pending_under(rel)
        {
            // A failed commit left some siblings untrashed; teardown must not
            // retry them and report a delete that never finished.
            self.abort_removes();
            return Err(e);
        }
        Ok(())
    }

    /// Mark this request as more than a DELETE walk, so a listing it made for
    /// a MOVE/COPY source (or an overwritten directory) is not mistaken for
    /// the root of a buffered DELETE.
    fn note_mutation(&self) {
        if let Ok(mut mutated) = self.other_mutation.lock() {
            *mutated = true;
        }
    }

    /// Has this request only looked at the tree it is deleting? dav-server
    /// walks an existing MOVE/COPY destination before calling `rename`/`copy`,
    /// but it checks the source's metadata first. The extra, unrelated path
    /// tells that walk apart from a real DELETE, so its buffered removes stay
    /// pending until the source check succeeds. Without this, a refused MOVE
    /// would already have trashed the destination.
    fn is_standalone_delete(&self, rel: &str) -> bool {
        if let Some(method) = &self.method {
            return method == "DELETE";
        }
        // Without a method only paths inside the tree being deleted count.
        // A path containing `rel` is the MOVE source checked before a
        // destination walk, not a child of the delete.
        match self.inspected.lock() {
            Ok(paths) => paths.iter().all(|p| crate::access::path_contains(rel, p)),
            Err(_) => false,
        }
    }

    /// A single-file DELETE has no `read_dir`, so there is no walk root where
    /// `buffer_remove` can commit. Trash it here instead: a failed commit must
    /// reach the caller rather than being logged at request teardown, and a
    /// successful one must not wait for a request that has already been
    /// answered. MOVE/COPY destination walks are excluded by the metadata
    /// check above; their removes stay buffered for `rename`/`copy`.
    fn commit_standalone_delete(&self, rel: &str) -> FsResult<()> {
        let no_walk = self
            .delete_root
            .lock()
            .map(|guard| guard.is_none())
            .unwrap_or(false);
        if no_walk && self.is_standalone_delete(rel) {
            if let Err(e) = self.flush_pending_under(rel) {
                self.abort_removes();
                return Err(e);
            }
        }
        Ok(())
    }

    /// Give up the whole buffered DELETE after a refusal: request teardown
    /// cannot return the error, so it must not move any sibling to Trash.
    fn abort_removes(&self) {
        if let Ok(mut aborted) = self.delete_aborted.lock() {
            *aborted = true;
        }
        if let Ok(mut pending) = self.pending_removes.lock() {
            pending.clear();
        }
    }

    /// Physically trash every buffered remove at or under `rel`, shallowest
    /// first (an ancestor's move carries its pending descendants with it).
    /// Used when a later op in the same request needs the path to really be
    /// gone — e.g. dav-server deleting an overwritten destination before a
    /// rename or copy lands on it.
    fn flush_pending_under(&self, rel: &str) -> FsResult<()> {
        let conn = self.db.lock().map_err(|_| FsError::GeneralFailure)?;
        self.flush_pending_under_with_conn(&conn, rel).map(|_| ())
    }

    /// [`Self::flush_pending_under`] with a DB handle the caller already
    /// holds, so a staging check and the whole commit are one critical
    /// section. Returns each original path with the Trash address it landed
    /// at, so a MOVE that fails afterwards can put the destination back.
    fn flush_pending_under_with_conn(
        &self,
        conn: &rusqlite::Connection,
        rel: &str,
    ) -> FsResult<Vec<ReplacedDestination>> {
        self.flush_pending_under_with_conn_inner(conn, rel, false)
    }

    /// [`Self::flush_pending_under_with_conn`] that keeps the destinations'
    /// grants deferred until the enclosing MOVE/COPY is known to have landed.
    fn flush_pending_under_with_conn_deferring_revoke(
        &self,
        conn: &rusqlite::Connection,
        rel: &str,
    ) -> FsResult<Vec<ReplacedDestination>> {
        self.flush_pending_under_with_conn_inner(conn, rel, true)
    }

    fn flush_pending_under_with_conn_inner(
        &self,
        conn: &rusqlite::Connection,
        rel: &str,
        defer_revoke: bool,
    ) -> FsResult<Vec<ReplacedDestination>> {
        let mut targets: Vec<(String, Option<(u64, u64)>)> = {
            let pending = self
                .pending_removes
                .lock()
                .map_err(|_| FsError::GeneralFailure)?;
            pending
                .iter()
                .filter(|(r, _)| crate::access::path_contains(rel, r))
                .map(|(r, identity)| (r.clone(), *identity))
                .collect()
        };
        // Revalidate every buffered identity before anything moves, here
        // under the caller's mutation lock: an entry replaced after the
        // walk (or appearing where the walk found nothing) is a different
        // entry than the one this request buffered, and must not be
        // trashed -- or have its shares revoked -- by this flush.
        for (t, identity) in &targets {
            if entry_identity_at(&self.inner.root, t) != *identity {
                return Err(FsError::Exists);
            }
        }
        targets.sort_by_key(|(t, _)| t.matches('/').count());
        let mut trashed: Vec<String> = Vec::new();
        let mut moves: Vec<ReplacedDestination> = Vec::new();
        for (t, _identity) in targets {
            if trashed
                .iter()
                .any(|done| crate::access::path_contains(done, &t))
            {
                continue;
            }
            // Capture the replaced entry's stored path before it moves: on
            // a case-insensitive drive the request may spell the same entry
            // with different capitals than the grants and share links store,
            // and revoking under the request spelling would miss them.
            let stored = resolve_child_nofollow(&self.inner.root, &t)
                .ok()
                .and_then(|resolved| verified_stored_disk_path(&self.inner.root, &t, &resolved))
                .and_then(|disk| logical_path_for_stored_disk(&self.inner.root, &disk))
                .or_else(|| crate::files::actual_logical_rel(&self.inner.root, &t))
                .unwrap_or_else(|| t.clone());
            let (trash, captured) =
                match self.delete_to_trash_with_conn_inner(conn, &stored, defer_revoke) {
                    Ok(moved) => moved,
                    Err(e) => {
                        // A deferred flush that fails partway has already
                        // parked the earlier entries in Trash with their
                        // subjects still active. Put those back before
                        // reporting the failure, and revoke their subjects
                        // if even that fails: the caller never learns which
                        // entries moved, so it cannot restore them itself.
                        if defer_revoke && !moves.is_empty() {
                            self.restore_or_revoke_replaced(conn, &moves);
                        }
                        return Err(e);
                    }
                };
            trashed.push(t.clone());
            moves.push(ReplacedDestination {
                stored,
                trash,
                captured,
            });
        }
        if let Ok(mut pending) = self.pending_removes.lock() {
            pending.retain(|r, _| !trashed.iter().any(|d| crate::access::path_contains(d, r)));
        }
        Ok(moves)
    }

    /// The file API never overwrites, so a COPY/MOVE onto an existing
    /// destination must fail — even when the caller cannot see it.
    /// dav-server deletes the destination first only when its
    /// (browse-gated) `symlink_metadata` succeeds, so the existence check
    /// here must run on the inner fs: without it, an upload-only member
    /// could COPY/MOVE over a drop-box file they cannot even list.
    fn require_dest_free(&self, rel: &str) -> FsResult<()> {
        if is_reserved(rel) && !self.is_staging_rel(rel) {
            return Ok(());
        }
        match resolve_child_nofollow(&self.inner.root, rel) {
            Ok(_) => Err(FsError::Exists),
            Err(PathError::NotFound(_)) => Ok(()),
            Err(e) => Err(JailedFs::map_err(e)),
        }
    }

    /// Route a DAV delete through the same path as the file API:
    /// `delete_to_trash` moves the entry into `{prefix}-trash`, writes
    /// `trash_meta`, and revokes every subject grant at or under the path —
    /// a raw unlink would let member/link grants resurrect onto whatever
    /// later occupies the name.
    fn delete_to_trash(&self, rel: &str) -> FsResult<()> {
        let conn = self.db.lock().map_err(|_| FsError::GeneralFailure)?;
        self.delete_to_trash_with_conn(&conn, rel).map(|_| ())
    }

    /// [`Self::delete_to_trash`] on a handle the caller already holds.
    fn delete_to_trash_with_conn(
        &self,
        conn: &rusqlite::Connection,
        rel: &str,
    ) -> FsResult<String> {
        self.delete_to_trash_with_conn_inner(conn, rel, false)
            .map(|(trash, _)| trash)
    }

    fn delete_to_trash_with_conn_inner(
        &self,
        conn: &rusqlite::Connection,
        rel: &str,
        defer_revoke: bool,
    ) -> FsResult<(String, crate::files::CapturedTrashSubjects)> {
        // Trash provenance and (non-deferred) revocation key on the stored
        // spelling of the entry actually being moved, not the request's
        // capitals for it.
        let subject = crate::files::actual_logical_rel(&self.inner.root, rel)
            .unwrap_or_else(|| rel.to_string());
        // A deferred move carries the pre-rename grant ids back to the
        // caller, so its later revoke reaches grants stored under any
        // other valid spelling of this same entry. A non-deferred move
        // has already revoked its captures inside the trash move, so
        // there is nothing left to carry.
        let (trash, captured) = if defer_revoke {
            crate::files::delete_to_trash_deferring_revoke_captured(conn, &self.drive_id, &subject)
                .map_err(files_to_fs)?
        } else {
            let trash = crate::files::delete_to_trash(conn, &self.drive_id, &subject)
                .map_err(files_to_fs)?;
            (trash, crate::files::CapturedTrashSubjects::empty())
        };
        if let Some(cache) = &self.cache {
            self.invalidate_for(cache, &subject);
            // The entry lands under the drive's real trash dir — its cached
            // listing stales the same way the origin's did.
            let trash = crate::files::real_rel(&self.inner.root, crate::files::TRASH_API_ALIAS);
            cache.invalidate_listing_tree(&self.drive_id, &trash);
        }
        Ok((trash, captured))
    }

    fn invalidate_for(&self, cache: &crate::drives::ram_cache::RamCache, rel: &str) {
        let parent = rel.rsplit_once('/').map(|(p, _)| p).unwrap_or("");
        cache.invalidate_listing(&self.drive_id, parent);
        cache.invalidate_listing_tree(&self.drive_id, rel);
    }

    /// A MOVE that fails after dav-server's destination walk has been flushed
    /// must not cost the person whatever was at the destination. Put each
    /// entry back from Trash before reporting the error. The entries are
    /// restored shallowest first, the order the flush moved them out in.
    /// Returns one verdict per entry, in the same order: an entry that
    /// could not go back (for example a replacement now occupies its
    /// path) is reported false so the caller can revoke exactly that
    /// entry's deferred subjects, and only that entry's.
    fn restore_destination(
        &self,
        conn: &rusqlite::Connection,
        moves: &[ReplacedDestination],
    ) -> Vec<bool> {
        let mut restored = Vec::with_capacity(moves.len());
        for entry in moves {
            if let Err(e) =
                crate::files::restore_from_trash(conn, &self.drive_id, &entry.trash, &entry.stored)
            {
                tracing::warn!(error = ?e, "could not restore a MOVE destination");
                restored.push(false);
                continue;
            }
            if let Some(cache) = &self.cache {
                self.invalidate_for(cache, &entry.stored);
            }
            restored.push(true);
        }
        restored
    }

    /// Restore a deferred-revoke flush, revoking by captured id only
    /// the entries that stay in Trash. An entry back at its path keeps
    /// its grants and share links; an entry whose restore failed
    /// stays in Trash, and keeping its grants would hand them to
    /// whatever replacement now occupies the same path.
    fn restore_or_revoke_replaced(
        &self,
        conn: &rusqlite::Connection,
        moves: &[ReplacedDestination],
    ) {
        if moves.is_empty() {
            return;
        }
        let restored = self.restore_destination(conn, moves);
        for (entry, went_back) in moves.iter().zip(restored) {
            if !went_back && let Err(e) = self.revoke_one_replaced_destination(conn, entry) {
                // The overwrite already failed and there is no
                // publication of this request's to roll back; the
                // entry stays in Trash. Log loudly rather than
                // reporting a second failure over the first.
                tracing::warn!(error = ?e, stored = %entry.stored, "could not revoke a replaced destination's grants while restoring it");
            }
        }
    }

    /// Revoke the replaced destinations' grants after an overwrite
    /// landed, by the ids captured before each entry moved. A grant
    /// stored under another valid casing or a short-name alias of the
    /// entry dies with it, and a replacement's grants at the same
    /// path are never touched. A failure is returned, not logged and
    /// swallowed: revocation is part of the overwrite commit, and
    /// the caller rolls its publication back when it fails instead
    /// of succeeding with the replaced entry's grants still active
    /// on whatever now occupies its path.
    fn revoke_replaced_destination(
        &self,
        conn: &rusqlite::Connection,
        moved: &[ReplacedDestination],
    ) -> Result<(), crate::files::FilesError> {
        // All captured grant deletions are one savepoint, never one
        // commit per entry: a failure partway must leave every captured
        // grant in place, because the caller treats this failure as a
        // failed overwrite and restores the replaced entry from Trash.
        // Revoking entry by entry would restore that entry with the
        // earlier entries' shares already deleted for good. The guard
        // owns the rollback on every failure path, including a
        // RELEASE SQLite rejects (see `RevokeSavepoint`).
        let savepoint = RevokeSavepoint::new(conn)?;
        let revoked = (|| {
            for entry in moved {
                self.revoke_one_replaced_destination(conn, entry)?;
            }
            Ok::<(), crate::files::FilesError>(())
        })();
        match revoked {
            Ok(()) => savepoint.commit(),
            Err(e) => {
                savepoint.rollback();
                Err(e)
            }
        }
    }

    fn revoke_one_replaced_destination(
        &self,
        conn: &rusqlite::Connection,
        entry: &ReplacedDestination,
    ) -> Result<(), crate::files::FilesError> {
        crate::files::revoke_captured_trash_subjects(conn, &entry.captured)
    }

    fn mark_copy_failed(&self) {
        if let Ok(mut failed) = self.copy_failed.lock() {
            *failed = true;
        }
    }

    /// Record that a step of an in-progress recursive COPY failed, so its
    /// staging tree can never publish. Every error path taken while a
    /// staging tree is active -- metadata, listing, create, path parsing
    /// included -- must land here; a step dav-server reports as failed
    /// without the copy call itself ever running (a child whose name this
    /// filesystem rejects at metadata time) is still a failed copy.
    fn note_copy_failure(&self) {
        if self.copy_backup_active() {
            self.mark_copy_failed();
        }
    }

    fn copy_backup_active(&self) -> bool {
        self.copy_backup
            .lock()
            .map(|backup| backup.is_some())
            .unwrap_or(false)
    }

    /// The staging-tree path a destination path builds at, when a
    /// recursive COPY is staging: the destination root and everything
    /// under it map onto the staging root with the suffix kept.
    fn staging_redirect(&self, rel: &str) -> Option<String> {
        let rel = rel.trim_matches('/');
        let guard = self.copy_backup.lock().ok()?;
        let backup = guard.as_ref()?;
        for base in [backup.dest_rel.as_str(), backup.stored_rel.as_str()] {
            let base = base.trim_matches('/');
            if base.is_empty() {
                continue;
            }
            if rel == base {
                return Some(backup.staging_rel.clone());
            }
            if let Some(suffix) = rel.strip_prefix(base).filter(|rest| rest.starts_with('/')) {
                return Some(format!("{}{}", backup.staging_rel, suffix));
            }
        }
        None
    }

    /// Is `rel` inside this request's staging tree?
    fn is_staging_rel(&self, rel: &str) -> bool {
        let rel = rel.trim_matches('/');
        match self.copy_backup.lock() {
            Ok(guard) => match guard.as_ref() {
                Some(backup) => {
                    rel == backup.staging_rel
                        || rel
                            .strip_prefix(backup.staging_rel.as_str())
                            .is_some_and(|rest| rest.starts_with('/'))
                }
                None => false,
            },
            Err(_) => false,
        }
    }

    /// The jailed handle that builds inside the staging tree, if a
    /// recursive COPY is staging.
    fn staging_inner(&self) -> Option<JailedFs> {
        match self.copy_backup.lock() {
            Ok(guard) => guard.as_ref().map(|backup| backup.inner.clone()),
            Err(_) => None,
        }
    }

    /// Remove only the staging tree a failed (or refused) recursive COPY
    /// built, plus the private rows its copied private items created
    /// under the staging paths. The live destination is never touched:
    /// it still holds the original entry, including anything a concurrent
    /// writer put there while the copy was building.
    fn discard_staging_tree(&self, backup: &DirCopyBackup) {
        // Remove through the parent handle captured at creation, never by
        // the staging tree's original absolute path: renaming the
        // destination's parent during the copy moves the staging tree, and
        // the old path would silently clean up nothing while a hidden
        // partial tree stayed behind under the renamed parent. The
        // removal is verified against the staging root identity captured
        // at creation: whatever occupies the leaf now, if it is not that
        // exact entry -- a replacement another writer put there after
        // the real staging tree was removed, or an entry whose identity
        // was never captured -- is preserved, never recursively deleted.
        // Rows tracked by id are this request's own either way and are
        // removed regardless; the sweep by staging path in
        // `remove_staging_rows` re-checks the leaf, so it cannot sweep
        // a replacement's rows.
        // The leaf must be both the captured identity and the entry the
        // open staging-root handle names: a replacement swapped in at
        // the leaf after creation matches neither the handle nor (in
        // production) the captured identity, and is preserved.
        let ours = backup.staging_identity.is_some_and(|expected| {
            let at_leaf = entry_identity_at_in(&backup.staging_parent, &backup.staging_leaf);
            at_leaf == Some(expected) && at_leaf == staging_root_identity(backup)
        });
        if ours {
            let _ = remove_tree_at_verified(
                &backup.staging_parent,
                &backup.staging_leaf,
                backup.staging_identity,
            );
        }
        // Publishing seals the staging root into the holder before it
        // flushes the destination, so a refused publish can leave the
        // tree there instead of at the parent leaf. Remove that copy
        // through the holder handle, verified against the same
        // captured identity, and never anything else it holds.
        let held_ours = backup.staging_identity.is_some_and(|expected| {
            let held = entry_identity_at_in(&backup.staging_holder, &backup.staging_leaf);
            held == Some(expected) && held == staging_root_identity(backup)
        });
        if held_ours {
            let _ = remove_tree_at_verified(
                &backup.staging_holder,
                &backup.staging_leaf,
                backup.staging_identity,
            );
        } else if entry_identity_at_in(&backup.staging_holder, &backup.staging_leaf).is_some() {
            // The holder holds an entry that is not this request's
            // staging root. Where it belongs back depends on where it
            // was found. `staging_holder_foreign_from_dest` marks the
            // one case where it came from the destination leaf -- a
            // failed-rekey rollback that moved it into the holder and
            // only then found the mismatch, and could not move it
            // straight back. That entry goes back to the destination
            // leaf it was taken from; if that leaf is occupied now it
            // stays in the holder rather than being stranded at the
            // hidden staging leaf or moved over the entry now at the
            // destination. Every other foreign entry here is a
            // replacement the seal step refused: put it back at the
            // staging leaf, where it was found, so preserving it does
            // not strand it in the holder; if the leaf is taken now,
            // leave it in the holder (and leave the holder) rather
            // than delete a foreign entry.
            let foreign_from_dest = backup
                .staging_holder_foreign_from_dest
                .lock()
                .map(|held| *held)
                .unwrap_or(false);
            if foreign_from_dest {
                let dest_leaf = self
                    .dir_copy_dest_disk(backup)
                    .file_name()
                    .and_then(|name| name.to_str())
                    .map(str::to_string);
                match dest_leaf {
                    Some(dest_leaf) => {
                        if let Err(e) = rename_at_noreplace(
                            &backup.staging_holder,
                            &backup.staging_leaf,
                            &backup.staging_parent,
                            &dest_leaf,
                        ) {
                            tracing::warn!(error = ?e, dest = %backup.dest_rel, "could not move a foreign entry taken from the destination back to the destination; leaving it in the holder");
                        }
                    }
                    None => {
                        tracing::warn!(dest = %backup.dest_rel, "a foreign entry taken from the destination has no destination leaf to return to; leaving it in the holder");
                    }
                }
            } else if let Err(e) = rename_at_noreplace(
                &backup.staging_holder,
                &backup.staging_leaf,
                &backup.staging_parent,
                &backup.staging_leaf,
            ) {
                tracing::warn!(error = ?e, dest = %backup.dest_rel, "could not move a foreign staging entry back to its leaf; leaving it in the holder");
            }
        }
        self.remove_staging_rows(backup);
        // The holder itself goes last, and only as the empty entry
        // this request created: a foreign entry left inside it (above)
        // makes the removal fail and keeps both in place.
        let _ = remove_empty_dir_at_verified(
            &backup.staging_parent,
            &backup.staging_holder_leaf,
            backup.staging_holder_identity,
        );
        if let Some(cache) = &self.cache {
            self.invalidate_for(cache, &backup.staging_rel);
        }
    }

    /// Remove the private rows a discarded staging tree created,
    /// tracked by id. A Luna rename of the staging parent moves the
    /// tree on disk and re-keys every private row under it to the new
    /// logical path, so deleting rows under the original staging path
    /// would leave them orphaned at the new path over a deleted tree.
    /// The ids recorded at creation still name the same rows wherever
    /// they moved: `private::remove_by_ids` deletes them all by id in
    /// one transaction, at whatever path each row holds when the delete
    /// runs, and updates the registry cache under the same registry
    /// lock -- no per-id scan of the whole registry. Rows with no
    /// recorded id (created before tracking, or by a path that does not
    /// track) still go by the original staging path, but only when the
    /// leaf holds no replacement: the sweep runs when the staging tree
    /// was removed (nothing at the leaf), when the removal failed and
    /// the leaf still holds the captured entry, or when nothing was
    /// captured and nothing is there -- never when a different entry
    /// occupies the leaf, whose rows are not this request's to sweep.
    fn remove_staging_rows(&self, backup: &DirCopyBackup) {
        let current = entry_identity_at_in(&backup.staging_parent, &backup.staging_leaf);
        // The by-path sweep may run only over this request's own tree:
        // nothing at the leaf, or the leaf is still the captured entry
        // the open staging-root handle names.
        let sweep_under = current.is_none()
            || (backup
                .staging_identity
                .is_some_and(|expected| current == Some(expected))
                && current == staging_root_identity(backup));
        let ids: BTreeSet<String> = backup
            .staging_row_ids
            .lock()
            .map(|guard| guard.clone())
            .unwrap_or_default();
        // Hold the DB lock for the whole cleanup: Luna renames re-key
        // private rows while holding it (the file API holds it through
        // `files::rename`/`move_rel`, and a DAV rename re-keys under it
        // in `move_checked`/`publish_dir_copy`), so no rename can
        // re-key a staging row while the batch delete runs.
        // `remove_by_ids` deletes by id -- never by a path matched
        // earlier -- so a re-key by a writer not holding this lock
        // still cannot strand a row over the deleted staging tree.
        let _guard = match self.db.lock() {
            Ok(guard) => guard,
            Err(e) => {
                tracing::warn!(error = ?e, "could not lock the index to remove discarded staging rows");
                return;
            }
        };
        if let Err(e) = crate::private::remove_by_ids(&self.inner.root, &ids) {
            tracing::warn!(error = ?e, "could not remove discarded staging rows by id");
        }
        if sweep_under {
            let _ = crate::private::remove_under(&self.inner.root, &backup.staging_rel);
        }
    }

    /// Record a private row id created by an install inside this
    /// request's staging tree, for by-id cleanup (see
    /// `remove_staging_rows`). A no-op without a staging tree.
    fn track_staging_row_id(&self, id: &str) {
        if let Ok(guard) = self.copy_backup.lock()
            && let Some(backup) = guard.as_ref()
            && let Ok(mut ids) = backup.staging_row_ids.lock()
        {
            ids.insert(id.to_string());
        }
    }

    /// On-disk parent folder of a logical path: the stored parent's real
    /// folder (private ancestors under their disk names), falling back to
    /// the create-resolution of the path itself.
    fn parent_disk_at(&self, logical: &str) -> PathBuf {
        let parent = logical.rsplit_once('/').map(|(p, _)| p).unwrap_or("");
        if parent.is_empty() {
            return self
                .inner
                .root
                .canonicalize()
                .unwrap_or_else(|_| self.inner.root.clone());
        }
        crate::files::actual_disk_path(&self.inner.root, parent).unwrap_or_else(|| {
            resolve_for_create_nofollow(&self.inner.root, logical)
                .ok()
                .and_then(|p| p.parent().map(Path::to_path_buf))
                .unwrap_or_else(|| self.inner.root.clone())
        })
    }

    /// Where the staging tree lands on disk at publish. A private staging
    /// root keeps its id (and therefore its disk name) -- usually the
    /// very path it already sits at beside the destination; a plain root
    /// takes the destination leaf name in the destination's real folder.
    fn dir_copy_dest_disk(&self, backup: &DirCopyBackup) -> PathBuf {
        let parent_disk = self.parent_disk_at(&backup.stored_rel);
        if let Some(item) = crate::private::item_at(&self.inner.root, &backup.staging_rel)
            && let Some(prefix) = crate::private::prefix_of(&self.inner.root)
        {
            return parent_disk.join(crate::private::disk_name(&prefix, &item.id));
        }
        let leaf = backup.stored_rel.rsplit('/').next().unwrap_or("");
        parent_disk.join(leaf)
    }

    /// Verify, before anything is flushed or renamed, that the parent
    /// folder at the recorded destination parent path is still the
    /// folder the staging handle was opened on, and that the staging
    /// root is still the exact entry created inside it -- both through
    /// the open handle and at the recorded staging disk path. A parent
    /// that moved between the handle open and the staging create (or
    /// while the tree built) leaves the staging rows keyed on the old
    /// paths while the tree itself sits in the moved folder; publishing
    /// then would re-key rows to a destination where no folder exists.
    /// The equal-paths case (a private staging root already sitting at
    /// its destination disk path beside the destination) is only safe
    /// once these identities hold.
    ///
    /// A staging root identity that was never captured (`None`) never
    /// counts as matching: comparing two `None`s would pass when the
    /// entry is also missing at publication, and the equal-paths branch
    /// would then re-key private rows for a tree that does not exist
    /// and report success. Publishing requires the captured identity
    /// itself, before the destination walk is flushed.
    fn staging_identities_still_match(&self, backup: &DirCopyBackup) -> bool {
        if backup.staging_identity.is_none() {
            tracing::warn!(
                dest = %backup.dest_rel,
                "folder COPY staging root identity was not captured; refusing to publish"
            );
            return false;
        }
        let parent_logical = backup
            .stored_rel
            .rsplit_once('/')
            .map(|(parent, _)| parent)
            .unwrap_or("");
        let current_parent = if parent_logical.is_empty() {
            std::fs::metadata(&self.inner.root)
                .ok()
                .map(|meta| crate::files::entry_identity(&meta))
        } else {
            entry_identity_at(&self.inner.root, parent_logical)
        };
        if current_parent != backup.staging_parent_identity {
            tracing::warn!(
                dest = %backup.dest_rel,
                "folder COPY destination parent changed while staging; refusing to publish"
            );
            return false;
        }
        // The leaf must still name the entry the open staging-root
        // handle names, and that handle identity must be the captured
        // one: a replacement swapped in at the leaf after creation is a
        // different entry from the handled directory, even if a by-name
        // capture at creation recorded the replacement.
        let handle_identity = staging_root_identity(backup);
        if handle_identity.is_none() || handle_identity != backup.staging_identity {
            tracing::warn!(
                dest = %backup.dest_rel,
                "folder COPY staging root handle does not match the captured identity; refusing to publish"
            );
            return false;
        }
        // The staging root must still be the entry the open handle
        // names, either at its leaf in the parent or already sealed
        // into the holder (see `seal_staging_in_holder`): a sealed
        // tree legitimately no longer sits at the leaf, and whatever
        // stands there then is not the publishing source.
        let sealed =
            entry_identity_at_in(&backup.staging_holder, &backup.staging_leaf) == handle_identity;
        if !sealed
            && entry_identity_at_in(&backup.staging_parent, &backup.staging_leaf) != handle_identity
        {
            tracing::warn!(
                dest = %backup.dest_rel,
                "folder COPY staging root changed while staging; refusing to publish"
            );
            return false;
        }
        // The holder the staging root is sealed into must still be
        // the exact entry this request created: publishing renames
        // through it, so a holder swapped in while staging must
        // refuse here, before anything is flushed or renamed.
        if backup.staging_holder_identity.is_none()
            || identity_of_handle(&backup.staging_holder) != backup.staging_holder_identity
            || entry_identity_at_in(&backup.staging_parent, &backup.staging_holder_leaf)
                != backup.staging_holder_identity
        {
            tracing::warn!(
                dest = %backup.dest_rel,
                "folder COPY staging holder changed while staging; refusing to publish"
            );
            return false;
        }
        // A sealed tree is verified inside the holder above instead:
        // its recorded path legitimately names nothing (or a foreign
        // replacement) once the rename into the holder has landed.
        let at_staging_disk = std::fs::symlink_metadata(&backup.staging_disk)
            .ok()
            .map(|meta| crate::files::entry_identity(&meta));
        if !sealed && at_staging_disk != handle_identity {
            tracing::warn!(
                dest = %backup.dest_rel,
                "folder COPY staging tree is not at its recorded path; refusing to publish"
            );
            return false;
        }
        true
    }

    /// Seal the staging root into the request's holder directory:
    /// rename it from its leaf in the destination's parent into the
    /// holder (one no-overwrite rename between the two handles), then
    /// verify the entry inside the holder is still the exact staging
    /// root this request created. Publishing calls this before it
    /// flushes the destination to Trash and renames the tree onto the
    /// destination from the holder, so the source of that rename is
    /// under request control through the whole publish: its holder
    /// name is reserved and random, hidden from listings and refused
    /// by path, so no other Luna request can swap the entry between
    /// the verification here and the publishing rename. A replacement
    /// swapped in at the staging leaf before the seal is moved into
    /// the holder by the rename and caught by the verification --
    /// before the destination is touched -- then moved back to the
    /// leaf it was found at, preserved. Already sealed (the entry is
    /// in the holder and the leaf is not ours) counts as sealed, so
    /// the step is idempotent.
    fn seal_staging_in_holder(&self, backup: &DirCopyBackup) -> bool {
        let Some(expected) = backup.staging_identity else {
            tracing::warn!(
                dest = %backup.dest_rel,
                "folder COPY staging root identity was not captured; refusing to publish"
            );
            return false;
        };
        let held = entry_identity_at_in(&backup.staging_holder, &backup.staging_leaf);
        if held == Some(expected) && held == staging_root_identity(backup) {
            return true;
        }
        // Re-verify the holder's isolation immediately before the
        // sealing rename: it was verified at creation (owner-only
        // mode bits, or the reserved-name-plus-handle check on a
        // mode-synthesizing mount), and if that can no longer be
        // verified (the mode was widened while the tree built, or
        // the mount never enforced it) another writer could replace
        // the sealed entry after the verification below, while the
        // no-overwrite rename protects only the holder leaf name.
        // Refuse to seal rather than proceed on the identity checks
        // alone; the tree stays at its staging leaf for discard to
        // handle as before.
        if !staging_isolation_verified(
            &backup.staging_holder,
            backup.staging_holder_identity,
            &backup.staging_holder_leaf,
        ) {
            tracing::warn!(
                dest = %backup.dest_rel,
                "folder COPY staging holder is not verifiably isolated; refusing to seal the staging tree in it"
            );
            return false;
        }
        if let Err(e) = rename_at_noreplace(
            &backup.staging_parent,
            &backup.staging_leaf,
            &backup.staging_holder,
            &backup.staging_leaf,
        ) {
            tracing::warn!(error = ?e, dest = %backup.dest_rel, "could not seal a folder COPY staging tree in its holder");
            return false;
        }
        let held = entry_identity_at_in(&backup.staging_holder, &backup.staging_leaf);
        if held == Some(expected) && held == staging_root_identity(backup) {
            return true;
        }
        tracing::warn!(
            dest = %backup.dest_rel,
            "folder COPY staging root changed before sealing; refusing to publish"
        );
        // The entry just sealed in is a replacement, not this
        // request's tree. Move it back to the leaf it came from so
        // refusing to publish neither installs nor deletes it.
        if let Err(e) = rename_at_noreplace(
            &backup.staging_holder,
            &backup.staging_leaf,
            &backup.staging_parent,
            &backup.staging_leaf,
        ) {
            tracing::warn!(error = ?e, dest = %backup.dest_rel, "could not move a replacement staging entry back to its leaf");
        }
        false
    }

    /// Roll a just-published staging tree back into the holder after
    /// the private re-key failed, so the caller can restore the
    /// original folder from Trash and discard the tree unpublished.
    /// Returns true only when the destination leaf is free for that
    /// restore.
    ///
    /// The entry at the destination is moved only when it is still
    /// verified as this request's staging root on both checks publish
    /// uses -- the captured identity and the open staging-root
    /// handle. A concurrent writer that replaced the published
    /// destination keeps its entry exactly there: it is never moved
    /// into the holder, and the caller leaves the original folder in
    /// Trash instead of restoring it over the replacement. If the
    /// swap lands between this check and the rename, the entry that
    /// arrives in the holder fails the same verification there and
    /// is moved straight back to the destination leaf (marked via
    /// `staging_holder_foreign_from_dest` for discard to retry if
    /// even that move fails) -- it is never left to be cleaned up at
    /// the hidden staging path.
    fn rollback_published_after_failed_rekey(
        &self,
        backup: &DirCopyBackup,
        dest_leaf: &str,
    ) -> bool {
        let expected = backup.staging_identity;
        let at_dest = entry_identity_at_in(&backup.staging_parent, dest_leaf);
        let ours = expected.is_some_and(|expected| {
            at_dest == Some(expected) && at_dest == staging_root_identity(backup)
        });
        if !ours {
            if at_dest.is_some() {
                tracing::warn!(
                    dest = %backup.dest_rel,
                    "the published destination was replaced before a failed private re-key could roll back; leaving the replacement at the destination and the original folder in Trash"
                );
                return false;
            }
            // Nothing is at the destination: the published tree is
            // gone, there is nothing to move back, and restoring the
            // original folder cannot overwrite a replacement.
            return true;
        }
        match rename_at_noreplace(
            &backup.staging_parent,
            dest_leaf,
            &backup.staging_holder,
            &backup.staging_leaf,
        ) {
            Ok(()) => {
                let held = entry_identity_at_in(&backup.staging_holder, &backup.staging_leaf);
                if held == expected && held == staging_root_identity(backup) {
                    return true;
                }
                // A replacement was swapped in between the identity
                // check above and this rename, so the entry now in
                // the holder is that writer's, not the staging root.
                // Put it back at the destination leaf it came from
                // before anything restores the original over it.
                tracing::warn!(
                    dest = %backup.dest_rel,
                    "the entry moved back after a failed private re-key is not the staging entry; returning it to the destination"
                );
                if let Ok(mut foreign) = backup.staging_holder_foreign_from_dest.lock() {
                    *foreign = true;
                }
                if let Err(e) = rename_at_noreplace(
                    &backup.staging_holder,
                    &backup.staging_leaf,
                    &backup.staging_parent,
                    dest_leaf,
                ) {
                    tracing::warn!(error = ?e, dest = %backup.dest_rel, "could not move a replacement entry back to the destination after a failed private re-key; discard will retry the destination leaf");
                }
                false
            }
            Err(move_err) => {
                tracing::warn!(error = ?move_err, dest = %backup.dest_rel, "could not move a folder COPY staging tree back after a failed private re-key");
                false
            }
        }
    }

    /// Settle the destination after a publish-time private re-key
    /// failed: move the just-published tree back into the holder when
    /// it is still this request's entry, then restore the original
    /// folder from Trash. The original's subjects were deferred at
    /// the flush, so they are revoked whenever the original cannot
    /// go back -- the published tree (or a replacement) still stands
    /// at the destination, or the restore itself fails -- and kept
    /// only when the restoration lands. Returns whether the
    /// destination leaf is free for that restore.
    fn rollback_after_failed_rekey(
        &self,
        conn: &rusqlite::Connection,
        backup: &DirCopyBackup,
        dest_leaf: &str,
        moved: &[ReplacedDestination],
    ) -> bool {
        if !self.rollback_published_after_failed_rekey(backup, dest_leaf) {
            if !moved.is_empty()
                && let Err(e) = self.revoke_replaced_destination(conn, moved)
            {
                // The publish already failed and the published tree
                // could not be taken back; there is nothing left to
                // roll back beyond logging the stale grants loudly.
                tracing::warn!(error = ?e, dest = %backup.dest_rel, "could not revoke a replaced folder's grants after a failed publish rollback");
            }
            return false;
        }
        self.restore_or_revoke_replaced(conn, moved);
        true
    }

    /// Publish a completed staging tree, under one DB lock: verify the
    /// destination is still the entry staging began over, seal the
    /// staging tree into the request's holder, flush dav-server's
    /// buffered walk to Trash (grants deferred), rename the sealed
    /// tree from the holder onto the destination with a no-overwrite
    /// move, re-key the copied private rows from the staging paths to
    /// the destination, and only then revoke the replaced folder's
    /// shares. A failed re-key is a failed publish: the copied tree
    /// goes back into the holder under its staging name and the
    /// original folder is restored from Trash.
    /// Other Luna writers install under the same lock, so none can fill
    /// the destination between the Trash move and the rename. Returns
    /// false when publishing refused -- the caller then discards the
    /// staging tree and leaves the live destination (and its shares)
    /// exactly as it found them.
    fn publish_dir_copy(&self, backup: &DirCopyBackup) -> bool {
        let conn = match self.db.lock() {
            Ok(conn) => conn,
            Err(e) => {
                tracing::warn!(error = ?e, "could not lock the index to publish a folder COPY");
                return false;
            }
        };
        if entry_identity_at(&self.inner.root, &backup.dest_rel) != backup.dest_identity {
            tracing::warn!(
                dest = %backup.dest_rel,
                "folder COPY destination changed while staging; refusing to publish over it"
            );
            return false;
        }
        // Before the destination walk is flushed: a parent or staging
        // root that moved while staging makes the recorded staging and
        // destination paths stale, and two identical stale paths must
        // never pass for a published rename.
        if !self.staging_identities_still_match(backup) {
            return false;
        }
        // The requested destination was validated before staging began;
        // check it again here so no path to publish can land the tree on
        // a reserved Luna name or a name this drive cannot hold.
        if is_reserved(&backup.dest_rel)
            || check_dav_name(&self.inner.root, &backup.dest_rel).is_err()
        {
            tracing::warn!(dest = %backup.dest_rel, "folder COPY destination name is not allowed");
            return false;
        }
        let real = crate::files::real_rel(&self.inner.root, &backup.stored_rel).into_owned();
        match crate::files::form_delete_staging_pending(&conn, &self.drive_id, &real, None) {
            Ok(false) => {}
            Ok(true) => {
                tracing::warn!(dest = %backup.dest_rel, "folder COPY destination has a staged form; refusing to publish");
                return false;
            }
            Err(e) => {
                tracing::warn!(error = ?e, dest = %backup.dest_rel, "could not check staged forms before publishing a folder COPY");
                return false;
            }
        }
        // Seal the staging root into the holder before the destination
        // is flushed to Trash. From here to the publishing rename the
        // source sits in the holder -- unaddressable by any other Luna
        // request -- so a replacement swapped in at the staging leaf
        // while the destination flush runs can no longer be the entry
        // the rename installs, and the original folder can always be
        // restored from Trash into the freed destination.
        let dest_disk = self.dir_copy_dest_disk(backup);
        let Some(dest_leaf) = dest_disk
            .file_name()
            .and_then(|name| name.to_str())
            .map(str::to_string)
        else {
            tracing::warn!(dest = %backup.dest_rel, "folder COPY destination has no leaf name");
            return false;
        };
        if !self.seal_staging_in_holder(backup) {
            return false;
        }
        let moved = match self
            .flush_pending_under_with_conn_deferring_revoke(&conn, &backup.dest_rel)
        {
            Ok(moved) => moved,
            Err(e) => {
                tracing::warn!(error = ?e, dest = %backup.dest_rel, "could not clear a folder COPY destination");
                // The staging tree is sealed in the holder; the caller
                // discards it from there.
                return false;
            }
        };
        // The publishing rename, from the holder handle to the
        // destination parent handle: the entry it installs is the one
        // verified inside the holder, because nothing else can put an
        // entry there. The equal-paths case (a private staging root
        // already carrying its destination disk name) takes the same
        // rename: sealing freed that leaf, and the rename puts the
        // verified entry straight back under it.
        let renamed = match rename_at_noreplace(
            &backup.staging_holder,
            &backup.staging_leaf,
            &backup.staging_parent,
            &dest_leaf,
        ) {
            Ok(()) => {
                let _ = backup.staging_parent.sync_all();
                let _ = backup.staging_holder.sync_all();
                true
            }
            Err(e) => {
                tracing::warn!(error = ?e, dest = %backup.dest_rel, "could not publish a folder COPY staging tree");
                false
            }
        };
        if !renamed {
            self.restore_or_revoke_replaced(&conn, &moved);
            return false;
        }
        // The entry at the destination must still be the staging root
        // sealed and verified above. A missing captured identity
        // never matches a missing entry here either: two `None`s are
        // not a published tree.
        let published_identity = entry_identity_at_in(&backup.staging_parent, &dest_leaf);
        if backup.staging_identity.is_none()
            || published_identity != backup.staging_identity
            || published_identity != staging_root_identity(backup)
        {
            tracing::warn!(
                dest = %backup.dest_rel,
                "folder COPY staging tree is not at its destination after the rename; refusing to publish"
            );
            // Whatever sits at the destination leaf now is not the
            // verified staging entry, so it is never moved back over
            // the staging path. The caller discards the staging tree
            // through its handles. Restoration cannot land over the
            // entry now at the destination, so the deferred subjects
            // are revoked rather than left active on it.
            self.restore_or_revoke_replaced(&conn, &moved);
            return false;
        }
        if let Err(e) =
            crate::private::repath(&self.inner.root, &backup.staging_rel, &backup.stored_rel)
        {
            tracing::warn!(error = ?e, dest = %backup.dest_rel, "could not re-key a copied folder's private items; restoring the original folder");
            // The re-key is part of publishing, not a follow-up: reporting
            // success here would leave the copied private entries keyed
            // under the staging paths (unreachable) while the original
            // folder sits in Trash. Move the published tree back into
            // the holder under its staging name, put the original
            // folder back with its shares still deferred, and let the
            // caller discard the staging tree unpublished. The move
            // back is identity-checked first
            // (`rollback_published_after_failed_rekey`): a writer that
            // replaced the published destination keeps its entry
            // there, is never moved into the holder, and leaves the
            // original folder in Trash rather than restoring over it.
            // In that case -- and whenever the restore itself fails --
            // the original's deferred subjects are revoked by the
            // rollback helper, never left active on the replacement.
            let _ = self.rollback_after_failed_rekey(&conn, backup, &dest_leaf, &moved);
            return false;
        }
        if !moved.is_empty()
            && let Err(e) = self.revoke_replaced_destination(&conn, &moved)
        {
            // Revocation is part of the overwrite commit: succeeding
            // here would leave the replaced folder's grants active on
            // the published tree. Roll the publication back exactly
            // as a failed re-key does -- the published tree goes back
            // into the holder and the original folder is restored
            // from Trash with its shares deferred -- and refuse.
            tracing::warn!(error = ?e, dest = %backup.dest_rel, "could not revoke a replaced folder's grants; restoring the original folder");
            let _ = self.rollback_after_failed_rekey(&conn, backup, &dest_leaf, &moved);
            return false;
        }
        // The holder is empty once the tree has published; remove the
        // entry this request created beside the destination.
        let _ = remove_empty_dir_at_verified(
            &backup.staging_parent,
            &backup.staging_holder_leaf,
            backup.staging_holder_identity,
        );
        true
    }

    /// Settle a recursive folder COPY when the whole tree is known:
    /// publish the staging tree (revoking the replaced folder's shares in
    /// the same step) only if no step failed, otherwise discard the
    /// staging tree alone and leave the original folder -- and any
    /// concurrent writes to it -- exactly as they are. With
    /// `discard_only` the tree is always discarded, for requests
    /// dav-server has already reported as failed.
    fn settle_dir_copy_inner(&self, discard_only: bool) -> DirCopySettled {
        let backup = match self.copy_backup.lock() {
            Ok(mut guard) => guard.take(),
            Err(_) => None,
        };
        let Some(backup) = backup else {
            return DirCopySettled::None;
        };
        let failed = discard_only
            || self.copy_failed.lock().map(|guard| *guard).unwrap_or(true)
            || self
                .delete_aborted
                .lock()
                .map(|guard| *guard)
                .unwrap_or(false);
        if failed {
            // Nothing buffered in this request may land in Trash now, and
            // the original folder was never moved.
            self.abort_removes();
            self.discard_staging_tree(&backup);
            return DirCopySettled::Discarded;
        }
        if self.publish_dir_copy(&backup) {
            self.note_landed(&backup.dest_rel);
            if backup.staging_rel != backup.dest_rel {
                self.note_landed(&backup.staging_rel);
            }
            DirCopySettled::Published
        } else {
            self.abort_removes();
            self.discard_staging_tree(&backup);
            DirCopySettled::PublishRefused
        }
    }

    /// [`Self::settle_dir_copy_inner`] as the teardown fallback needs it:
    /// whether a staging copy was settled at all.
    fn settle_dir_copy_backup(&self) -> bool {
        !matches!(self.settle_dir_copy_inner(false), DirCopySettled::None)
    }

    /// Settle a recursive folder COPY now and report the outcome, for the
    /// HTTP handler: it settles before returning its response, so a
    /// refused publish (for example a destination changed while staging)
    /// becomes an error answer instead of hiding behind a success that
    /// Drop would only discard afterwards. Settling is idempotent --
    /// teardown finds no backup left. Ok when there is nothing to settle
    /// or the tree published.
    pub(crate) fn settle_dir_copy(&self) -> Result<(), &'static str> {
        match self.settle_dir_copy_inner(false) {
            DirCopySettled::None | DirCopySettled::Published => Ok(()),
            DirCopySettled::Discarded => Err("Luna couldn't copy that folder. Try again."),
            DirCopySettled::PublishRefused => {
                Err("That folder changed while it was being copied. Try again.")
            }
        }
    }

    /// Abandon a recursive folder COPY's staging tree without publishing,
    /// for requests dav-server has already reported as failed (or partial,
    /// in a 207). The live destination is never touched.
    pub(crate) fn discard_dir_copy(&self) {
        let _ = self.settle_dir_copy_inner(true);
    }

    /// The MOVE itself. Called through [`Self::move_guarded`] so every refusal
    /// discards the destination walk's buffered removes.
    async fn move_checked(&self, from: &DavPath, to: &DavPath) -> FsResult<()> {
        let from_rel = Self::rel(from)?;
        let to_rel = Self::rel(to)?;
        let rules = crate::files::fsrules::rules_at(&self.inner.root);
        let case_insensitive = rules.case_insensitive;
        // A capitals-only rename on exFAT names the very entry being moved:
        // it is not an overlap, and must keep working. Every other overlap
        // would clear the destination and trash the source with it, so refuse
        // before any buffered remove is committed. Compare with the drive's
        // rules so `/A/b` cannot slip past as a differently spelled `/a`,
        // and decide sameness of the endpoints before any destination
        // flush: the drive name fold merges the Greek sigma spellings
        // plain lowercase keeps apart, and the identity check is the
        // safety net for alias spellings the fold misses (a VFAT short
        // name). A sigma-only rename that missed this test would take
        // the overwrite path and trash the source before the rename.
        // The fold alone is not proof of a case-only rename: it merges
        // name pairs (the Deseret capitals) that exFAT's own table keeps
        // as distinct entries, and treating a move onto such a distinct
        // destination as case-only would drop its buffered removal and
        // fail the no-replace rename instead of overwriting. Case-only
        // needs the endpoints verified as the same entry, or a
        // destination that does not resolve at all under a fold-equal
        // spelling.
        let endpoints_same = same_entry_endpoints(&self.inner.root, &from_rel, &to_rel);
        let dest_resolves = resolve_child_nofollow(&self.inner.root, &to_rel).is_ok();
        let fold_equal = rules.name_key(&from_rel) == rules.name_key(&to_rel);
        let case_only = case_insensitive
            && from_rel != to_rel
            && (endpoints_same || (!dest_resolves && fold_equal));
        // A fold-equal destination that resolves to a different entry
        // (the Deseret twin) is an overwrite, not a self-overlap: the
        // string check reads the folded names as one path, so it must
        // not refuse here. The resolved-path overlap check under the
        // lock below is the authority for that case.
        let distinct_fold_twin = fold_equal && dest_resolves && !endpoints_same;
        if !case_only && !distinct_fold_twin && paths_overlap(&from_rel, &to_rel, case_insensitive)
        {
            return Err(FsError::Forbidden);
        }
        self.note_mutation();
        self.require_cap(&from_rel, CAP_EDIT)?;
        self.require_cap(&to_rel, CAP_UPLOAD)?;
        // A staged form under the source owns answers at its Trash
        // candidate. Moving the form (or a folder holding it) here would
        // strand them. Check against the real path staging rows record
        // BEFORE committing the destination's buffered delete: a refusal
        // must leave both the source and the destination where they were,
        // so discard the buffered removal instead of letting teardown
        // trash it. One DB handle spans the check, the destination commit
        // and the disk rename, so no delete can stage a form in between.
        // On exFAT a capitals-only rename "overwrites" itself: dav-server
        // deletes the destination first, which is the very file being
        // renamed. Drop those pending deletes and rename in place.
        let real_from = crate::files::real_rel(&self.inner.root, &from_rel).into_owned();
        {
            let conn = self.db.lock().map_err(|_| FsError::GeneralFailure)?;
            // Check against the identity-verified stored source path,
            // relative to the drive root (translated back to its logical
            // spelling, as staging rows and private rows key on it),
            // inside this lock and before any destination flush: the
            // request spelling alone can miss a staging row recorded
            // under another spelling of the same entry (for example a
            // Greek sigma variant on exFAT). Fall back to the request
            // spelling only when the stored path cannot be resolved.
            let src_stored_disk = resolve_child_nofollow(&self.inner.root, &from_rel)
                .ok()
                .and_then(|src| verified_stored_disk_path(&self.inner.root, &from_rel, &src));
            let stored_from_logical = src_stored_disk
                .as_deref()
                .and_then(|disk| logical_path_for_stored_disk(&self.inner.root, disk))
                .unwrap_or_else(|| from_rel.trim_matches('/').to_string());
            let stored_real_from = src_stored_disk
                .as_deref()
                .and_then(|disk| logical_path_for_stored_disk(&self.inner.root, disk))
                .map(|logical| crate::files::real_rel(&self.inner.root, &logical).into_owned())
                .unwrap_or_else(|| real_from.clone());
            if crate::files::form_delete_staging_pending(
                &conn,
                &self.drive_id,
                &stored_real_from,
                None,
            )
            .map_err(files_to_fs)?
            {
                return Err(FsError::Forbidden);
            }
            // The metadata check dav-server made before walking the
            // destination is not held under this lock. Another request can
            // remove -- or replace -- the source in between; flushing the
            // destination first would trash it and only then discover
            // there is nothing (or the wrong thing) to rename.
            // Revalidate here, while the same lock that guards the flush
            // and the rename is held: the entry at the source path must
            // still be the exact entry dav-server inspected, captured in
            // `walk_identities` from that metadata. A path that was never
            // inspected in this request falls back to existence alone.
            let from_key = from_rel.trim_matches('/');
            let inspected_identity = self.walk_identities.lock().ok().and_then(|map| {
                map.get(from_key).copied().or_else(|| {
                    if case_insensitive {
                        map.iter()
                            .find(|(key, _)| key.to_lowercase() == from_key.to_lowercase())
                            .map(|(_, identity)| *identity)
                    } else {
                        None
                    }
                })
            });
            match inspected_identity {
                Some(expected) => {
                    let current = entry_identity_at(&self.inner.root, &from_rel);
                    if current != expected {
                        return Err(if current.is_none() {
                            FsError::NotFound
                        } else {
                            FsError::Exists
                        });
                    }
                }
                None => {
                    if resolve_child_nofollow(&self.inner.root, &from_rel).is_err() {
                        return Err(FsError::NotFound);
                    }
                }
            }
            // The request-string overlap check cannot see a destination
            // ancestor spelled through a kernel alias (a VFAT short
            // name): flushing it would trash the source folder itself,
            // and a failed rename would then try to restore under the
            // request spelling. Refuse here, under the lock and before
            // any flush, when either resolved stored path sits inside
            // the other. A verified case-only rename names the same
            // entry on purpose and is exempt.
            if !case_only {
                let dest_stored_disk = resolve_child_nofollow(&self.inner.root, &to_rel)
                    .ok()
                    .and_then(|resolved| {
                        verified_stored_disk_path(&self.inner.root, &to_rel, &resolved)
                    })
                    .or_else(|| {
                        let dest_for_create =
                            resolve_for_create_nofollow(&self.inner.root, &to_rel).ok()?;
                        let parent =
                            stored_dest_parent_disk(&self.inner.root, &to_rel, &dest_for_create)?;
                        let to_trimmed = to_rel.trim_matches('/');
                        let leaf = to_trimmed.rsplit('/').next()?;
                        if leaf.is_empty() {
                            None
                        } else {
                            Some(parent.join(leaf))
                        }
                    });
                if let (Some(src), Some(dest)) = (&src_stored_disk, &dest_stored_disk)
                    && (src.starts_with(dest) || dest.starts_with(src))
                {
                    return Err(FsError::Forbidden);
                }
            }
            // Capture the source's grants under the stored spelling
            // while it still sits there: a grant created under another
            // valid spelling of the source (the caller's capitals)
            // would miss a path match made after the rename.
            let captured_subjects = crate::access::capture_subjects_under(
                &conn,
                &self.drive_id,
                &self.inner.root,
                &stored_from_logical,
            )
            .map_err(|_| FsError::GeneralFailure)?;
            let moved = if case_only {
                // dav-server deletes the destination first, which is the very
                // entry being renamed. Drop those buffered removes so the
                // in-place rename can go ahead.
                if let Ok(mut pending) = self.pending_removes.lock() {
                    pending.retain(|r, _| !crate::access::path_contains(&to_rel, r));
                }
                Vec::new()
            } else {
                // Now that the source is known to be movable, flush the
                // destination's buffer. A move carries any unreachable
                // private folders whole: their boundary and owner travel
                // with the rename. Grants stay deferred until the rename
                // below succeeds: a refusal restores the destination and
                // must keep its shares and links intact.
                self.flush_pending_under_with_conn_deferring_revoke(&conn, &to_rel)?
            };
            if let Err(e) = if case_only {
                Ok(())
            } else {
                self.require_dest_free(&to_rel)
            } {
                self.restore_or_revoke_replaced(&conn, &moved);
                return Err(e);
            }
            let (rename_result, rename_record) =
                self.inner.rename_rel_recording(&from_rel, &to_rel);
            if let Err(e) = rename_result {
                // The flush already trashed the destination. Putting it back
                // here keeps a failed MOVE from destroying it: the rename can
                // still refuse a bad name, a private clash or a concurrent
                // change on the destination's parent. Grants were deferred
                // through the trash move, so a restored entry keeps them --
                // and a destination that cannot be restored loses them
                // instead of handing them to whatever replaced it.
                self.restore_or_revoke_replaced(&conn, &moved);
                return Err(e);
            }
            // The rename landed. The replaced destination's shares die now,
            // before the source's shares follow it to the new path. Revoke
            // by the grant ids captured before the flush moved it, not
            // under any spelling of the destination path. Both grant
            // operations share one savepoint, so neither commits alone:
            // if the source repath fails after the revocation, rolling
            // the savepoint back restores the replaced destination's
            // grants with the destination entry itself.
            // Backup ids whose manifests the grant commit below owes an
            // on-disk update. They are finished only after the outer
            // RELEASE succeeds: inside this savepoint the backup rows
            // retarget with the grants, but writing a manifest to disk
            // here would leave it naming the destination if the RELEASE
            // failed and the savepoint rolled both back.
            let mut deferred_ids: Vec<String> = Vec::new();
            let grants_result: FsResult<()> = (|| {
                conn.execute_batch("SAVEPOINT dav_move_grants")
                    .map_err(|_| FsError::GeneralFailure)?;
                let result = (|| -> FsResult<()> {
                    if !moved.is_empty() {
                        self.revoke_replaced_destination(&conn, &moved)
                            .map_err(files_to_fs)?;
                    }
                    // Repath from the completed rename's own record, not
                    // endpoints computed before the lock: a concurrent
                    // respelling of the destination parent between a
                    // precomputation and the rename would otherwise
                    // commit the grants under the old spelling while
                    // the rename records the new one. Every successful
                    // rename branch returns a record, case-only included.
                    let (_, ids) =
                        crate::access::repath_subjects_move_deferring_manifests_captured(
                            &conn,
                            &self.drive_id,
                            &rename_record.logical_from,
                            &self.drive_id,
                            &rename_record.logical_to,
                            &captured_subjects,
                        )
                        .map_err(|_| FsError::GeneralFailure)?;
                    deferred_ids = ids;
                    Ok(())
                })();
                match result {
                    Ok(()) => match conn.execute_batch("RELEASE dav_move_grants") {
                        Ok(()) => Ok(()),
                        Err(_) => {
                            let _ = conn.execute_batch(
                                "ROLLBACK TO dav_move_grants; RELEASE dav_move_grants",
                            );
                            Err(FsError::GeneralFailure)
                        }
                    },
                    Err(e) => {
                        let _ = conn
                            .execute_batch("ROLLBACK TO dav_move_grants; RELEASE dav_move_grants");
                        Err(e)
                    }
                }
            })();
            if let Err(e) = grants_result {
                // The grant commit is part of the overwrite commit:
                // succeeding here would leave the replaced entry's grants
                // active on the moved source, and refusing after the
                // revocation committed would strand the source at the
                // destination with its shares still pointing at the old
                // path. Put the source back where its shares point,
                // restore the replaced destination from Trash (its
                // grants are back with it), and refuse.
                tracing::warn!(error = ?e, "could not commit a MOVE's grants; rolling the MOVE back");
                // Undo the forward rename from its own record, in the
                // order `files::rename`'s undo uses. Re-running the
                // rename in reverse would re-decide companionship at
                // the restored name: a form moved to a non-form name
                // left its sidecar at the source, and the reverse
                // rename would refuse on that standing sidecar,
                // stranding the document at the destination.
                for (dest_companion, src_companion) in rename_record.moved_companions.iter().rev() {
                    if let Err(undo_err) = crate::files::rename_noreplace_with_checked_fallback(
                        dest_companion,
                        src_companion,
                    ) {
                        tracing::warn!(error = %undo_err, from = %dest_companion.display(), to = %src_companion.display(), "could not return a form companion after a failed MOVE grant commit");
                    }
                }
                if rename_record.private_repathed
                    && let Err(undo_err) = crate::private::repath(
                        &self.inner.root,
                        &rename_record.logical_to,
                        &rename_record.logical_from,
                    )
                {
                    tracing::warn!(error = %undo_err, "could not return a private row after a failed MOVE grant commit");
                }
                match rename_record.disk_move {
                    RenameDiskMove::Plain => {
                        match crate::files::try_rename_move(
                            &rename_record.dest_disk,
                            &rename_record.src_disk,
                        ) {
                            Ok(true) => {}
                            Ok(false) => {
                                tracing::warn!(from = %rename_record.logical_from, to = %rename_record.logical_to, "MOVE rollback is on another filesystem; the entry could not be moved back");
                            }
                            Err(move_err) => {
                                tracing::warn!(error = ?move_err, from = %rename_record.logical_from, to = %rename_record.logical_to, "could not move a renamed entry back after a failed MOVE grant commit");
                            }
                        }
                    }
                    RenameDiskMove::CaseOnly => {
                        if let Err(move_err) = crate::files::fsrules::rename_case_only(
                            &rename_record.dest_disk,
                            &rename_record.src_disk,
                        ) {
                            tracing::warn!(error = ?move_err, from = %rename_record.logical_from, to = %rename_record.logical_to, "could not move a case-renamed entry back after a failed MOVE grant commit");
                        }
                    }
                    RenameDiskMove::StayedPut => {}
                }
                self.restore_or_revoke_replaced(&conn, &moved);
                return Err(e);
            }
            // The outer RELEASE committed, so the retargeted backup rows
            // stand: only now write their manifests on disk (and stop
            // any backup the move stranded). On the rollback path above
            // the ids were dropped with the savepoint and no manifest
            // was ever touched.
            crate::backup::drive_backup::finish_moved_manifests(&conn, &deferred_ids);
        }
        self.note_landed(&from_rel);
        self.note_landed(&to_rel);
        Ok(())
    }

    /// Any failed MOVE leaves its destination walk uncommitted. Teardown
    /// cannot report an error, so it must not turn those removals into a
    /// partial DELETE after the client was told the MOVE failed.
    async fn move_guarded(&self, from: &DavPath, to: &DavPath) -> FsResult<()> {
        let result = self.move_checked(from, to).await;
        if result.is_err() {
            self.abort_removes();
        }
        result
    }

    /// The COPY itself, guarded the same way as a MOVE.
    async fn copy_checked(&self, from: &DavPath, to: &DavPath) -> FsResult<()> {
        let from_rel = Self::rel(from)?;
        let to_rel = Self::rel(to)?;
        // dav-server deletes an existing COPY destination before calling us.
        // When that destination holds the source, flushing the walk would
        // trash the source and leave nothing to copy. Refuse first, on the
        // drive's own case rules, before any buffered remove is committed.
        if paths_overlap(&from_rel, &to_rel, case_insensitive_at(&self.inner.root)) {
            self.abort_removes();
            return Err(FsError::Forbidden);
        }
        self.note_mutation();
        self.require_cap(&from_rel, CAP_VIEW)?;
        self.require_cap(&to_rel, CAP_UPLOAD)?;
        // Inside a staging recursive COPY the child builds under the
        // staging tree; authorization above stays on the destination the
        // client named. A plain file COPY builds at its destination.
        let staging_target = self.staging_redirect(&to_rel);
        // The COPY endpoint this request staged under must be the
        // destination dav-server is supplying now. A mismatch means dav.rs
        // resolved the Destination header to a different path than
        // dav-server did: installing at `to_rel` would build at the live
        // destination dav-server already cleared, outside the staging
        // tree. Refuse instead (`copy_guarded` discards the buffered
        // walk, so the original destination survives). A child of a
        // recursive COPY is exempt only while the staging redirect names
        // its staging path.
        if staging_target.is_none()
            && self
                .inner
                .copy
                .as_ref()
                .is_some_and(|(_, dst)| dst.trim_matches('/') != to_rel.trim_matches('/'))
        {
            return Err(FsError::Forbidden);
        }
        let effective_to = staging_target.unwrap_or_else(|| to_rel.clone());
        // Stage the bytes BEFORE anything moves. Do not hold the DB lock
        // while the body is copied, and never copy onto the destination
        // address itself: stage in a temp sibling first, capture the
        // destination entry's identity, and only then publish. A failed
        // stage therefore never has to restore an original that was
        // already moved to Trash -- the destination stays exactly where
        // it was, shares attached, and cleanup removes only this
        // request's own temp file. (`copy_guarded` discards the buffered
        // destination walk on the error path.)
        let staged_inner = self.staging_inner().unwrap_or_else(|| self.inner.clone());
        let mut staged = staged_inner.stage_copy(&from_rel, &effective_to)?;
        if let Err(e) = self.commit_staged_copy(&mut staged, &effective_to) {
            staged.discard();
            return Err(e);
        }
        self.note_landed(&to_rel);
        Ok(())
    }

    /// Publish a staged copy at its destination. The Trash move of the
    /// replaced destination, the no-overwrite install, the private row
    /// for a private source and the revocation of the replaced entry's
    /// grants all happen under this one DB lock, so another Luna writer
    /// cannot fill the destination between the Trash move and the
    /// install, and no failure can strand the original's shares on a
    /// concurrent replacement. The destination identity captured when
    /// staging began is rechecked before anything moves: a different
    /// entry there now (a concurrent write that landed while the bytes
    /// were staging) refuses the publish untouched. Only a destination
    /// that was actually replaced has shares to revoke; a brand-new
    /// address keeps any grants pre-created for it.
    fn commit_staged_copy(&self, staged: &mut StagedCopy, to_rel: &str) -> FsResult<()> {
        let conn = self.db.lock().map_err(|_| FsError::GeneralFailure)?;
        let to_real = to_rel.trim_matches('/');
        // Identity is rechecked inside the anchored parent when this
        // copy staged in a staging tree: the pathname identity could
        // name a replacement swapped in at the staging leaf, while
        // the handle identity is the entry this request staged over.
        let dest_identity_now = match &staged.anchored {
            Some(anchored) => self.inner.staging_entry_identity(&anchored.parent, to_real),
            None => entry_identity_at(&self.inner.root, to_rel),
        };
        if dest_identity_now != staged.dest_identity {
            return Err(FsError::Exists);
        }
        let real = crate::files::real_rel(&self.inner.root, to_real).into_owned();
        if crate::files::form_delete_staging_pending(&conn, &self.drive_id, &real, None)
            .map_err(files_to_fs)?
        {
            return Err(FsError::Forbidden);
        }
        // Keep the replaced destination's grants deferred until the
        // install below has landed, under this same lock. A refusal from
        // here on puts the old entry back with its shares.
        let moved = self.flush_pending_under_with_conn_deferring_revoke(&conn, to_rel)?;
        // The free check follows the same anchor as the identity
        // check: inside a staging tree it asks the captured parent
        // handle whether the logical destination is taken there, not
        // whether the staging pathname currently resolves somewhere.
        let dest_err = match &staged.anchored {
            Some(anchored) => {
                if self
                    .inner
                    .staging_entry_identity(&anchored.parent, to_real)
                    .is_some()
                {
                    Err(FsError::Exists)
                } else {
                    Ok(())
                }
            }
            None => self.require_dest_free(to_rel),
        };
        if let Err(e) = dest_err {
            self.restore_or_revoke_replaced(&conn, &moved);
            return Err(e);
        }
        if crate::private::item_at(&self.inner.root, to_real).is_some() {
            self.restore_or_revoke_replaced(&conn, &moved);
            return Err(FsError::Exists);
        }
        let created_row = staged.private_row.clone();
        if let Some((id, owner, path)) = &created_row
            && let Err(e) = crate::private::create_with_id(&self.inner.root, path, owner, id)
        {
            tracing::warn!(error = ?e, "could not record a copied private file");
            self.restore_or_revoke_replaced(&conn, &moved);
            return Err(FsError::GeneralFailure);
        }
        // An anchored install renames the temp file between handles
        // inside the captured staging parent: the entry installed is
        // the one staged there even if the staging pathname now
        // resolves to a replacement directory. A plain copy keeps the
        // pathname install with its fallbacks.
        let install_err: Option<FsError> = match &staged.anchored {
            Some(anchored) => {
                let temp_leaf = staged.temp.path.file_name().and_then(|name| name.to_str());
                match temp_leaf {
                    Some(temp_leaf) => match rename_at_noreplace(
                        &staged.temp.dir,
                        temp_leaf,
                        &anchored.parent,
                        &anchored.leaf,
                    ) {
                        Ok(()) => {
                            let _ = anchored.parent.sync_all();
                            None
                        }
                        Err(e) => Some(e),
                    },
                    None => Some(FsError::GeneralFailure),
                }
            }
            None => crate::files::install_temp(&staged.temp.path, &staged.dest_disk, false)
                .err()
                .map(files_to_fs),
        };
        if let Some(e) = install_err {
            // Only the row this commit created may be withdrawn, and only
            // while it still names this copy's id.
            if let Some((id, _, path)) = &created_row
                && crate::private::item_at(&self.inner.root, path)
                    .is_some_and(|item| item.id == *id)
            {
                let _ = crate::private::remove(&self.inner.root, path);
            }
            self.restore_or_revoke_replaced(&conn, &moved);
            return Err(e);
        }
        staged.installed = true;
        // Identity of the entry just installed, for the revocation
        // rollback below: only this exact entry may be removed there.
        let installed_identity = match &staged.anchored {
            Some(anchored) => entry_identity_at_in(&anchored.parent, &anchored.leaf),
            None => std::fs::symlink_metadata(&staged.dest_disk)
                .ok()
                .map(|meta| crate::files::entry_identity(&meta)),
        };
        // A private row installed inside a staging tree is tracked by id
        // with the rest, so discarding the tree removes it even after a
        // rename of the staging parent re-keyed it (see
        // `remove_staging_rows`).
        if let Some((id, _, path)) = &created_row
            && self.is_staging_rel(path)
        {
            self.track_staging_row_id(id);
        }
        if !moved.is_empty()
            && let Err(e) = self.revoke_replaced_destination(&conn, &moved)
        {
            // Revocation is part of the overwrite commit: succeeding
            // here would leave the replaced entry's grants active on
            // the installed copy. Take back exactly the entry this
            // commit installed and the private row it created, then
            // put the replaced entry back from Trash with its shares
            // deferred, and refuse.
            tracing::warn!(error = ?e, "could not revoke a replaced destination's grants after a COPY install; rolling the COPY back");
            match &staged.anchored {
                Some(anchored) => {
                    let _ = remove_tree_at_verified(
                        &anchored.parent,
                        &anchored.leaf,
                        installed_identity,
                    );
                }
                None => {
                    if let (Some(parent_path), Some(leaf)) = (
                        staged.dest_disk.parent(),
                        staged.dest_disk.file_name().and_then(|name| name.to_str()),
                    ) && let Ok(parent) = std::fs::File::open(parent_path)
                    {
                        let _ = remove_tree_at_verified(&parent, leaf, installed_identity);
                    }
                }
            }
            if let Some((id, _, path)) = &created_row
                && crate::private::item_at(&self.inner.root, path)
                    .is_some_and(|item| item.id == *id)
            {
                let _ = crate::private::remove(&self.inner.root, path);
            }
            self.restore_or_revoke_replaced(&conn, &moved);
            return Err(files_to_fs(e));
        }
        Ok(())
    }

    async fn copy_guarded(&self, from: &DavPath, to: &DavPath) -> FsResult<()> {
        let result = self.copy_checked(from, to).await;
        if result.is_err() {
            self.abort_removes();
            self.mark_copy_failed();
        }
        result
    }
}

/// Forget every cached view a landed write may have invalidated: the
/// parent's RAM listing, any cached subtree at the path itself, and the
/// indexed snapshot. On coarse-mtime filesystems (FAT32/exFAT tick in
/// ~2s chunks) the index's dir-mtime guard cannot see a write that lands
/// inside the same tick - the row must be forgotten outright, not left
/// to look fresh.
fn note_landed(
    cache: Option<&crate::drives::ram_cache::RamCache>,
    db: &crate::Db,
    drive_id: &str,
    rel: &str,
) {
    let subject = rel.to_string();
    if let Some(cache) = cache {
        let parent = subject.rsplit_once('/').map(|(p, _)| p).unwrap_or("");
        cache.invalidate_listing(drive_id, parent);
        cache.invalidate_listing_tree(drive_id, &subject);
    }
    if let Ok(conn) = db.lock() {
        crate::files::note_write(&conn, drive_id, &subject);
    }
}

/// A MOVE or COPY whose source sits inside its destination (or the other way
/// round) would have to trash the source to clear the destination. Refuse it
/// before any buffered remove is committed. On a case-insensitive drive the
/// comparison follows the drive's own rules: `/A/b` sits inside `/a` even
/// though the two spellings differ in capitals.
fn paths_overlap(a: &str, b: &str, case_insensitive: bool) -> bool {
    if case_insensitive {
        let a = crate::files::fsrules::simple_case_fold(a);
        let b = crate::files::fsrules::simple_case_fold(b);
        crate::access::path_contains(&a, &b) || crate::access::path_contains(&b, &a)
    } else {
        crate::access::path_contains(a, b) || crate::access::path_contains(b, a)
    }
}

/// The verified directory entry `validated` names, as the parent
/// identity, the entry identity, and the stored leaf name read back
/// from the verified stored path. Comparing canonical parent path
/// strings is not enough: on Linux a canonicalized spelling can keep
/// a requested case variant or a VFAT short name in an ancestor, so
/// two spellings of one parent can canonicalize to different strings
/// for the same folder. The stored leaf name also keeps two hard
/// links to one file (one parent, one inode, two names) apart.
fn verified_directory_entry_key(
    root: &Path,
    rel: &str,
    validated: &Path,
) -> Option<((u64, u64), (u64, u64), std::ffi::OsString)> {
    let stored = verified_stored_disk_path(root, rel, validated)?;
    let parent_identity = identity_of_path(stored.parent()?)?;
    let leaf_identity = identity_of_path(&stored)?;
    let leaf_name = stored.file_name()?.to_os_string();
    Some((parent_identity, leaf_identity, leaf_name))
}

/// Whether both endpoints resolve to the very entry: the safety net
/// for a same-entry MOVE whose spellings the name fold does not
/// equate (a kernel alias such as a VFAT short name). Both endpoints
/// go through `resolve_child_nofollow`, so a symlink at the leaf is
/// its own entry here, never the entry it points at. Verified
/// directory entries are compared by parent identity and stored leaf
/// name, never by canonical parent strings. When a verified stored
/// path is unavailable for either endpoint, the shared
/// `same_directory_entry` check (the same parent-identity and
/// stored-name comparison) decides instead. On a filesystem that
/// exposes generated short names, one entry in one parent under two
/// leaf spellings can only be the long name and its short alias, so
/// parent identity plus entry identity alone decide there; on every
/// other filesystem distinct hard-link names in one parent stay
/// distinct entries.
fn same_entry_endpoints(root: &Path, from_rel: &str, to_rel: &str) -> bool {
    let (Ok(src), Ok(dst)) = (
        resolve_child_nofollow(root, from_rel),
        resolve_child_nofollow(root, to_rel),
    ) else {
        return false;
    };
    let src_key = verified_directory_entry_key(root, from_rel, &src);
    let dst_key = verified_directory_entry_key(root, to_rel, &dst);
    let verified = match (&src_key, &dst_key) {
        (Some(src_key), Some(dst_key)) => Some(src_key == dst_key),
        _ => None,
    };
    if verified == Some(true) {
        return true;
    }
    if crate::files::exposes_short_name_aliases(&crate::files::fsrules::rules_at(root))
        && let (Some(src_identity), Some(dst_identity)) =
            (identity_of_path(&src), identity_of_path(&dst))
        && src_identity == dst_identity
        && let (Some(src_parent), Some(dst_parent)) = (
            src.parent().and_then(identity_of_path),
            dst.parent().and_then(identity_of_path),
        )
        && src_parent == dst_parent
    {
        return true;
    }
    if verified.is_some() {
        return false;
    }
    crate::files::same_directory_entry(&src, &dst)
}

/// Case rules of the filesystem actually holding this drive. One read per
/// request path is enough; the mount table is stable for the request.
fn case_insensitive_at(root: &Path) -> bool {
    crate::files::fsrules::rules_at(root).case_insensitive
}

/// Device and inode of the entry `rel` names right now, resolved segment
/// by segment so a differently capitalized spelling still finds it on a
/// case-insensitive drive. `None` when no entry is there.
fn entry_identity_at(root: &Path, rel: &str) -> Option<(u64, u64)> {
    let disk = crate::files::actual_disk_path(root, rel)
        .or_else(|| resolve_child_nofollow(root, rel).ok())?;
    let meta = std::fs::symlink_metadata(&disk).ok()?;
    Some(crate::files::entry_identity(&meta))
}

/// Identity of `leaf` inside the open directory `parent`, without
/// following a symlink at the leaf. `None` when no entry is there.
fn entry_identity_at_in(parent: &std::fs::File, leaf: &str) -> Option<(u64, u64)> {
    entry_details_at_in(parent, leaf).map(|details| details.identity)
}

/// The facts about `leaf` inside `parent` that `mkdir_at_open` checks
/// before and after opening a directory it just created there: its
/// identity, owner and type, taken without following a symlink at
/// the leaf.
struct EntryDetails {
    identity: (u64, u64),
    uid: u32,
    is_dir: bool,
}

fn entry_details_at_in(parent: &std::fs::File, leaf: &str) -> Option<EntryDetails> {
    use std::os::unix::io::AsRawFd;
    if leaf.is_empty() || leaf.contains('/') {
        return None;
    }
    let name = CString::new(leaf.as_bytes()).ok()?;
    let mut stat = std::mem::MaybeUninit::<libc::stat>::uninit();
    // SAFETY: `name` is a NUL-terminated single leaf name and `stat` is a
    // valid out-pointer for the duration of the call.
    let found = unsafe {
        libc::fstatat(
            parent.as_raw_fd(),
            name.as_ptr(),
            stat.as_mut_ptr(),
            libc::AT_SYMLINK_NOFOLLOW,
        )
    } == 0;
    if !found {
        return None;
    }
    // SAFETY: `fstatat` filled `stat` when it returned success above.
    let stat = unsafe { stat.assume_init() };
    Some(EntryDetails {
        identity: (stat.st_dev, stat.st_ino),
        uid: stat.st_uid,
        is_dir: stat.st_mode & libc::S_IFMT == libc::S_IFDIR,
    })
}

/// Whether an open directory handle is a private staging sandbox of
/// this process: a directory owned by our effective user with no
/// group/other permission bits, so no other writer can create, list or
/// replace entries inside it. `identity`, when given, must also match
/// the entry captured by name before the handle was opened.
fn handle_is_private_sandbox(dir: &std::fs::File, identity: Option<(u64, u64)>) -> bool {
    use std::os::unix::fs::MetadataExt;
    let Ok(meta) = dir.metadata() else {
        return false;
    };
    if !meta.is_dir() || meta.uid() != unsafe { libc::geteuid() } {
        return false;
    }
    if meta.mode() & 0o077 != 0 {
        return false;
    }
    identity.is_none_or(|expected| identity_of_handle(dir) == Some(expected))
}

/// Make the directory behind `dir` owner-only through its own handle
/// and confirm it took: `fchmod` to 0700, then the private-sandbox
/// check (directory, owned by this process, no group/other bits, and
/// the captured identity when one is given). False when the
/// filesystem cannot enforce it -- a mount that synthesizes modes
/// (exFAT/FAT) reports mount-mask modes no `fchmod` can narrow, so
/// the confirmation fails there. Callers must refuse to create or
/// seal anything inside such a directory: without verified
/// isolation another writer can replace an entry after its identity
/// check, and no later name check closes that window.
fn protect_sandbox(dir: &std::fs::File, identity: Option<(u64, u64)>) -> bool {
    chmod_dir_handle(dir, 0o700).is_ok() && handle_is_private_sandbox(dir, identity)
}

/// Whether a statfs type stores no permission bits of its own: the
/// kernel synthesizes modes from mount masks (vfat dmask=0022 in
/// `drives::mount` reports every directory as 0755 for whoever asks).
/// A pure predicate so tests can pin the magics without mounting FAT.
fn mode_synthesizing_magic(magic: u64) -> bool {
    // MSDOS_SUPER_MAGIC and EXFAT_SUPER_MAGIC from the kernel.
    magic == 0x4d44 || magic == 0x2011_b0b5
}

/// [`mode_synthesizing_magic`] for the filesystem behind an open handle.
#[cfg(target_os = "linux")]
fn fs_synthesizes_modes(dir: &std::fs::File) -> bool {
    use std::os::unix::io::AsRawFd;
    let mut buf = std::mem::MaybeUninit::<libc::statfs>::uninit();
    // SAFETY: `dir` is a live descriptor and `buf` is a valid out-pointer
    // for the duration of the call.
    if unsafe { libc::fstatfs(dir.as_raw_fd(), buf.as_mut_ptr()) } != 0 {
        return false;
    }
    // SAFETY: fstatfs filled `buf` on success.
    let buf = unsafe { buf.assume_init() };
    mode_synthesizing_magic(buf.f_type as u64)
}

#[cfg(not(target_os = "linux"))]
fn fs_synthesizes_modes(_dir: &std::fs::File) -> bool {
    false
}

/// Isolation for a staging sandbox on a filesystem that synthesizes
/// modes (FAT/exFAT). Owner-only mode bits can never verify there:
/// every directory reports the mount mask, and no chmod narrows it.
/// Mounting FAT with dmask=0077 instead would make every folder on
/// the stick owner-only while mounted, breaking normal sharing, so
/// the mount keeps its sharing masks and isolation is verified the
/// other way here. All of these must hold: the leaf is a reserved
/// Luna name carrying a fresh random id, so no Luna request can
/// address, list or replace anything inside it (every jailed and
/// grant-checked path refuses reserved names); the handle is a
/// directory owned by this process whose identity is the entry
/// captured by name at creation; and callers additionally require
/// it empty and run every operation inside through the handle with
/// identity checks and an atomic no-replace rename out. A writer
/// outside Luna with write access to the mount could still tamper,
/// but it could equally write the shared folder beside the sandbox
/// directly; what this boundary holds is other Luna writers, which
/// is the boundary Luna itself enforces. That claim depends on path
/// resolution refusing every spelling that reaches the leaf: VFAT
/// also answers to the generated 8.3 short name for a long reserved
/// leaf, so reserved checks run on the resolved stored name (see
/// `files::rel_resolves_to_internal_temp`, applied in
/// `JailedFs::reserved_blocked`), not the requested spelling. The
/// leaf check below is the requested name only; without the
/// resolution-side rejection the fallback would leave the sandbox
/// addressable through its alias and must not be relied on.
fn mode_synthesized_isolation(
    dir: &std::fs::File,
    identity: Option<(u64, u64)>,
    leaf: &str,
) -> bool {
    let Some(expected) = identity else {
        return false;
    };
    if !is_reserved(leaf) || !fs_synthesizes_modes(dir) {
        return false;
    }
    use std::os::unix::fs::MetadataExt;
    let Ok(meta) = dir.metadata() else {
        return false;
    };
    meta.is_dir()
        && meta.uid() == unsafe { libc::geteuid() }
        && identity_of_handle(dir) == Some(expected)
}

/// [`protect_sandbox`] or [`mode_synthesized_isolation`]: the verified
/// isolation a staging sandbox or holder needs before anything is
/// created or sealed inside it. `leaf` is the sandbox or holder name
/// inside its parent, which the fallback requires to be reserved.
fn staging_isolation_verified(
    dir: &std::fs::File,
    identity: Option<(u64, u64)>,
    leaf: &str,
) -> bool {
    protect_sandbox(dir, identity) || mode_synthesized_isolation(dir, identity, leaf)
}

/// Identity of the entry an open directory handle names, from `fstat`
/// on the handle itself -- never by looking a leaf up by name, so a
/// replacement swapped in at the leaf after the handle was opened
/// cannot be recorded as the handled entry.
fn identity_of_handle(dir: &std::fs::File) -> Option<(u64, u64)> {
    dir.metadata()
        .ok()
        .map(|meta| crate::files::entry_identity(&meta))
}

/// Identity of a folder COPY's staging root, from the open handle on
/// the directory this request created.
fn staging_root_identity(backup: &DirCopyBackup) -> Option<(u64, u64)> {
    identity_of_handle(&backup.staging_root)
}

/// Delete the private row with `id`, at whatever path it holds when the
/// delete runs. Deleting by id (in one transaction, under the registry
/// lock -- see `private::remove_by_ids`) means a rename re-keying the
/// row never strands it at its new path, and no whole-registry scan is
/// needed to find it. Kept for the single-row tests; production cleanup
/// passes every tracked id to `remove_by_ids` at once.
#[cfg(test)]
fn remove_private_row_by_id(root: &Path, id: &str) {
    let _ = crate::private::remove_by_id(root, id);
}

/// Whether `a` and `b` are the very same stored entry: canonicalized
/// parents equal, leaf names equal, and `symlink_metadata` identities
/// equal. Unlike [`disk_paths_equal`], a symlink at either leaf is its
/// own entry here, never the entry it points at, so a symlink standing
/// in another folder under the same leaf name does not pass.
fn same_stored_entry(a: &Path, b: &Path) -> bool {
    let (Some(a_leaf), Some(b_leaf)) = (a.file_name(), b.file_name()) else {
        return false;
    };
    if a_leaf != b_leaf {
        return false;
    }
    let (Some(a_parent), Some(b_parent)) = (a.parent(), b.parent()) else {
        return false;
    };
    let (Ok(a_parent), Ok(b_parent)) = (a_parent.canonicalize(), b_parent.canonicalize()) else {
        return false;
    };
    if a_parent != b_parent {
        return false;
    }
    match (std::fs::symlink_metadata(a), std::fs::symlink_metadata(b)) {
        (Ok(a_meta), Ok(b_meta)) => {
            crate::files::entry_identity(&a_meta) == crate::files::entry_identity(&b_meta)
        }
        _ => false,
    }
}

/// The stored path of the entry at the already-validated `validated`
/// path under `root`, found by identity component by component: from
/// the canonical drive root, each component of the validated path
/// relative to the root is looked up in the current directory's
/// listing by `symlink_metadata` identity (the candidate is the
/// current directory joined with the component; the kernel resolves
/// an alias spelling to the entry, and the listing entry with the
/// matching identity carries the stored name). Canonicalizing only
/// the parent is not enough: on Linux it can preserve a
/// kernel-accepted alias spelling (such as a VFAT short name) in an
/// ancestor, leaving private descendants keyed under the old path.
/// Any failed step gives `None` (callers keep their fallbacks). A
/// symlink component before the leaf whose target sits in the same
/// listing under its stored name resolves to that stored name; the
/// final component is never followed.
fn stored_entry_for_resolved(root: &Path, validated: &Path) -> Option<PathBuf> {
    crate::files::stored_disk_path_for_validated(root, validated)
}

/// Identity of the entry at `path` itself, without following a symlink.
fn identity_of_path(path: &Path) -> Option<(u64, u64)> {
    std::fs::symlink_metadata(path)
        .ok()
        .map(|meta| crate::files::entry_identity(&meta))
}

/// The stored disk path of the entry `rel` names, verified against the
/// already-validated `validated` path: the listing lookup
/// (`actual_disk_path`) may pick a different entry when a plain entry and
/// a private item share a logical name in one folder, or miss a kernel
/// alias entirely, so its result is used only when its identity matches
/// the validated entry's. Otherwise the stored entry is found by
/// identity from `validated` itself.
fn verified_stored_disk_path(root: &Path, rel: &str, validated: &Path) -> Option<PathBuf> {
    let expected = identity_of_path(validated);
    if let Some(candidate) = crate::files::actual_disk_path(root, rel)
        && expected.is_some()
        && identity_of_path(&candidate) == expected
    {
        return Some(candidate);
    }
    stored_entry_for_resolved(root, validated)
}

/// The logical path of a stored disk path under the drive root: each disk
/// segment is mapped back through the private item sitting at that disk
/// name in the logical parent so far, or kept as itself when no private
/// item owns it. Segments keep their stored spelling, so a kernel alias
/// (a VFAT short name, a non-ASCII case variant) that no listing shows
/// still translates to the spelling private rows and shares key on.
fn logical_path_for_stored_disk(root: &Path, stored: &Path) -> Option<String> {
    crate::files::logical_rel_for_stored_disk(root, stored)
}

/// The stored disk path of the destination parent folder: identity-verified
/// against `resolve_child_nofollow` on the parent when it exists, else
/// resolved by identity from the destination parent that
/// `resolve_for_create_nofollow` produced. The drive root itself when the
/// destination sits at the top level.
fn stored_dest_parent_disk(root: &Path, to_real: &str, resolved_dest: &Path) -> Option<PathBuf> {
    let to_real = to_real.trim_matches('/');
    let parent = match to_real.rsplit_once('/') {
        Some((parent, _)) if !parent.is_empty() => parent,
        _ => return root.canonicalize().ok(),
    };
    let validated = resolve_child_nofollow(root, parent)
        .ok()
        .or_else(|| resolved_dest.parent().map(Path::to_path_buf))?;
    verified_stored_disk_path(root, parent, &validated)
}

/// Logical destination path from its stored parent folder: the parent's
/// logical spelling plus the requested leaf name.
fn logical_dest_from_parent_disk(
    root: &Path,
    to_real: &str,
    stored_parent: &Path,
) -> Option<String> {
    let to_real = to_real.trim_matches('/');
    let leaf = to_real.rsplit('/').next()?;
    if leaf.is_empty() {
        return None;
    }
    let logical_parent = logical_path_for_stored_disk(root, stored_parent)?;
    if logical_parent.is_empty() {
        Some(leaf.to_string())
    } else {
        Some(format!("{logical_parent}/{leaf}"))
    }
}

/// Do two paths name the same entry (or not exist in the same way)?
fn disk_paths_equal(a: &Path, b: &Path) -> bool {
    if a == b {
        return true;
    }
    match (a.canonicalize(), b.canonicalize()) {
        (Ok(x), Ok(y)) => x == y,
        _ => false,
    }
}

impl Drop for GrantFs {
    /// Flush buffered removes shallowest-first: an ancestor's trash move
    /// carries its still-pending descendants with it, so the requested
    /// DELETE lands as one trash entry instead of per-child litter.
    /// `GrantFs` is built per request, so this runs at request teardown.
    fn drop(&mut self) {
        // Only the last handle on this request's shared state settles:
        // earlier clones dropping (handler config, stream producer) must
        // not publish a staging tree the response body is still building,
        // nor flush buffered deletes under a live operation.
        if Arc::strong_count(&self.handles) > 1 {
            return;
        }
        // A folder COPY's staging tree settles here, before any
        // buffered-remove handling: the whole recursive copy is known by
        // teardown, so publish it (revoking the replaced folder's
        // shares) or discard the staging tree and leave the original
        // folder exactly as it was (see `settle_dir_copy_backup`).
        if self.settle_dir_copy_backup() {
            return;
        }
        // A refused DELETE was already reported to the caller through
        // `buffer_remove`; teardown must not partially delete its subtree.
        if self
            .delete_aborted
            .lock()
            .map(|guard| *guard)
            .unwrap_or(false)
        {
            return;
        }
        // Buffered removes during a MOVE/COPY are a destination walk, not a
        // DELETE. They are committed by `rename`/`copy` once the operation is
        // known to succeed; if it never gets there, teardown discards them.
        if matches!(self.method.as_deref(), Some("MOVE") | Some("COPY")) {
            return;
        }
        let mut rels: Vec<(String, Option<(u64, u64)>)> = {
            let Ok(mut pending) = self.pending_removes.lock() else {
                return;
            };
            std::mem::take(&mut *pending).into_iter().collect()
        };
        rels.sort_by_key(|(r, _)| r.matches('/').count());
        // Re-check the whole buffered tree before trashing any of it. A form
        // can be staged after the last call of a single-file DELETE; without
        // this the teardown would refuse the staged path and still trash its
        // siblings, reporting success over a half-finished DELETE.
        let staging_conflict = match self.db.lock() {
            Ok(conn) => rels.iter().any(|(rel, _)| {
                let real = crate::files::real_rel(&self.inner.root, rel);
                crate::files::form_delete_staging_pending(&conn, &self.drive_id, &real, None)
                    .unwrap_or(true)
            }),
            Err(_) => true,
        };
        if staging_conflict {
            return;
        }
        // Same identity revalidation as an in-request flush: an entry
        // replaced after it was buffered is not this request's to trash.
        if rels
            .iter()
            .any(|(rel, identity)| entry_identity_at(&self.inner.root, rel) != *identity)
        {
            return;
        }
        let mut trashed: Vec<String> = Vec::new();
        for (rel, _identity) in rels {
            if trashed
                .iter()
                .any(|done| crate::access::path_contains(done, &rel))
            {
                continue;
            }
            if let Err(e) = self.delete_to_trash(&rel) {
                tracing::warn!(error = ?e, %rel, "could not trash a buffered WebDAV delete");
                // Never leave a partial tree: whatever the reason, the rest
                // of this batch must not land after a failure.
                return;
            } else {
                trashed.push(rel);
            }
        }
    }
}

/// How a directory child may appear in a listing (see
/// [`GrantFs::child_visibility`]).
enum Visibility {
    /// Outside every grant and not on the way to one.
    Hidden,
    /// Ancestor of a deeper grant: listed so the tree is reachable, but
    /// metadata is masked (see [`WaypointMeta`]).
    Waypoint,
    /// Caller holds CAP_VIEW on it.
    Full,
}

/// Refuse a name the drive's format can't hold (DAV has no message channel,
/// so the client sees a plain "forbidden" instead of a raw OS error).
fn check_dav_name(root: &Path, rel: &str) -> FsResult<()> {
    let leaf = rel.trim_matches('/').rsplit('/').next().unwrap_or("");
    crate::files::fsrules::rules_at(root)
        .check_name(leaf)
        .map_err(|_| FsError::Forbidden)
}

fn io_to_fs(e: std::io::Error) -> FsError {
    match e.kind() {
        std::io::ErrorKind::NotFound => FsError::NotFound,
        std::io::ErrorKind::PermissionDenied => FsError::Forbidden,
        std::io::ErrorKind::AlreadyExists => FsError::Exists,
        // A staged form refuses a commit with the same "try again" conflict
        // the API maps to 409; DAV's nearest answer is the refusal below.
        std::io::ErrorKind::ResourceBusy => FsError::Forbidden,
        _ if e.raw_os_error() == Some(libc::ELOOP) => FsError::Forbidden,
        _ => FsError::GeneralFailure,
    }
}

#[derive(Debug, Clone)]
struct Meta(std::fs::Metadata);

impl DavMetaData for Meta {
    fn len(&self) -> u64 {
        self.0.len()
    }
    fn modified(&self) -> FsResult<SystemTime> {
        self.0.modified().map_err(io_to_fs)
    }
    fn is_dir(&self) -> bool {
        self.0.is_dir()
    }
    fn is_file(&self) -> bool {
        self.0.is_file()
    }
    fn is_symlink(&self) -> bool {
        self.0.file_type().is_symlink()
    }
}

/// Metadata for a traversal-only waypoint ancestor: keeps the real node type
/// (dir/file/symlink) but masks size and timestamps. Real metadata on
/// folders the caller cannot view would leak the activity inside them —
/// mtimes and sizes changing is an oracle for other people's writes.
#[derive(Debug, Clone)]
struct WaypointMeta(Box<dyn DavMetaData>);

impl DavMetaData for WaypointMeta {
    fn len(&self) -> u64 {
        0
    }
    fn modified(&self) -> FsResult<SystemTime> {
        Ok(SystemTime::UNIX_EPOCH)
    }
    fn is_dir(&self) -> bool {
        self.0.is_dir()
    }
    fn is_file(&self) -> bool {
        self.0.is_file()
    }
    fn is_symlink(&self) -> bool {
        self.0.is_symlink()
    }
}

/// A directory entry whose metadata answers through [`WaypointMeta`].
struct WaypointEntry(Box<dyn DavDirEntry>);

impl DavDirEntry for WaypointEntry {
    fn name(&self) -> Vec<u8> {
        self.0.name()
    }
    fn metadata(&'_ self) -> FsFuture<'_, Box<dyn DavMetaData>> {
        Box::pin(async move {
            let meta = self.0.metadata().await?;
            Ok(Box::new(WaypointMeta(meta)) as Box<dyn DavMetaData>)
        })
    }
}

#[derive(Debug)]
struct File {
    file: std::fs::File,
    /// Written to a filesystem with no journal: `flush` also syncs to disk.
    durable: bool,
}

impl DavFile for File {
    fn metadata(&'_ mut self) -> FsFuture<'_, Box<dyn DavMetaData>> {
        Box::pin(async move {
            let meta = self.file.metadata().map_err(io_to_fs)?;
            Ok(Box::new(Meta(meta)) as Box<dyn DavMetaData>)
        })
    }
    fn write_buf(&'_ mut self, mut buf: Box<dyn Buf + Send>) -> FsFuture<'_, ()> {
        Box::pin(async move {
            while buf.has_remaining() {
                let n = self.file.write(buf.chunk()).map_err(io_to_fs)?;
                buf.advance(n);
            }
            Ok(())
        })
    }
    fn write_bytes(&'_ mut self, buf: Bytes) -> FsFuture<'_, ()> {
        Box::pin(async move {
            self.file.write_all(&buf).map_err(io_to_fs)?;
            Ok(())
        })
    }
    fn read_bytes(&'_ mut self, count: usize) -> FsFuture<'_, Bytes> {
        Box::pin(async move {
            let mut buf = vec![0u8; count];
            let n = self.file.read(&mut buf).map_err(io_to_fs)?;
            buf.truncate(n);
            Ok(Bytes::from(buf))
        })
    }
    fn seek(&'_ mut self, pos: SeekFrom) -> FsFuture<'_, u64> {
        Box::pin(async move { self.file.seek(pos).map_err(io_to_fs) })
    }
    fn flush(&'_ mut self) -> FsFuture<'_, ()> {
        Box::pin(async move {
            self.file.flush().map_err(io_to_fs)?;
            if self.durable {
                self.file.sync_all().map_err(io_to_fs)?;
            }
            Ok(())
        })
    }
}

/// Identity of the destination when a streamed body was seeded. Device and
/// inode change when another write installs its own temp file, so comparing
/// this at commit time catches a concurrent ranged write that would otherwise
/// be replaced wholesale with a temp seeded from stale bytes.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct DestVersion {
    dev: u64,
    ino: u64,
    size: u64,
    mtime: (i64, i64),
    ctime: (i64, i64),
}

fn dest_version(path: &Path) -> FsResult<Option<DestVersion>> {
    use std::os::unix::fs::MetadataExt;
    match std::fs::symlink_metadata(path) {
        Ok(meta) => Ok(Some(DestVersion {
            dev: meta.dev(),
            ino: meta.ino(),
            size: meta.len(),
            mtime: (meta.mtime(), meta.mtime_nsec()),
            ctime: (meta.ctime(), meta.ctime_nsec()),
        })),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(io_to_fs(e)),
    }
}

/// A staged temp file and an open handle to the folder holding it. Unlinking
/// through the handle keeps cleanup working when a folder MOVE renames the
/// parent after the temp was created: the original absolute path no longer
/// names the file, but the directory entry it opened still does.
#[derive(Clone, Debug)]
struct TempFile {
    path: PathBuf,
    dir: Arc<std::fs::File>,
}

impl TempFile {
    fn new(path: PathBuf, dir: Arc<std::fs::File>) -> Self {
        Self { path, dir }
    }

    fn remove(&self) {
        use std::os::unix::ffi::OsStrExt;
        use std::os::unix::io::AsRawFd;
        let Some(name) = self.path.file_name() else {
            return;
        };
        if let Ok(name) = CString::new(name.as_bytes())
            && unsafe { libc::unlinkat(self.dir.as_raw_fd(), name.as_ptr(), 0) } == 0
        {
            return;
        }
        // An anchored staging temp stores only its leaf name (its
        // directory is reached through the handle above), so a
        // by-path fallback would unlink relative to the process
        // working directory instead. Absolute paths keep it.
        if self.path.is_absolute() {
            let _ = std::fs::remove_file(&self.path);
        }
    }
}

/// Open the directory that will hold a staged upload before its name is
/// created. Creating the file through this handle (rather than by absolute
/// path) closes the window where a folder MOVE between the two steps leaves
/// the temp at a path that no longer names its parent.
fn open_temp_dir(parent: &Path) -> FsResult<std::fs::File> {
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::io::FromRawFd;
    let name = CString::new(parent.as_os_str().as_bytes()).map_err(|_| FsError::GeneralFailure)?;
    let fd = unsafe {
        libc::open(
            name.as_ptr(),
            libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
        )
    };
    if fd < 0 {
        return Err(io_to_fs(std::io::Error::last_os_error()));
    }
    Ok(unsafe { std::fs::File::from_raw_fd(fd) })
}

/// Create `name` inside `dir`, no-follow and no-replace, with the same mode a
/// normal `create_new` open gives a temp file.
fn create_temp_at(dir: &std::fs::File, name: &str) -> FsResult<std::fs::File> {
    use std::os::unix::io::{AsRawFd, FromRawFd};
    let leaf = CString::new(name.as_bytes()).map_err(|_| FsError::GeneralFailure)?;
    let fd = unsafe {
        libc::openat(
            dir.as_raw_fd(),
            leaf.as_ptr(),
            libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL | libc::O_NOFOLLOW | libc::O_CLOEXEC,
            0o666,
        )
    };
    if fd < 0 {
        return Err(io_to_fs(std::io::Error::last_os_error()));
    }
    Ok(unsafe { std::fs::File::from_raw_fd(fd) })
}

/// Create the directory `name` inside `dir` through its open handle, with
/// the mode a normal `create_dir` gives it. Creating by handle rather
/// than by absolute path keeps the new directory in the folder the
/// handle names even when that folder's path is replaced in between.
fn mkdir_at(dir: &std::fs::File, name: &str) -> FsResult<()> {
    mkdir_at_mode(dir, name, 0o777)
}

/// [`mkdir_at`] with an explicit mode, for the owner-only staging sandbox
/// `mkdir_at_open` creates its directories inside: that sandbox must not
/// be writable (or even listed) by any other writer, so its entries
/// cannot be replaced while a directory is being created there.
fn mkdir_at_mode(dir: &std::fs::File, name: &str, mode: u32) -> FsResult<()> {
    use std::os::unix::io::AsRawFd;
    if name.is_empty() || name.contains('/') {
        return Err(FsError::GeneralFailure);
    }
    let leaf = CString::new(name.as_bytes()).map_err(|_| FsError::GeneralFailure)?;
    // SAFETY: `dir` is a live directory descriptor for the call and
    // `leaf` is a NUL-terminated single leaf name.
    let rc = unsafe { libc::mkdirat(dir.as_raw_fd(), leaf.as_ptr(), mode as libc::mode_t) };
    if rc != 0 {
        return Err(io_to_fs(std::io::Error::last_os_error()));
    }
    Ok(())
}

/// Set `mode` on the directory behind an open handle, through the
/// handle itself (`fchmod`): no path lookup, so the change lands on the
/// exact entry this request opened even if its leaf was swapped since.
fn chmod_dir_handle(dir: &std::fs::File, mode: u32) -> FsResult<()> {
    use std::os::unix::io::AsRawFd;
    // SAFETY: `dir` is a live directory descriptor for the call.
    let rc = unsafe { libc::fchmod(dir.as_raw_fd(), mode as libc::mode_t) };
    if rc != 0 {
        return Err(io_to_fs(std::io::Error::last_os_error()));
    }
    Ok(())
}

/// Open the entry `name` inside `dir` through the parent handle,
/// without following a symlink at the leaf, for metadata: on Linux
/// `O_PATH` keeps even a symlink itself stat-able through the handle.
fn open_entry_at(dir: &std::fs::File, name: &str) -> FsResult<std::fs::File> {
    use std::os::unix::io::{AsRawFd, FromRawFd};
    if name.is_empty() || name.contains('/') {
        return Err(FsError::GeneralFailure);
    }
    let leaf = CString::new(name.as_bytes()).map_err(|_| FsError::GeneralFailure)?;
    let mut flags = libc::O_NOFOLLOW | libc::O_CLOEXEC;
    #[cfg(target_os = "linux")]
    {
        flags |= libc::O_PATH;
    }
    // SAFETY: `dir` is a live directory descriptor for the call and
    // `leaf` is a NUL-terminated single leaf name.
    let fd = unsafe { libc::openat(dir.as_raw_fd(), leaf.as_ptr(), flags) };
    if fd < 0 {
        return Err(io_to_fs(std::io::Error::last_os_error()));
    }
    // SAFETY: `fd` is a newly opened descriptor owned here.
    Ok(unsafe { std::fs::File::from_raw_fd(fd) })
}

/// Open the directory `name` inside `dir` through the parent handle,
/// without following a symlink at the leaf.
fn open_dir_at(dir: &std::fs::File, name: &str) -> FsResult<std::fs::File> {
    use std::os::unix::io::{AsRawFd, FromRawFd};
    if name.is_empty() || name.contains('/') {
        return Err(FsError::GeneralFailure);
    }
    let leaf = CString::new(name.as_bytes()).map_err(|_| FsError::GeneralFailure)?;
    // SAFETY: `dir` is a live directory descriptor for the call and
    // `leaf` is a NUL-terminated single leaf name.
    let fd = unsafe {
        libc::openat(
            dir.as_raw_fd(),
            leaf.as_ptr(),
            libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
        )
    };
    if fd < 0 {
        return Err(io_to_fs(std::io::Error::last_os_error()));
    }
    // SAFETY: `fd` is a newly opened directory descriptor owned here.
    Ok(unsafe { std::fs::File::from_raw_fd(fd) })
}

/// Rename `src_leaf` inside `src_dir` onto `dst_leaf` inside
/// `dst_dir` through both open handles, never overwriting an entry
/// already at the destination. Only an atomic
/// `renameat2(RENAME_NOREPLACE)` is acceptable here: publication and
/// rollback renames move a verified staging tree, and a checked plain
/// `renameat` fallback would silently overwrite an empty destination
/// directory created between the check and the rename. A mount that
/// rejects the atomic move (EINVAL/ENOSYS/EOPNOTSUPP) therefore fails
/// closed instead of falling back.
fn rename_at_noreplace(
    src_dir: &std::fs::File,
    src_leaf: &str,
    dst_dir: &std::fs::File,
    dst_leaf: &str,
) -> FsResult<()> {
    rename_at_noreplace_with(src_dir, src_leaf, dst_dir, dst_leaf, renameat2_noreplace)
}

fn rename_at_noreplace_with<F>(
    src_dir: &std::fs::File,
    src_leaf: &str,
    dst_dir: &std::fs::File,
    dst_leaf: &str,
    attempt: F,
) -> FsResult<()>
where
    F: Fn(&std::fs::File, &str, &std::fs::File, &str) -> FsResult<()>,
{
    if src_leaf.is_empty()
        || src_leaf.contains('/')
        || dst_leaf.is_empty()
        || dst_leaf.contains('/')
    {
        return Err(FsError::GeneralFailure);
    }
    attempt(src_dir, src_leaf, dst_dir, dst_leaf)
}

/// The one atomic no-overwrite rename between two directory handles.
/// Every failure -- a taken destination included, and a mount that
/// cannot do `RENAME_NOREPLACE` at all -- is the answer: there is no
/// checked fallback, because the gap between a check and a plain
/// rename is exactly where a concurrent writer's entry would be
/// silently overwritten.
#[cfg(target_os = "linux")]
fn renameat2_noreplace(
    src_dir: &std::fs::File,
    src_leaf: &str,
    dst_dir: &std::fs::File,
    dst_leaf: &str,
) -> FsResult<()> {
    use std::os::unix::io::AsRawFd;
    let src = CString::new(src_leaf.as_bytes()).map_err(|_| FsError::GeneralFailure)?;
    let dst = CString::new(dst_leaf.as_bytes()).map_err(|_| FsError::GeneralFailure)?;
    // SAFETY: both leaves are NUL-terminated single names and both
    // descriptors are live directory descriptors for the call.
    let rc = unsafe {
        libc::syscall(
            libc::SYS_renameat2,
            src_dir.as_raw_fd(),
            src.as_ptr(),
            dst_dir.as_raw_fd(),
            dst.as_ptr(),
            libc::RENAME_NOREPLACE,
        )
    };
    if rc == 0 {
        return Ok(());
    }
    Err(io_to_fs(std::io::Error::last_os_error()))
}

/// Without `renameat2` there is no atomic no-overwrite directory
/// rename between handles, so publication and rollback fail closed.
#[cfg(not(target_os = "linux"))]
fn renameat2_noreplace(
    _src_dir: &std::fs::File,
    _src_leaf: &str,
    _dst_dir: &std::fs::File,
    _dst_leaf: &str,
) -> FsResult<()> {
    Err(FsError::GeneralFailure)
}

/// Remove `leaf` inside `parent` with `rmdir`, for a leaf this request
/// created moments ago and knows to be empty. Used only on partial
/// creation paths, where unwinding must not need a new descriptor
/// (the failure being unwound may be `EMFILE`).
fn remove_created_empty_dir(parent: &std::fs::File, leaf: &str) -> bool {
    use std::os::unix::io::AsRawFd;
    if leaf.is_empty() || leaf.contains('/') {
        return false;
    }
    let Ok(name) = CString::new(leaf.as_bytes()) else {
        return false;
    };
    // SAFETY: `name` is a NUL-terminated single leaf name inside a
    // live directory descriptor.
    (unsafe { libc::unlinkat(parent.as_raw_fd(), name.as_ptr(), libc::AT_REMOVEDIR) }) == 0
}

/// Remove the empty directory `leaf` inside `parent`, but only when
/// it is still the exact entry `expected` identifies. A missing
/// captured identity (`None`) never removes anything.
fn remove_empty_dir_at_verified(
    parent: &std::fs::File,
    leaf: &str,
    expected: Option<(u64, u64)>,
) -> bool {
    let Some(expected) = expected else {
        return false;
    };
    if entry_identity_at_in(parent, leaf) != Some(expected) {
        return false;
    }
    remove_created_empty_dir(parent, leaf)
}

/// Whether the directory behind `dir` holds no entry besides `.` and
/// `..`, read through a duplicate of the handle. `None` when the
/// directory stream could not be opened at all.
fn dir_is_empty_checked(dir: &std::fs::File) -> Option<bool> {
    use std::os::unix::io::AsRawFd;
    // SAFETY: `dup` returns a second descriptor for the same directory;
    // `fdopendir` below takes ownership of that duplicate only.
    let dup_fd = unsafe { libc::dup(dir.as_raw_fd()) };
    if dup_fd < 0 {
        return None;
    }
    // SAFETY: `fdopendir` takes ownership of `dup_fd`; `closedir`
    // below releases it. The `dir` handle stays open throughout.
    let dirp = unsafe { libc::fdopendir(dup_fd) };
    if dirp.is_null() {
        // SAFETY: `dup_fd` is still ours when `fdopendir` fails.
        unsafe { libc::close(dup_fd) };
        return None;
    }
    let mut empty = true;
    loop {
        // SAFETY: `dirp` is a live directory stream until closed.
        let ent = unsafe { libc::readdir(dirp) };
        if ent.is_null() {
            break;
        }
        // SAFETY: the entry belongs to the stream and stays valid
        // until the next `readdir` or `closedir`; its name bytes are
        // copied out here.
        let child = unsafe { std::ffi::CStr::from_ptr((*ent).d_name.as_ptr()) };
        let bytes = child.to_bytes();
        if bytes == b"." || bytes == b".." {
            continue;
        }
        empty = false;
        break;
    }
    unsafe { libc::closedir(dirp) };
    Some(empty)
}

/// Create the directory `name` inside `dir` and open it, in one step, so
/// the caller holds a handle on the directory this request created and
/// can take its identity from that handle (`fstat`) instead of looking
/// the leaf up by name afterwards.
///
/// The create and the open do not happen at the leaf in `dir`: a
/// directory replaced in the gap between a `mkdirat` and a separate
/// `openat` there would have its replacement captured by the open --
/// and later published or recursively deleted as if it were ours.
/// Instead the directory is created and opened inside a fresh staging
/// sandbox in `dir`, then renamed out to `name` with one atomic
/// no-overwrite rename between the handles. The sandbox leaf carries
/// a fresh random id under the same Luna namespace as `name`, so it
/// is hidden from listings and refused by path, and the sandbox
/// itself is protected: created owner-only (mode 0700, then
/// `fchmod` to 0700 through its handle and confirmed owner-only),
/// captured only when the handle is the entry just statted by name
/// -- same identity, a directory owned by this process. A sandbox
/// whose isolation cannot be verified either way is refused
/// outright: without verified isolation another writer could
/// replace the child after its identity check, and the no-overwrite
/// rename out of the sandbox protects only the destination name,
/// never the source. On a mode-synthesizing mount (FAT/exFAT, where
/// every directory reports the mount mask and no `fchmod` narrows
/// it) verified isolation is the reserved random leaf plus this
/// handle (see `mode_synthesized_isolation`); the mount-wide mask
/// stays at its sharing value instead of turning every folder on
/// the stick owner-only. A replacement swapped into the sandbox
/// leaf in the mkdir-to-open gap is likewise refused, not trusted,
/// and once captured and verified no other Luna writer can create,
/// list or replace entries inside the sandbox, so the directory
/// created there (likewise identity-checked across its own open)
/// cannot be replaced while it is being created. The handle
/// returned is the one opened inside the sandbox, so its identity
/// is this request's
/// own entry wherever the rename then puts it.
///
/// Every partial failure unwinds what was created, each removal
/// verified against the identity captured for that entry: if an open
/// fails (for example `EMFILE`), the empty directory is removed
/// through the sandbox handle before returning, and the sandbox
/// itself is removed through `dir`, so a failed call leaves nothing
/// of this request on disk (a foreign replacement at a leaf is
/// preserved, never removed as if it were ours).
fn mkdir_at_open(dir: &std::fs::File, name: &str) -> FsResult<std::fs::File> {
    mkdir_at_open_with(dir, name, open_dir_at)
}

fn mkdir_at_open_with<F>(dir: &std::fs::File, name: &str, open: F) -> FsResult<std::fs::File>
where
    F: Fn(&std::fs::File, &str) -> FsResult<std::fs::File>,
{
    mkdir_at_open_checked(dir, name, open, protect_sandbox, dir_is_empty_checked)
}

/// [`mkdir_at_open_with`] with the owner-only protection step and
/// the emptiness check as stand-ins, so tests can force the two
/// failures a real run cannot stage on demand: a filesystem that
/// cannot verify owner-only isolation, and an emptiness check that
/// cannot dup its handle because the staged child's open consumed
/// the last descriptor (`EMFILE`).
fn mkdir_at_open_checked<F, P, E>(
    dir: &std::fs::File,
    name: &str,
    open: F,
    protect: P,
    is_empty: E,
) -> FsResult<std::fs::File>
where
    F: Fn(&std::fs::File, &str) -> FsResult<std::fs::File>,
    P: Fn(&std::fs::File, Option<(u64, u64)>) -> bool,
    E: Fn(&std::fs::File) -> Option<bool>,
{
    if name.is_empty() || name.contains('/') {
        return Err(FsError::GeneralFailure);
    }
    let sandbox_leaf = format!("{name}-hold.{}", crate::private::new_id());
    if sandbox_leaf.len() > 255 {
        return Err(FsError::GeneralFailure);
    }
    mkdir_at_mode(dir, &sandbox_leaf, 0o700)?;
    // Capture the sandbox entry by name immediately, before opening
    // it: the handle is trusted only when `fstat` on it still names
    // this exact entry, so a replacement swapped in during the
    // mkdir-to-open gap is refused instead of built inside. The
    // owned-by-this-process check on the captured entry likewise
    // refuses a replacement by another writer in the sliver before
    // this stat.
    let sandbox_details = entry_details_at_in(dir, &sandbox_leaf);
    let sandbox = match open(dir, &sandbox_leaf) {
        Ok(sandbox) => sandbox,
        Err(e) => {
            if let Some(details) = &sandbox_details {
                let _ = remove_empty_dir_at_verified(dir, &sandbox_leaf, Some(details.identity));
            }
            return Err(e);
        }
    };
    let sandbox_identity = sandbox_details.as_ref().map(|details| details.identity);
    // The captured handle must be the entry statted above (identity),
    // a directory, and owned by this process (uid): a replacement by
    // another writer in the mkdir-to-open gap fails one of these,
    // while our own sandbox passes all of them. Owner-only isolation
    // is the separate, fail-closed check below.
    let captured_ours = sandbox_identity.is_some()
        && identity_of_handle(&sandbox) == sandbox_identity
        && sandbox_details
            .as_ref()
            .is_some_and(|details| details.is_dir && details.uid == unsafe { libc::geteuid() });
    if !captured_ours {
        tracing::warn!(sandbox = %sandbox_leaf, "a fresh staging sandbox was replaced in the mkdir-to-open gap; refusing to create inside it");
        if let Some(expected) = sandbox_identity {
            let _ = remove_empty_dir_at_verified(dir, &sandbox_leaf, Some(expected));
        }
        return Err(FsError::GeneralFailure);
    }
    // Put the sandbox owner-only through its own handle before the
    // first entry is created inside it, and confirm that took. This
    // verified isolation is what stops other writers reaching inside
    // the sandbox at all. Where owner-only bits cannot verify -- a
    // POSIX mount that leaves the sandbox writable by another writer
    // fails closed below -- a mode-synthesizing mount (FAT/exFAT,
    // where every directory reports the mount mask) is verified by
    // name and handle instead (see `mode_synthesized_isolation`):
    // the reserved random leaf is unaddressable by any Luna request,
    // and every step below stays inside this handle. Without either
    // verification a writer could replace the child after its
    // identity check, and the no-overwrite rename out of the sandbox
    // protects only the destination name while leaving the source
    // unchecked -- so fail closed: remove the still-empty sandbox
    // and refuse to create inside it, rather than proceeding on the
    // identity checks alone.
    if !protect(&sandbox, sandbox_identity)
        && !mode_synthesized_isolation(&sandbox, sandbox_identity, &sandbox_leaf)
    {
        tracing::warn!(sandbox = %sandbox_leaf, "a fresh staging sandbox is not verifiably isolated on this filesystem; refusing to create inside it");
        let _ = remove_empty_dir_at_verified(dir, &sandbox_leaf, sandbox_identity);
        return Err(FsError::GeneralFailure);
    }
    // The sandbox was empty at its mkdir, moments ago, and no other
    // writer can add to it now. A sandbox that is not empty is not
    // the directory this request created, so refuse rather than
    // build inside a replacement; its contents are not this
    // request's to remove.
    match is_empty(&sandbox) {
        Some(true) => {}
        Some(false) => {
            tracing::warn!(sandbox = %sandbox_leaf, "a fresh staging sandbox is not empty; refusing to create inside it");
            return Err(FsError::GeneralFailure);
        }
        None => {
            let _ = remove_empty_dir_at_verified(dir, &sandbox_leaf, sandbox_identity);
            return Err(FsError::GeneralFailure);
        }
    }
    if let Err(e) = mkdir_at(&sandbox, name) {
        let _ = remove_empty_dir_at_verified(dir, &sandbox_leaf, sandbox_identity);
        return Err(e);
    }
    let child_details = entry_details_at_in(&sandbox, name);
    let staged = match open(&sandbox, name) {
        Ok(staged) => staged,
        Err(e) => {
            // Partial creation: the mkdir landed but the open did
            // not, so nothing records this directory anywhere. It is
            // still empty inside the sandbox; remove it (and the
            // sandbox) before returning instead of leaving an
            // unrecorded directory on disk.
            if let Some(details) = &child_details {
                let _ = remove_empty_dir_at_verified(&sandbox, name, Some(details.identity));
            }
            let _ = remove_empty_dir_at_verified(dir, &sandbox_leaf, sandbox_identity);
            return Err(e);
        }
    };
    let child_identity = child_details.as_ref().map(|details| details.identity);
    if child_identity.is_none() || identity_of_handle(&staged) != child_identity {
        // The open captured a replacement, not the directory just
        // created inside the sandbox: refuse, and leave that leaf
        // exactly as found.
        tracing::warn!(sandbox = %sandbox_leaf, "a directory created in a fresh staging sandbox was replaced before it was opened; refusing to use it");
        let _ = remove_empty_dir_at_verified(dir, &sandbox_leaf, sandbox_identity);
        return Err(FsError::GeneralFailure);
    }
    match is_empty(&staged) {
        Some(true) => {}
        Some(false) => {
            tracing::warn!(sandbox = %sandbox_leaf, "a directory created in a fresh staging sandbox is not empty; refusing to use it");
            let _ = remove_tree_at_verified(&sandbox, name, child_identity);
            let _ = remove_empty_dir_at_verified(dir, &sandbox_leaf, sandbox_identity);
            return Err(FsError::GeneralFailure);
        }
        None => {
            // The emptiness check itself could not run: opening the
            // staged child consumed the last descriptor, so its
            // `dup` failed. Cleanup must not need a new descriptor
            // either -- a recursive removal would `openat` the child
            // while `staged` is still live and fail the same way,
            // leaving the child and the sandbox on disk. The child
            // is fresh: created moments ago inside the verified
            // owner-only sandbox, with nothing added by this request,
            // so the identity-checked `rmdir` below is the removal
            // it needs. It stats and unlinks by name through the
            // sandbox handle, works while `staged` is still open,
            // and refuses (rather than recursing) if anything did
            // land inside it.
            let _ = remove_empty_dir_at_verified(&sandbox, name, child_identity);
            let _ = remove_empty_dir_at_verified(dir, &sandbox_leaf, sandbox_identity);
            return Err(FsError::GeneralFailure);
        }
    }
    match rename_at_noreplace(&sandbox, name, dir, name) {
        Ok(()) => {
            let _ = remove_empty_dir_at_verified(dir, &sandbox_leaf, sandbox_identity);
            Ok(staged)
        }
        Err(e) => {
            // The child was just verified empty above and nothing
            // has been added to it since, so the same
            // identity-checked `rmdir` unwinds it without needing
            // a new descriptor while `staged` is live.
            let _ = remove_empty_dir_at_verified(&sandbox, name, child_identity);
            let _ = remove_empty_dir_at_verified(dir, &sandbox_leaf, sandbox_identity);
            Err(e)
        }
    }
}

fn remove_tree_at(parent: &std::fs::File, leaf: &std::ffi::OsStr) -> bool {
    remove_tree_at_expected(parent, leaf, None)
}

/// Remove the entry `leaf` names inside `parent`, recursively for a
/// directory, but only when it is still the exact entry `expected`
/// identifies. A missing captured identity (`None`) never removes
/// anything: there is no verified entry to remove, and whatever sits
/// at the leaf may be a replacement another writer put there. The
/// identity is checked at the leaf, again on the opened directory, and
/// again before the final unlink, so a replacement swapped in while
/// the tree is being emptied is not unlinked either.
fn remove_tree_at_verified(
    parent: &std::fs::File,
    leaf: &str,
    expected: Option<(u64, u64)>,
) -> bool {
    let Some(expected) = expected else {
        return false;
    };
    remove_tree_at_expected(parent, std::ffi::OsStr::new(leaf), Some(expected))
}

/// Remove the entry `leaf` names inside `parent`, recursively for a
/// directory, through the parent's open handle. Renaming `parent` after
/// the handle was opened cannot move the entry out of reach, and no
/// symlink is ever followed: a leaf that is not a plain directory is
/// unlinked itself, and directories are opened with `O_NOFOLLOW`. Returns
/// false when the leaf was already gone or any step failed. When
/// `expected` is set, only the entry it identifies is removed (see
/// [`remove_tree_at_verified`]); the recursive calls for the children
/// of a verified directory pass `None`.
fn remove_tree_at_expected(
    parent: &std::fs::File,
    leaf: &std::ffi::OsStr,
    expected: Option<(u64, u64)>,
) -> bool {
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::io::{AsRawFd, FromRawFd};
    let bytes = leaf.as_bytes();
    if bytes.is_empty() || bytes == b"." || bytes == b".." || bytes.contains(&b'/') {
        return false;
    }
    let Ok(name) = CString::new(bytes) else {
        return false;
    };
    let parent_fd = parent.as_raw_fd();
    let mut stat = std::mem::MaybeUninit::<libc::stat>::uninit();
    // SAFETY: `name` is a NUL-terminated single leaf name and `stat` is a
    // valid out-pointer for the duration of the call.
    let found = unsafe {
        libc::fstatat(
            parent_fd,
            name.as_ptr(),
            stat.as_mut_ptr(),
            libc::AT_SYMLINK_NOFOLLOW,
        )
    } == 0;
    if !found {
        return false;
    }
    let stat = unsafe { stat.assume_init() };
    if let Some(expected) = expected
        && (stat.st_dev, stat.st_ino) != expected
    {
        return false;
    }
    if stat.st_mode & libc::S_IFMT != libc::S_IFDIR {
        // SAFETY: `name` is a NUL-terminated leaf name inside `parent_fd`.
        return unsafe { libc::unlinkat(parent_fd, name.as_ptr(), 0) } == 0;
    }
    // SAFETY: `name` is a NUL-terminated leaf name inside `parent_fd`.
    let fd = unsafe {
        libc::openat(
            parent_fd,
            name.as_ptr(),
            libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
        )
    };
    if fd < 0 {
        if expected.is_some() {
            // The verified directory is gone and something else may
            // occupy the name now; never unlink it on speculation.
            return false;
        }
        // The leaf stopped being a plain directory (a symlink was raced
        // in): unlinking the name removes only the link itself.
        // SAFETY: `name` is a NUL-terminated leaf name inside `parent_fd`.
        return unsafe { libc::unlinkat(parent_fd, name.as_ptr(), 0) } == 0;
    }
    // SAFETY: `fd` is a newly opened directory descriptor owned here.
    let dir = unsafe { std::fs::File::from_raw_fd(fd) };
    if let Some(expected) = expected {
        // The name may have been swapped between the stat above and
        // this open; only recurse into the descriptor when it is the
        // verified entry itself.
        let opened = dir
            .metadata()
            .ok()
            .map(|meta| crate::files::entry_identity(&meta));
        if opened != Some(expected) {
            return false;
        }
    }
    let mut removed = true;
    // SAFETY: `dup` returns a second descriptor for the same directory;
    // `fdopendir` below takes ownership of that duplicate only.
    let dup_fd = unsafe { libc::dup(dir.as_raw_fd()) };
    if dup_fd < 0 {
        removed = false;
    } else {
        // SAFETY: `fdopendir` takes ownership of `dup_fd`; `closedir`
        // below releases it. The `dir` handle stays open throughout.
        let dirp = unsafe { libc::fdopendir(dup_fd) };
        if dirp.is_null() {
            // SAFETY: `dup_fd` is still ours when `fdopendir` fails.
            unsafe { libc::close(dup_fd) };
            removed = false;
        } else {
            let mut names: Vec<std::ffi::OsString> = Vec::new();
            loop {
                // SAFETY: `dirp` is a live directory stream until closed.
                let ent = unsafe { libc::readdir(dirp) };
                if ent.is_null() {
                    break;
                }
                // SAFETY: the entry belongs to the stream and stays valid
                // until the next `readdir` or `closedir`; its name bytes
                // are copied out here.
                let child = unsafe { std::ffi::CStr::from_ptr((*ent).d_name.as_ptr()) };
                let child_bytes = child.to_bytes();
                if child_bytes == b"." || child_bytes == b".." {
                    continue;
                }
                names.push(std::ffi::OsStr::from_bytes(child_bytes).to_os_string());
            }
            unsafe { libc::closedir(dirp) };
            for child in names {
                if !remove_tree_at(&dir, &child) {
                    removed = false;
                }
            }
        }
    }
    if let Some(expected) = expected {
        // The contents were emptied through the verified descriptor;
        // unlink the name only if it still names that same entry.
        let still_ours = leaf
            .to_str()
            .is_some_and(|name| entry_identity_at_in(parent, name) == Some(expected));
        if !still_ours {
            return false;
        }
    }
    // SAFETY: `name` is a NUL-terminated leaf name inside `parent_fd`.
    if unsafe { libc::unlinkat(parent_fd, name.as_ptr(), libc::AT_REMOVEDIR) } != 0 {
        removed = false;
    }
    removed
}

/// Removes a just-created temp file on any early return from the range setup.
/// `StreamingFile` owns the path only after it has been built; every error
/// between the `create_new` open and that hand-off would otherwise leave a
/// hidden upload file behind.
struct TempGuard {
    temp: TempFile,
    armed: bool,
}

impl TempGuard {
    fn new(temp: TempFile) -> Self {
        Self { temp, armed: true }
    }

    /// Hand the path to its new owner, which becomes responsible for cleanup.
    fn disarm(mut self) -> TempFile {
        self.armed = false;
        self.temp.clone()
    }
}

impl Drop for TempGuard {
    fn drop(&mut self) {
        if self.armed {
            self.temp.remove();
        }
    }
}

/// A COPY's bytes staged beside their destination, not yet installed. Owns
/// the temp file until the no-overwrite install moves it onto `dest_disk`
/// (or `discard` removes it); the destination address is never touched
/// while staged, so rolling a failed copy back cannot unlink a file a
/// concurrent request created there. `private_row` is `(id, owner, path)`
/// for a copy of a private source: the row is created at install time,
/// under the same lock, never before. `dest_identity` is the destination
/// entry captured when staging began (`None` when the address was free):
/// the publish step refuses to touch a destination that has become a
/// different entry since.
struct StagedCopy {
    temp: TempFile,
    dest_disk: PathBuf,
    private_row: Option<(String, String, String)>,
    dest_identity: Option<(u64, u64)>,
    installed: bool,
    /// Set for a copy staged inside a recursive COPY's anchored
    /// staging tree: the install renames the temp file between open
    /// handles inside the captured staging parent instead of by
    /// pathname, so a replacement at the staging leaf cannot receive
    /// the bytes. `leaf` is the on-disk leaf to install under (the
    /// private disk name for a private source, else the logical
    /// leaf).
    anchored: Option<AnchoredDest>,
}

/// The anchored destination of a staged copy inside a staging tree.
struct AnchoredDest {
    parent: Arc<std::fs::File>,
    leaf: String,
}

impl StagedCopy {
    /// Remove this request's staged temp file. Never touches the
    /// destination address.
    fn discard(&mut self) {
        if !self.installed {
            self.temp.remove();
            self.installed = true;
        }
    }
}

impl Drop for StagedCopy {
    fn drop(&mut self) {
        self.discard();
    }
}

/// A streamed body whose bytes are complete in `temp` but not installed.
///
/// The gate owns `temp` from `flush` on. Once staged, `StreamingFile` no
/// longer cleans it up: a dropped HTTP future must still remove the upload
/// when the last handle on the gate goes away, so the pending write itself
/// owns the file until the install consumes it.
struct PendingWrite {
    temp: TempFile,
    dest: PathBuf,
    /// DAV-visible spelling of the path, for cache/index invalidation.
    rel: String,
    /// On-disk spelling, for the staging journal's records.
    real: String,
    /// A brand-new path: install must not clobber a file that appeared
    /// between the open and the commit.
    create: bool,
    drive_id: String,
    db: Arc<crate::Db>,
    cache: Option<crate::drives::ram_cache::RamCache>,
    version: Option<DestVersion>,
    /// Cleared once `install_temp` has moved `temp` onto `dest`.
    owns_temp: bool,
}

impl Drop for PendingWrite {
    fn drop(&mut self) {
        if self.owns_temp {
            self.temp.remove();
        }
    }
}

/// Shared between `GrantFs` and the HTTP handler. dav-server calls `flush`
/// before it rejects an over-long or short body, so installing at `flush`
/// could replace a document behind a 400. `flush` only stages the write here;
/// the handler commits it after dav-server answers success and discards it on
/// any failure.
#[derive(Clone, Default)]
pub struct WriteGate {
    pending: Arc<Mutex<Vec<PendingWrite>>>,
}

impl WriteGate {
    fn stage(&self, write: PendingWrite) {
        if let Ok(mut pending) = self.pending.lock() {
            pending.push(write);
        }
    }

    /// Install every staged body. Each check runs under the DB lock that
    /// serializes installs, so neither a staging delete nor a competing ranged
    /// write can land between the checks and the disk commit.
    pub fn commit(&self) -> Result<(), &'static str> {
        let mut writes: Vec<PendingWrite> = {
            let mut pending = self
                .pending
                .lock()
                .map_err(|_| "Luna's index is busy. Try again.")?;
            std::mem::take(&mut *pending)
        };
        let mut result = Ok(());
        for write in &mut writes {
            if result.is_ok() {
                result = Self::commit_one(write);
            }
            // Any write that was not installed is dropped with `owns_temp`
            // still set, so its temp file is removed here.
        }
        result
    }

    fn commit_one(write: &mut PendingWrite) -> Result<(), &'static str> {
        {
            let conn = write
                .db
                .lock()
                .map_err(|_| "Luna's index is busy. Try again.")?;
            if crate::files::form_delete_staging_pending(&conn, &write.drive_id, &write.real, None)
                .map_err(|e| {
                    tracing::warn!(error = ?e, "could not check staged forms at streamed install");
                    "Luna couldn't save this file. Try again."
                })?
            {
                return Err("This file is still being moved to the trash. Try again.");
            }
            if dest_version(&write.dest).map_err(|e| {
                tracing::warn!(error = ?e, "could not check the saved file at streamed install");
                "Luna couldn't save this file. Try again."
            })? != write.version
            {
                return Err("This file changed while it was being saved. Try again.");
            }
            crate::files::install_temp(&write.temp.path, &write.dest, !write.create).map_err(
                |e| {
                    tracing::warn!(error = ?e, "could not install a streamed WebDAV write");
                    "Luna couldn't save this file. Try again."
                },
            )?;
            // The install moved `temp` onto `dest`; nothing is left to clean
            // up even if the gate is discarded later in this request.
            write.owns_temp = false;
        }
        // `note_landed` takes the DB lock itself; call it only after the
        // install's critical section has released it.
        note_landed(write.cache.as_ref(), &write.db, &write.drive_id, &write.rel);
        Ok(())
    }

    /// Throw away every staged body without installing it.
    pub fn discard(&self) {
        if let Ok(mut pending) = self.pending.lock() {
            for write in pending.drain(..) {
                write.temp.remove();
            }
        }
    }
}

/// Any write to an existing document - a full PUT, a ranged PUT or a PATCH.
/// The body lands in a temp sibling seeded with the original bytes when the
/// caller did not ask to truncate. A delete can start staging a form's answers
/// after the open; writing straight into the live inode would rewrite the
/// file recovery uses to decide whether those answers belong to it. The temp
/// file keeps the original intact until the HTTP handler has accepted the
/// whole body and commits it through [`WriteGate`].
struct StreamingFile {
    file: std::fs::File,
    temp: TempFile,
    dest: PathBuf,
    /// Identity of `dest` when the temp was seeded, checked at commit time.
    version: Option<DestVersion>,
    /// DAV-visible spelling of the path, for cache/index invalidation.
    rel: String,
    /// On-disk spelling, for the staging journal's records.
    real: String,
    /// A brand-new path: install must not clobber a concurrent create.
    create: bool,
    drive_id: String,
    db: Arc<crate::Db>,
    cache: Option<crate::drives::ram_cache::RamCache>,
    gate: WriteGate,
    durable: bool,
    /// An append PATCH writes at the end however dav-server seeks the handle.
    append: bool,
    staged: bool,
}

impl std::fmt::Debug for StreamingFile {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("StreamingFile")
            .field("temp", &self.temp)
            .field("dest", &self.dest)
            .field("staged", &self.staged)
            .finish_non_exhaustive()
    }
}

impl DavFile for StreamingFile {
    fn metadata(&'_ mut self) -> FsFuture<'_, Box<dyn DavMetaData>> {
        Box::pin(async move {
            let meta = self.file.metadata().map_err(io_to_fs)?;
            Ok(Box::new(Meta(meta)) as Box<dyn DavMetaData>)
        })
    }

    fn write_buf(&'_ mut self, mut buf: Box<dyn Buf + Send>) -> FsFuture<'_, ()> {
        Box::pin(async move {
            while buf.has_remaining() {
                let n = self.file.write(buf.chunk()).map_err(io_to_fs)?;
                buf.advance(n);
            }
            Ok(())
        })
    }

    fn write_bytes(&'_ mut self, buf: Bytes) -> FsFuture<'_, ()> {
        Box::pin(async move {
            self.file.write_all(&buf).map_err(io_to_fs)?;
            Ok(())
        })
    }

    fn read_bytes(&'_ mut self, count: usize) -> FsFuture<'_, Bytes> {
        Box::pin(async move {
            let mut buf = vec![0u8; count];
            let n = self.file.read(&mut buf).map_err(io_to_fs)?;
            buf.truncate(n);
            Ok(Bytes::from(buf))
        })
    }

    fn seek(&'_ mut self, pos: SeekFrom) -> FsFuture<'_, u64> {
        Box::pin(async move {
            if self.append {
                // SabreDAV's append PATCH still seeks to 0 after opening;
                // an append handle ignores that seek. Keep the same behavior
                // on the temp file we will install.
                return self.file.seek(SeekFrom::End(0)).map_err(io_to_fs);
            }
            self.file.seek(pos).map_err(io_to_fs)
        })
    }

    fn flush(&'_ mut self) -> FsFuture<'_, ()> {
        Box::pin(async move {
            if self.staged {
                return Ok(());
            }
            // A delete can start staging a form's answers while the body
            // streams. Refuse here as well as at commit: the earlier the
            // client hears the conflict, the less work is wasted.
            {
                let conn = self.db.lock().map_err(|_| FsError::GeneralFailure)?;
                if crate::files::form_delete_staging_pending(
                    &conn,
                    &self.drive_id,
                    &self.real,
                    None,
                )
                .map_err(files_to_fs)?
                {
                    self.temp.remove();
                    return Err(FsError::Forbidden);
                }
            }
            self.file.flush().map_err(io_to_fs)?;
            if self.durable {
                self.file.sync_all().map_err(io_to_fs)?;
            }
            // dav-server calls flush before it checks Content-Length and
            // before it rejects a Content-Range body whose length is wrong.
            // Only stage here: the HTTP handler commits once dav-server has
            // answered success, and discards the temp on any failure.
            self.gate.stage(PendingWrite {
                temp: self.temp.clone(),
                dest: self.dest.clone(),
                version: self.version,
                rel: self.rel.clone(),
                real: self.real.clone(),
                create: self.create,
                drive_id: self.drive_id.clone(),
                db: self.db.clone(),
                cache: self.cache.clone(),
                owns_temp: true,
            });
            self.staged = true;
            Ok(())
        })
    }
}

impl Drop for StreamingFile {
    fn drop(&mut self) {
        // Once staged, the gate owns the temp file and decides whether it is
        // installed or discarded. Before that, no write can be committed.
        if !self.staged {
            self.temp.remove();
        }
    }
}

struct DirEntry {
    name: Vec<u8>,
    meta: std::fs::Metadata,
}

impl DavDirEntry for DirEntry {
    fn name(&self) -> Vec<u8> {
        self.name.clone()
    }
    fn metadata(&'_ self) -> FsFuture<'_, Box<dyn DavMetaData>> {
        let meta = self.meta.clone();
        Box::pin(async move { Ok(Box::new(Meta(meta)) as Box<dyn DavMetaData>) })
    }
}

fn open_write_requested(options: &OpenOptions) -> bool {
    options.write || options.append || options.truncate || options.create || options.create_new
}

/// Names DAV must never address, at any depth: everything `is_internal_temp`
/// covers (`.luna-<uuid>` namespace, `.part` upload temps) plus a literal
/// `.luna-trash` segment. `.luna-trash` is the file API's alias for the
/// drive's real `{prefix}-trash` dir — a real entry by that name would
/// shadow the alias, and `caps_on_path` remaps `.luna-trash/<x>` through
/// `trash_original_path` onto unrelated origins, so the name is refused
/// outright rather than treated as an ordinary folder.
fn is_reserved(rel: &str) -> bool {
    crate::files::is_internal_temp(rel)
        || rel
            .split('/')
            .any(|seg| seg == crate::files::TRASH_API_ALIAS)
}

/// Map a `files` module error onto a DAV status.
fn files_to_fs(e: crate::files::FilesError) -> FsError {
    match e {
        crate::files::FilesError::Path(p) => JailedFs::map_err(p),
        crate::files::FilesError::Io(e) => io_to_fs(e),
        crate::files::FilesError::UnknownDrive => FsError::NotFound,
        // A locked drive is unavailable, not missing. Forbidden makes a client
        // show the reason rather than an empty folder; `dav_handler_for`
        // refuses first with a 423 and a `code`, so this is the in-band fallback.
        crate::files::FilesError::Locked
        | crate::files::FilesError::Erasing
        | crate::files::FilesError::HoldsPrivate(_) => FsError::Forbidden,
        crate::files::FilesError::MissingDriveDb | crate::files::FilesError::Db(_) => {
            FsError::GeneralFailure
        }
    }
}

impl DavFileSystem for JailedFs {
    fn open<'a>(
        &'a self,
        path: &'a DavPath,
        options: OpenOptions,
    ) -> FsFuture<'a, Box<dyn DavFile>> {
        Box::pin(async move {
            let rel = Self::rel(path)?;
            self.open_rel(&rel, options)
        })
    }

    fn read_dir<'a>(
        &'a self,
        path: &'a DavPath,
        _meta: ReadDirMeta,
    ) -> FsFuture<'a, FsStream<Box<dyn DavDirEntry>>> {
        Box::pin(async move {
            let rel = Self::rel(path)?;
            if self.reserved_blocked(&rel) {
                return Err(FsError::NotFound);
            }
            if self.staging_anchored(&rel) {
                return self.read_dir_anchored(&rel);
            }
            let dir = resolve_child_nofollow(&self.root, &rel).map_err(Self::map_err)?;
            let read = std::fs::read_dir(&dir).map_err(io_to_fs)?;
            let private = crate::private::children_of(&self.root, rel.trim_matches('/'));
            let mut entries: Vec<FsResult<Box<dyn DavDirEntry>>> = Vec::new();
            for ent in read {
                let ent = match ent {
                    Ok(e) => e,
                    Err(e) => {
                        entries.push(Err(io_to_fs(e)));
                        continue;
                    }
                };
                let name = ent.file_name();
                let Some(disk_s) = name.to_str() else {
                    continue;
                };
                let item = private.get(disk_s);
                if item.is_none() && is_reserved(disk_s) {
                    continue;
                }
                let name_s = item.map_or(disk_s, |i| i.name());
                let meta = match std::fs::symlink_metadata(ent.path()) {
                    Ok(m) => m,
                    Err(e) => {
                        entries.push(Err(io_to_fs(e)));
                        continue;
                    }
                };
                // This exact metadata is what the walk reads back through
                // the entry, so its identity is the expected one if a
                // remove for this child is buffered later in the request.
                self.note_walk_identity(
                    &GrantFs::join_child(rel.trim_matches('/'), &name_s),
                    Some(crate::files::entry_identity(&meta)),
                );
                entries.push(Ok(Box::new(DirEntry {
                    name: name_s.as_bytes().to_vec(),
                    meta,
                }) as Box<dyn DavDirEntry>));
            }
            let stream = futures_util::stream::iter(entries);
            Ok(Box::pin(stream) as FsStream<Box<dyn DavDirEntry>>)
        })
    }

    fn metadata<'a>(&'a self, path: &'a DavPath) -> FsFuture<'a, Box<dyn DavMetaData>> {
        self.symlink_metadata(path)
    }

    fn symlink_metadata<'a>(&'a self, path: &'a DavPath) -> FsFuture<'a, Box<dyn DavMetaData>> {
        Box::pin(async move {
            let rel = Self::rel(path)?;
            if self.reserved_blocked(&rel) {
                return Err(FsError::NotFound);
            }
            if self.staging_anchored(&rel) {
                let meta = self.staging_metadata(&rel)?;
                self.note_walk_identity(&rel, Some(crate::files::entry_identity(&meta)));
                return Ok(Box::new(Meta(meta)) as Box<dyn DavMetaData>);
            }
            let disk = resolve_child_nofollow(&self.root, &rel).map_err(Self::map_err)?;
            let meta = std::fs::symlink_metadata(&disk).map_err(io_to_fs)?;
            // The caller walks from this exact metadata, so its identity
            // is the expected one if a remove is buffered later.
            self.note_walk_identity(&rel, Some(crate::files::entry_identity(&meta)));
            Ok(Box::new(Meta(meta)) as Box<dyn DavMetaData>)
        })
    }

    fn create_dir<'a>(&'a self, path: &'a DavPath) -> FsFuture<'a, ()> {
        Box::pin(async move {
            let rel = Self::rel(path)?;
            self.create_dir_rel(&rel)
        })
    }

    fn remove_dir<'a>(&'a self, path: &'a DavPath) -> FsFuture<'a, ()> {
        Box::pin(async move {
            let rel = Self::rel(path)?;
            if self.reserved_blocked(&rel) {
                return Err(FsError::NotFound);
            }
            let disk = resolve_child_nofollow(&self.root, &rel).map_err(Self::map_err)?;
            std::fs::remove_dir(&disk).map_err(io_to_fs)
        })
    }

    fn remove_file<'a>(&'a self, path: &'a DavPath) -> FsFuture<'a, ()> {
        Box::pin(async move {
            let rel = Self::rel(path)?;
            if self.reserved_blocked(&rel) {
                return Err(FsError::NotFound);
            }
            let disk = resolve_child_nofollow(&self.root, &rel).map_err(Self::map_err)?;
            std::fs::remove_file(&disk).map_err(io_to_fs)
        })
    }

    fn rename<'a>(&'a self, from: &'a DavPath, to: &'a DavPath) -> FsFuture<'a, ()> {
        Box::pin(async move {
            let from_rel = Self::rel(from)?;
            let to_rel = Self::rel(to)?;
            self.rename_rel(&from_rel, &to_rel)
        })
    }

    fn copy<'a>(&'a self, from: &'a DavPath, to: &'a DavPath) -> FsFuture<'a, ()> {
        Box::pin(async move {
            let from_rel = Self::rel(from)?;
            let to_rel = Self::rel(to)?;
            if self.reserved_blocked(&from_rel) || self.reserved_blocked(&to_rel) {
                return Err(FsError::Forbidden);
            }
            check_dav_name(&self.root, &to_rel)?;
            let src = resolve_child_nofollow(&self.root, &from_rel).map_err(Self::map_err)?;
            let dest = resolve_for_create_nofollow(&self.root, &to_rel).map_err(Self::map_err)?;
            // A copy of a private file is a private file: its own row and
            // disk name, owned by whoever copied it.
            let to_real = to_rel.trim_matches('/');
            let mut new_row = false;
            let dest = match crate::private::item_at(&self.root, from_rel.trim_matches('/')) {
                Some(item) => {
                    let prefix =
                        crate::private::prefix_of(&self.root).ok_or(FsError::GeneralFailure)?;
                    let id = crate::private::new_id();
                    let owner = self.actor.clone().unwrap_or(item.owner);
                    if resolve_child_nofollow(&self.root, to_real).is_ok() {
                        return Err(FsError::Exists);
                    }
                    crate::private::create_with_id(&self.root, to_real, &owner, &id)
                        .map_err(|_| FsError::GeneralFailure)?;
                    new_row = true;
                    dest.with_file_name(crate::private::disk_name(&prefix, &id))
                }
                None => dest,
            };
            // create_new: an atomic no-clobber create — `std::fs::copy`
            // truncates an existing destination, which must fail instead.
            let mut src_file = std::fs::OpenOptions::new()
                .read(true)
                .custom_flags(libc::O_NOFOLLOW)
                .open(&src)
                .map_err(io_to_fs)?;
            let mut dst_file = std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .custom_flags(libc::O_NOFOLLOW)
                .open(&dest)
                .map_err(|e| {
                    if new_row {
                        let _ = crate::private::remove(&self.root, to_real);
                    }
                    io_to_fs(e)
                })?;
            std::io::copy(&mut src_file, &mut dst_file).map_err(io_to_fs)?;
            // Match fs::copy: the destination inherits the source's mode.
            // (exFAT has no permission bits; the call is skipped there.)
            let restricted = crate::files::fsrules::rules_at(&self.root).is_restricted();
            if !restricted && let Ok(meta) = src_file.metadata() {
                let _ = dst_file.set_permissions(meta.permissions());
            }
            // No journal on exFAT: the copy and its folder entry must be on
            // the drive before DAV says "done".
            if restricted {
                dst_file.sync_all().map_err(io_to_fs)?;
                if let Some(parent) = dest.parent()
                    && let Ok(dir) = std::fs::File::open(parent)
                {
                    let _ = dir.sync_all();
                }
            }
            Ok(())
        })
    }
}

impl DavFileSystem for GrantFs {
    fn open<'a>(
        &'a self,
        path: &'a DavPath,
        options: OpenOptions,
    ) -> FsFuture<'a, Box<dyn DavFile>> {
        Box::pin(async move {
            let rel = match Self::rel(path) {
                Ok(rel) => rel,
                Err(e) => {
                    self.note_copy_failure();
                    return Err(e);
                }
            };
            if options.create || options.create_new {
                // A path this request already "deleted" (buffered into one
                // trash entry) must physically go before the create checks.
                self.flush_pending_under(&rel)?;
            }
            let options = self.require_open_caps(&rel, options)?;
            let writing = open_write_requested(&options);
            if writing {
                self.note_mutation();
            }
            let mut streamed = false;
            let file = if writing {
                // Every write streams into a temp sibling: dav-server holds
                // the handle open while it reads the body and calls `flush`
                // before it validates the length. Opening the final path on a
                // create would leave a partial file there after a rejection,
                // blocking a retry with `If-None-Match: *`. For an existing
                // document, a form delete can stage its answers in that same
                // window; ranged PUT and PATCH clear `truncate`, so they would
                // otherwise rewrite the live inode without a staging check.
                let existing = (!options.create_new)
                    .then(|| self.inner.existing_path(&rel).ok())
                    .flatten();
                let create = existing.is_none();
                let dest = match existing {
                    Some(path) => Some(path),
                    None if options.create || options.create_new => {
                        Some(self.inner.create_path(&rel)?)
                    }
                    None => None,
                };
                let real = crate::files::real_rel(&self.inner.root, &rel).into_owned();
                let conn = self.db.lock().map_err(|_| FsError::GeneralFailure)?;
                if crate::files::form_delete_staging_pending(&conn, &self.drive_id, &real, None)
                    .map_err(files_to_fs)?
                {
                    return Err(FsError::Forbidden);
                }
                // Seeding the temp file can take a while on a big document.
                // The install-time check is the one that must be atomic with
                // the commit, so do not hold the index lock while copying.
                drop(conn);
                if let Some(dest) = dest {
                    // Which version of the document this body will replace.
                    // On a create this is `None`: the commit must still find
                    // the address free, and installs without overwriting a
                    // file another request created in the meantime.
                    let version = dest_version(&dest)?;
                    let parent = dest.parent().ok_or(FsError::GeneralFailure)?;
                    // Open the parent first and create the temp through that
                    // same handle. A folder MOVE between the two steps then
                    // cannot strand the upload outside the moved folder, and
                    // cleanup uses the handle the file was created through.
                    let dir = Arc::new(open_temp_dir(parent)?);
                    let temp = crate::files::temp_path_at(&self.inner.root, parent)
                        .map_err(files_to_fs)?;
                    let leaf = temp
                        .file_name()
                        .and_then(|name| name.to_str())
                        .ok_or(FsError::GeneralFailure)?;
                    let mut handle = create_temp_at(&dir, leaf)?;
                    // From here until `StreamingFile` takes the path, any
                    // error must remove the hidden temp file.
                    let guard = TempGuard::new(TempFile::new(temp, dir));
                    if !create && !options.truncate {
                        // A ranged write replaces only the bytes it sends.
                        // Carry the rest of the document into the temp file
                        // and leave the cursor where dav-server expects it.
                        let mut src = std::fs::OpenOptions::new()
                            .read(true)
                            .custom_flags(libc::O_NOFOLLOW)
                            .open(&dest)
                            .map_err(io_to_fs)?;
                        std::io::copy(&mut src, &mut handle).map_err(io_to_fs)?;
                        let at = if options.append {
                            SeekFrom::End(0)
                        } else {
                            SeekFrom::Start(0)
                        };
                        handle.seek(at).map_err(io_to_fs)?;
                    }
                    streamed = true;
                    Box::new(StreamingFile {
                        file: handle,
                        temp: guard.disarm(),
                        dest,
                        version,
                        rel: rel.clone(),
                        real,
                        create,
                        drive_id: self.drive_id.clone(),
                        db: self.db.clone(),
                        cache: self.cache.clone(),
                        gate: self.write_gate.clone(),
                        durable: open_write_requested(&options)
                            && crate::files::fsrules::rules_at(&self.inner.root).is_restricted(),
                        append: options.append,
                        staged: false,
                    }) as Box<dyn DavFile>
                } else {
                    self.inner.open_rel(&rel, options)?
                }
            } else {
                self.inner.open(path, options).await?
            };
            if writing && !streamed {
                // A new file landed through this open, so its listing
                // snapshot is stale. A streamed replacement only lands at
                // commit, which invalidates then.
                self.note_landed(&rel);
            }
            Ok(file)
        })
    }

    fn read_dir<'a>(
        &'a self,
        path: &'a DavPath,
        meta: ReadDirMeta,
    ) -> FsFuture<'a, FsStream<Box<dyn DavDirEntry>>> {
        Box::pin(async move {
            let rel = match Self::rel(path) {
                Ok(rel) => rel,
                Err(e) => {
                    self.note_copy_failure();
                    return Err(e);
                }
            };
            // dav-server's DELETE walks the requested path first and visits
            // its children from this listing, then calls `remove_dir` on it
            // last. Remembering that path lets the final call commit the
            // whole buffered subtree while the request can still report an
            // error. Other methods' listings are harmless here: only a
            // DELETE follows a listing with removes on the same filesystem.
            if let Ok(mut root) = self.delete_root.lock()
                && root.is_none()
            {
                *root = Some(rel.clone());
            }
            if let Err(e) = self.require_browse(&rel) {
                if self.copy_backup_active() {
                    self.mark_copy_failed();
                }
                return Err(e);
            }
            // Inside a staging folder COPY, a listing of the destination
            // reads the staging tree; every other listing (the source,
            // the original destination before staging starts) reads live.
            let stream = match match self.staging_redirect(&rel) {
                Some(effective) => {
                    let inner = self.staging_inner().unwrap_or_else(|| self.inner.clone());
                    match DavPath::new(&format!("/{effective}")) {
                        Ok(dav_path) => inner.read_dir(&dav_path, meta).await,
                        Err(_) => Err(FsError::GeneralFailure),
                    }
                }
                None => self.inner.read_dir(path, meta).await,
            } {
                Ok(stream) => stream,
                Err(e) => {
                    if self.copy_backup_active() {
                        self.mark_copy_failed();
                    }
                    return Err(e);
                }
            };
            // Filter to grant-visible children; traversal-waypoint ancestors
            // are listed but report masked metadata.
            use futures_util::StreamExt;
            let mut entries: Vec<FsResult<Box<dyn DavDirEntry>>> = Vec::new();
            let mut pinned = stream;
            while let Some(item) = pinned.next().await {
                match item {
                    Ok(ent) => {
                        let name = String::from_utf8_lossy(&ent.name()).into_owned();
                        match self.child_visibility(&rel, &name) {
                            Visibility::Hidden => {}
                            Visibility::Full => entries.push(Ok(ent)),
                            Visibility::Waypoint => entries
                                .push(Ok(Box::new(WaypointEntry(ent)) as Box<dyn DavDirEntry>)),
                        }
                    }
                    Err(e) => {
                        if self.copy_backup_active() {
                            self.mark_copy_failed();
                        }
                        entries.push(Err(e));
                    }
                }
            }
            Ok(Box::pin(futures_util::stream::iter(entries)) as FsStream<Box<dyn DavDirEntry>>)
        })
    }

    fn metadata<'a>(&'a self, path: &'a DavPath) -> FsFuture<'a, Box<dyn DavMetaData>> {
        self.symlink_metadata(path)
    }

    fn symlink_metadata<'a>(&'a self, path: &'a DavPath) -> FsFuture<'a, Box<dyn DavMetaData>> {
        Box::pin(async move {
            // A child dav-server checks before copying (for example a
            // source entry whose name contains a backslash on ext4) fails
            // here, before any copy call for it runs. While a staging tree
            // is active that failure must be recorded, or teardown would
            // publish the partial tree built from the surviving children.
            let rel = match Self::rel(path) {
                Ok(rel) => rel,
                Err(e) => {
                    self.note_copy_failure();
                    return Err(e);
                }
            };
            if let Ok(mut paths) = self.inspected.lock() {
                paths.insert(rel.clone());
            }
            let caps = match self.browse_caps(&rel) {
                Ok(caps) => caps,
                Err(e) => {
                    if self.copy_backup_active() {
                        self.mark_copy_failed();
                    }
                    return Err(e);
                }
            };
            // Inside a staging folder COPY, metadata for the destination
            // describes the staging tree being built, not the original.
            let meta = match match self.staging_redirect(&rel) {
                Some(effective) => {
                    let inner = self.staging_inner().unwrap_or_else(|| self.inner.clone());
                    match DavPath::new(&format!("/{effective}")) {
                        Ok(dav_path) => inner.symlink_metadata(&dav_path).await,
                        Err(_) => Err(FsError::GeneralFailure),
                    }
                }
                None => self.inner.symlink_metadata(path).await,
            } {
                Ok(meta) => meta,
                Err(e) => {
                    if self.copy_backup_active() {
                        self.mark_copy_failed();
                    }
                    return Err(e);
                }
            };
            if caps & CAP_VIEW == CAP_VIEW {
                Ok(meta)
            } else {
                // Traversal waypoint: keep the node type real but mask size
                // and timestamps — real metadata on unviewable ancestors is
                // an activity oracle.
                Ok(Box::new(WaypointMeta(meta)) as Box<dyn DavMetaData>)
            }
        })
    }

    fn create_dir<'a>(&'a self, path: &'a DavPath) -> FsFuture<'a, ()> {
        Box::pin(async move {
            let rel = match Self::rel(path) {
                Ok(rel) => rel,
                Err(e) => {
                    self.note_copy_failure();
                    return Err(e);
                }
            };
            // A directory COPY creates its destination before copying the
            // children. If that destination holds the COPY source, the walk
            // that cleared it already buffered a remove of the source; the
            // flush below would trash it. Refuse before flushing anything.
            if let Some((src, _)) = &self.inner.copy
                && paths_overlap(src, &rel, case_insensitive_at(&self.inner.root))
            {
                self.abort_removes();
                self.note_copy_failure();
                return Err(FsError::Forbidden);
            }
            self.note_mutation();
            let is_copy_root = self
                .inner
                .copy
                .as_ref()
                .is_some_and(|(_, dst)| dst.trim_matches('/') == rel.trim_matches('/'));
            // A child of a staging folder COPY builds under the staging
            // tree, beside its final path. Authorization stays on the
            // destination the client named; the buffered walk of the
            // original destination stays pending until publish, so no
            // flush here may touch it.
            if !is_copy_root && let Some(effective) = self.staging_redirect(&rel) {
                let result = async {
                    self.flush_pending_under(&effective)?;
                    self.require_cap(&rel, CAP_UPLOAD)?;
                    let inner = self.staging_inner().ok_or(FsError::GeneralFailure)?;
                    inner.create_dir_rel(&effective)?;
                    self.note_landed(&rel);
                    Ok::<(), FsError>(())
                }
                .await;
                if result.is_err() {
                    self.mark_copy_failed();
                }
                return result;
            }
            // A COPY whose staging endpoint is not the path dav-server is
            // creating must not fall through to a live create below:
            // dav-server resolved its destination differently from the
            // endpoint dav.rs staged this request under, and building at
            // the live path would happen after dav-server buffered the
            // walk that clears the original folder there. Refuse the
            // root (children never start) and abandon the buffered walk,
            // so the original destination survives untouched. A child of
            // a staging COPY never reaches here (the staging redirect
            // above took it), and a non-COPY create has no endpoint.
            if self.inner.copy.is_some() && !is_copy_root {
                self.abort_removes();
                self.note_copy_failure();
                return Err(FsError::Forbidden);
            }
            // The root of a folder COPY: start the staging tree beside
            // the destination instead of building at the live address.
            // dav-server builds the replacement tree next, child by
            // child, under the staging paths; only when the whole copy
            // has succeeded (request teardown, see
            // `settle_dir_copy_backup`) is the tree published and the
            // original's shares revoked, in one step. Until then the
            // original folder -- and its shares -- are untouched, so
            // nothing being built is exposed under them, and a failed
            // child copy discards only this request's staging tree.
            if is_copy_root {
                self.require_cap(&rel, CAP_UPLOAD)?;
                // Validate the requested destination itself, before any
                // staging tree exists: the staging create below only ever
                // checks its own generated name, so without this the
                // publish step could land the tree on a reserved Luna
                // name (".hidden.part", a ".luna-" segment, the trash
                // alias) or a name this drive's format cannot hold.
                if is_reserved(&rel)
                    || crate::files::rel_resolves_to_internal_temp(&self.inner.root, &rel)
                {
                    return Err(FsError::Forbidden);
                }
                check_dav_name(&self.inner.root, &rel)?;
                if self.copy_backup_active() {
                    return Err(FsError::Exists);
                }
                // dav-server clears an overwritten destination (buffering
                // its removes) before this call; a destination that is
                // still there with no buffered remove of it is a Depth-0
                // folder copy onto an existing folder, which dav-server
                // treats as properties-only when mkdir answers Exists.
                // Nothing is staged and the folder stays as it is.
                let pending_has_dest = self
                    .pending_removes
                    .lock()
                    .map(|pending| pending.contains_key(rel.trim_matches('/')))
                    .unwrap_or(false);
                let dest_identity = entry_identity_at(&self.inner.root, &rel);
                if dest_identity.is_some() && !pending_has_dest {
                    return Err(FsError::Exists);
                }
                let stored_rel = crate::files::actual_logical_rel(&self.inner.root, &rel)
                    .unwrap_or_else(|| crate::files::actual_logical_dest(&self.inner.root, &rel));
                let src_root = match &self.inner.copy {
                    Some((src, _)) => src.clone(),
                    None => return Err(FsError::GeneralFailure),
                };
                let prefix =
                    crate::private::prefix_of(&self.inner.root).ok_or(FsError::GeneralFailure)?;
                let parent_logical = stored_rel
                    .rsplit_once('/')
                    .map(|(parent, _)| parent.to_string())
                    .unwrap_or_default();
                let parent_disk = self.parent_disk_at(&stored_rel);
                let staging_leaf = format!("{}-copy.{}", prefix, crate::private::new_id());
                let staging_rel = if parent_logical.is_empty() {
                    staging_leaf.clone()
                } else {
                    format!("{parent_logical}/{staging_leaf}")
                };
                let mut staging_inner = self.inner.clone();
                staging_inner.copy = Some((src_root, staging_rel.clone()));
                staging_inner.staging_root = Some(staging_rel.clone());
                // Private rows created inside the staging tree are tracked
                // by id from the start, root included (see
                // `remove_staging_rows`).
                let staging_row_ids = Arc::new(Mutex::new(BTreeSet::new()));
                staging_inner.staging_row_ids = Some(staging_row_ids.clone());
                // Open the parent folder before the staging tree exists:
                // cleanup keeps this handle, so a later rename of the
                // parent cannot strand the staging tree at its old path.
                let staging_parent = match open_temp_dir(&parent_disk) {
                    Ok(dir) => Arc::new(dir),
                    Err(e) => return Err(e),
                };
                // Create the holder the staging root is sealed into at
                // publish (see `seal_staging_in_holder`) before the
                // staging tree exists, through the parent handle: an
                // empty reserved directory beside the staging root,
                // unaddressable by any other Luna request. If creating
                // it fails, nothing else has been created yet.
                let staging_holder_leaf =
                    format!("{staging_leaf}-hold.{}", crate::private::new_id());
                let staging_holder_handle =
                    match mkdir_at_open(&staging_parent, &staging_holder_leaf) {
                        Ok(handle) => handle,
                        Err(e) => return Err(e),
                    };
                // The holder lives beside the destination for the
                // whole copy and the staging tree is sealed into it at
                // publish: put it owner-only through its own handle so
                // no other writer can create, list or replace entries
                // inside it while the tree sits there, and require
                // that isolation to verify before the staging tree is
                // created. On a mode-synthesizing mount (FAT/exFAT)
                // the reserved random holder name verified by handle
                // is the isolation instead (see
                // `mode_synthesized_isolation`). A mount where neither
                // verifies fails closed here: remove the still-empty
                // holder and refuse to stage, rather than relying on
                // the identity checks at sealing and publishing alone
                // -- those check the entry by name, and a writer
                // inside the holder can replace it after the check
                // while the no-overwrite moves protect only the
                // destination name.
                if !staging_isolation_verified(
                    &staging_holder_handle,
                    identity_of_handle(&staging_holder_handle),
                    &staging_holder_leaf,
                ) {
                    tracing::warn!(dest = %rel, "the folder COPY staging holder is not verifiably isolated on this filesystem; refusing to stage");
                    let _ = remove_empty_dir_at_verified(
                        &staging_parent,
                        &staging_holder_leaf,
                        identity_of_handle(&staging_holder_handle),
                    );
                    return Err(FsError::GeneralFailure);
                }
                // Create the root through that same handle, not by path:
                // a concurrent replacement of the parent between the open
                // and a by-path create would put the tree in the
                // replacement folder, out of reach of the cleanup handle.
                let (staging_leaf_on_disk, staging_root_handle) = match staging_inner
                    .create_staging_dir_at(&staging_parent, &staging_rel, &staging_leaf)
                {
                    Ok(created) => created,
                    Err(e) => {
                        // Partial creation cleans up after itself (the
                        // created directory and, for a private root, its
                        // registry row are gone before the error returns,
                        // rolled back through the connection that
                        // inserted the row); remove the empty holder as
                        // well, so a failed root create leaves nothing
                        // of this request on disk. The original folder
                        // was never moved; the buffered walk stays
                        // pending for teardown to discard.
                        let _ = remove_empty_dir_at_verified(
                            &staging_parent,
                            &staging_holder_leaf,
                            identity_of_handle(&staging_holder_handle),
                        );
                        // A rollback that still failed (for example
                        // `EMFILE` while the parent and holder
                        // descriptors above were live) gets one more
                        // attempt with those descriptors released: the
                        // tracked staging rows are removed by id only
                        // after both handles drop here, and a failure
                        // is reported, never swallowed.
                        drop(staging_holder_handle);
                        drop(staging_parent);
                        let tracked_ids = staging_row_ids
                            .lock()
                            .map(|ids| ids.clone())
                            .unwrap_or_default();
                        if let Err(cleanup_err) =
                            crate::private::remove_by_ids(&self.inner.root, &tracked_ids)
                        {
                            tracing::warn!(error = ?cleanup_err, dest = %rel, "could not remove staging rows after a failed staging root create");
                        }
                        return Err(e);
                    }
                };
                let staging_disk = parent_disk.join(&staging_leaf_on_disk);
                let staging_root = Arc::new(staging_root_handle);
                // Anchor the staging handle to the root directory just
                // created: every child the walk builds from here is
                // created and copied through this handle, never by
                // resolving the staging pathname (see
                // `JailedFs::staging_dir_handle`).
                staging_inner.staging_anchor = Some(staging_root.clone());
                let staging_holder = Arc::new(staging_holder_handle);
                // Capture both identities through open handles, not by
                // path: publish later requires the recorded parent
                // path to still name this folder and the staging root
                // to still be this exact entry, so a parent moved after
                // this point cannot publish over stale paths. The
                // staging root identity comes from `fstat` on the handle
                // opened at creation, never from a by-name lookup at the
                // leaf, so a replacement swapped in at the leaf between
                // creation and this point is not recorded as ours.
                let staging_parent_identity = identity_of_handle(&staging_parent);
                let staging_identity = identity_of_handle(&staging_root);
                let staging_holder_identity = identity_of_handle(&staging_holder);
                match self.copy_backup.lock() {
                    Ok(mut backup) => {
                        *backup = Some(DirCopyBackup {
                            dest_rel: rel.clone(),
                            stored_rel,
                            staging_rel: staging_rel.clone(),
                            staging_disk,
                            staging_parent,
                            staging_leaf: staging_leaf_on_disk,
                            staging_root,
                            staging_holder,
                            staging_holder_leaf,
                            staging_holder_identity,
                            staging_holder_foreign_from_dest: Arc::new(Mutex::new(false)),
                            staging_parent_identity,
                            staging_identity,
                            dest_identity,
                            inner: staging_inner,
                            staging_row_ids,
                        });
                    }
                    Err(e) => {
                        // Recording the backup failed, so no teardown
                        // will ever settle this staging tree. Remove
                        // the request-owned tree, the empty holder and
                        // every private row created under the staging
                        // paths now, before returning.
                        tracing::warn!(error = ?e, dest = %rel, "could not record a folder COPY staging tree; discarding it");
                        let _ = remove_tree_at_verified(
                            &staging_parent,
                            &staging_leaf_on_disk,
                            staging_identity,
                        );
                        let _ = remove_empty_dir_at_verified(
                            &staging_parent,
                            &staging_holder_leaf,
                            staging_holder_identity,
                        );
                        let ids = staging_row_ids
                            .lock()
                            .map(|ids| ids.clone())
                            .unwrap_or_default();
                        // Release the staging descriptors before
                        // reopening the drive database for the row
                        // removal, and report a failure instead of
                        // swallowing it.
                        drop(staging_root);
                        drop(staging_holder);
                        drop(staging_parent);
                        if let Err(cleanup_err) =
                            crate::private::remove_by_ids(&self.inner.root, &ids)
                        {
                            tracing::warn!(error = ?cleanup_err, dest = %rel, "could not remove staging rows while discarding an unrecorded staging tree");
                        }
                        return Err(FsError::GeneralFailure);
                    }
                }
                if let Ok(mut failed) = self.copy_failed.lock() {
                    *failed = false;
                }
                self.note_landed(&staging_rel);
                return Ok(());
            }
            let result = async {
                self.flush_pending_under(&rel)?;
                self.require_cap(&rel, CAP_UPLOAD)?;
                self.inner.create_dir(path).await?;
                self.note_landed(&rel);
                Ok::<(), FsError>(())
            }
            .await;
            if result.is_err() && self.copy_backup_active() {
                self.mark_copy_failed();
            }
            result
        })
    }

    fn remove_dir<'a>(&'a self, path: &'a DavPath) -> FsFuture<'a, ()> {
        Box::pin(async move {
            let rel = match Self::rel(path) {
                Ok(rel) => rel,
                Err(e) => {
                    self.note_copy_failure();
                    return Err(e);
                }
            };
            let result = self
                .buffer_remove(&rel)
                .and_then(|()| self.commit_standalone_delete(&rel));
            if result.is_err() {
                self.note_copy_failure();
            }
            result
        })
    }

    fn remove_file<'a>(&'a self, path: &'a DavPath) -> FsFuture<'a, ()> {
        Box::pin(async move {
            let rel = match Self::rel(path) {
                Ok(rel) => rel,
                Err(e) => {
                    self.note_copy_failure();
                    return Err(e);
                }
            };
            let result = self
                .buffer_remove(&rel)
                .and_then(|()| self.commit_standalone_delete(&rel));
            if result.is_err() {
                self.note_copy_failure();
            }
            result
        })
    }

    fn rename<'a>(&'a self, from: &'a DavPath, to: &'a DavPath) -> FsFuture<'a, ()> {
        Box::pin(async move { self.move_guarded(from, to).await })
    }

    fn copy<'a>(&'a self, from: &'a DavPath, to: &'a DavPath) -> FsFuture<'a, ()> {
        Box::pin(async move { self.copy_guarded(from, to).await })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;

    #[test]
    fn jail_rejects_symlink_escape() {
        let root = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        std::fs::write(outside.path().join("secret.txt"), b"secret").unwrap();
        symlink(outside.path(), root.path().join("escape")).unwrap();
        let fs = JailedFs::new(root.path());
        let err = resolve_child_nofollow(root.path(), "escape/secret.txt").unwrap_err();
        assert!(matches!(err, PathError::Escape));
        drop(fs);
    }

    /// An adopted drive (marker + microdb + drives row) so trash/layout
    /// helpers work, plus the db handle GrantFs checks grants against.
    struct Fixture {
        _dir: tempfile::TempDir,
        root: PathBuf,
        db: Arc<crate::Db>,
        drive_id: String,
    }

    fn fixture() -> Fixture {
        fixture_named("drive-1")
    }

    fn fixture_named(drive_id: &str) -> Fixture {
        let dir = tempfile::tempdir().unwrap();
        let conn = crate::db::open(&dir.path().join("luna.db")).unwrap();
        let drive_id = drive_id.to_string();
        let root = dir.path().join("drive");
        std::fs::create_dir_all(&root).unwrap();
        let marker = luna_core::marker::Marker::new(&drive_id, "Test");
        let prefix = luna_core::marker::pick_prefix(&root).unwrap();
        crate::drives::drive_db::create(&root, &marker, &prefix).unwrap();
        crate::db::upsert_drive(
            &conn,
            &drive_id,
            "Test",
            "as_is",
            "ext4",
            "sdz",
            root.to_str().unwrap(),
        )
        .unwrap();
        Fixture {
            _dir: dir,
            root,
            db: Arc::new(crate::Db::new(conn)),
            drive_id,
        }
    }

    fn davpath(rel: &str) -> DavPath {
        DavPath::new(&format!("/{rel}")).unwrap()
    }

    fn admin() -> CurrentUser {
        CurrentUser {
            id: "admin-1".into(),
            username: "admin".into(),
            role: "admin".into(),
        }
    }

    fn member(id: &str) -> CurrentUser {
        CurrentUser {
            id: id.into(),
            username: id.into(),
            role: "user".into(),
        }
    }

    fn grant(fx: &Fixture, user_id: &str, path: &str, caps: crate::access::Caps) {
        let conn = fx.db.lock().unwrap();
        crate::db::insert_access_member(
            &conn,
            &crate::db::AccessMemberRow {
                id: format!("g-{user_id}-{}", path.replace('/', "_")),
                subject_kind: crate::access::KIND_PATH.into(),
                drive_id: fx.drive_id.clone(),
                path: path.into(),
                album_id: String::new(),
                user_id: user_id.into(),
                caps,
                created_by: "test".into(),
            },
        )
        .unwrap();
    }

    fn link(fx: &Fixture, id: &str, path: &str) {
        let conn = fx.db.lock().unwrap();
        crate::db::insert_access_link(
            &conn,
            &crate::db::AccessLinkRow {
                id: id.into(),
                token_hash: format!("hash-{id}"),
                token: String::new(),
                subject_kind: crate::access::KIND_PATH.into(),
                drive_id: fx.drive_id.clone(),
                path: path.into(),
                album_id: String::new(),
                caps: CAP_VIEW,
                password_hash: String::new(),
                expires_at: None,
                created_by: "test".into(),
                created_at: 0,
            },
        )
        .unwrap();
    }

    fn member_paths(fx: &Fixture, user_id: &str) -> Vec<String> {
        let conn = fx.db.lock().unwrap();
        crate::db::list_access_members_for_user(&conn, user_id)
            .unwrap()
            .into_iter()
            .map(|r| r.path)
            .collect()
    }

    /// View on `docs/`, upload-only on `drop/`: the destination exists but
    /// is invisible, so dav-server never deletes it first. COPY must still
    /// refuse rather than clobber `payroll.pdf`.
    #[tokio::test]
    async fn grantfs_copy_never_overwrites_invisible_destination() {
        let fx = fixture();
        std::fs::create_dir_all(fx.root.join("docs")).unwrap();
        std::fs::create_dir_all(fx.root.join("drop")).unwrap();
        std::fs::write(fx.root.join("docs/a.txt"), b"a").unwrap();
        std::fs::write(fx.root.join("drop/payroll.pdf"), b"payroll").unwrap();
        grant(&fx, "sam", "docs", CAP_VIEW);
        grant(&fx, "sam", "drop", CAP_UPLOAD);
        let fs = GrantFs::new(&fx.root, member("sam"), fx.drive_id.clone(), fx.db.clone());

        let err = fs
            .copy(&davpath("docs/a.txt"), &davpath("drop/payroll.pdf"))
            .await
            .unwrap_err();
        assert_eq!(err, FsError::Exists);
        assert_eq!(
            std::fs::read(fx.root.join("drop/payroll.pdf")).unwrap(),
            b"payroll"
        );
    }

    /// Same hole through MOVE: full access on `docs/`, upload-only on
    /// `drop/` — the existing destination must survive.
    #[tokio::test]
    async fn grantfs_move_never_overwrites_invisible_destination() {
        let fx = fixture();
        std::fs::create_dir_all(fx.root.join("docs")).unwrap();
        std::fs::create_dir_all(fx.root.join("drop")).unwrap();
        std::fs::write(fx.root.join("docs/a.txt"), b"a").unwrap();
        std::fs::write(fx.root.join("drop/payroll.pdf"), b"payroll").unwrap();
        grant(&fx, "sam", "docs", crate::access::CAP_ALL);
        grant(&fx, "sam", "drop", CAP_UPLOAD);
        let fs = GrantFs::new(&fx.root, member("sam"), fx.drive_id.clone(), fx.db.clone());

        let err = fs
            .rename(&davpath("docs/a.txt"), &davpath("drop/payroll.pdf"))
            .await
            .unwrap_err();
        assert_eq!(err, FsError::Exists);
        assert_eq!(
            std::fs::read(fx.root.join("drop/payroll.pdf")).unwrap(),
            b"payroll"
        );
        assert!(fx.root.join("docs/a.txt").exists());
    }

    /// A MOVE/COPY into a writable folder still works when the destination
    /// does not exist.
    #[tokio::test]
    async fn grantfs_move_into_writable_destination_still_works() {
        let fx = fixture();
        std::fs::create_dir_all(fx.root.join("docs")).unwrap();
        std::fs::create_dir_all(fx.root.join("drop")).unwrap();
        std::fs::write(fx.root.join("docs/a.txt"), b"a").unwrap();
        grant(&fx, "sam", "docs", crate::access::CAP_ALL);
        grant(&fx, "sam", "drop", crate::access::CAP_ALL);
        let fs = GrantFs::new(&fx.root, member("sam"), fx.drive_id.clone(), fx.db.clone());

        fs.rename(&davpath("docs/a.txt"), &davpath("drop/new.txt"))
            .await
            .unwrap();
        assert_eq!(std::fs::read(fx.root.join("drop/new.txt")).unwrap(), b"a");
        assert!(!fx.root.join("docs/a.txt").exists());
    }

    /// DELETE goes through `delete_to_trash`: the entry lands in the real
    /// `{prefix}-trash` dir with metadata, and grants on the path die.
    #[tokio::test]
    async fn grantfs_delete_routes_to_trash_and_revokes_grants() {
        let fx = fixture();
        std::fs::write(fx.root.join("gone.txt"), b"x").unwrap();
        grant(&fx, "sam", "gone.txt", crate::access::CAP_ALL);
        let fs = GrantFs::new(&fx.root, admin(), fx.drive_id.clone(), fx.db.clone());

        fs.remove_file(&davpath("gone.txt")).await.unwrap();

        // Removes are buffered into one trash entry per request; dropping
        // the per-request fs runs the actual move.
        drop(fs);
        assert!(!fx.root.join("gone.txt").exists());
        let prefix = crate::drives::drive_db::prefix_for(&fx.root).unwrap();
        let trash = fx.root.join(format!("{prefix}-trash"));
        let entries: Vec<String> = std::fs::read_dir(&trash)
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        let entry = entries
            .iter()
            .find(|n| n.ends_with("-gone.txt"))
            .expect("deleted file should land in trash");
        // Trash metadata records the origin under the API alias.
        let conn = fx.db.lock().unwrap();
        let origin =
            crate::files::trash_original_path(&conn, &fx.drive_id, &format!(".luna-trash/{entry}"))
                .unwrap();
        assert_eq!(origin.as_deref(), Some("gone.txt"));
        // "Trash is a revoke": the member grant on the deleted path is gone.
        assert!(
            crate::db::list_access_members_for_user(&conn, "sam")
                .unwrap()
                .is_empty()
        );
    }

    /// A private folder shows up over DAV under its real name for its owner,
    /// is invisible to everyone else (Admins included), and renames and
    /// moves keep it private.
    #[tokio::test]
    async fn grantfs_serves_private_items_to_their_owner_only() {
        use futures_util::StreamExt;
        let fx = fixture();
        {
            let conn = fx.db.lock().unwrap();
            crate::db::insert_user(&conn, "admin-1", "admin", "Admin", "hash", "admin").unwrap();
            crate::db::insert_user(&conn, "sam", "sam", "Sam", "hash", "user").unwrap();
        }
        std::fs::create_dir_all(fx.root.join("docs")).unwrap();
        std::fs::create_dir_all(fx.root.join("elsewhere")).unwrap();
        {
            let conn = fx.db.lock().unwrap();
            crate::files::mkdir_as(&conn, &fx.drive_id, "docs/Diary", Some("sam")).unwrap();
        }
        let disk = crate::private::disk_leaf(&fx.root, "docs/Diary").unwrap();
        std::fs::write(
            fx.root.join("docs").join(&disk).join("entry.txt"),
            b"dear diary",
        )
        .unwrap();
        grant(&fx, "sam", "docs", crate::access::CAP_ALL);
        grant(&fx, "sam", "elsewhere", crate::access::CAP_ALL);

        let names = |fs: &GrantFs, dir: &str| {
            let fs = fs.clone();
            let dir = dir.to_string();
            async move {
                let mut stream = fs
                    .read_dir(&davpath(&dir), dav_server::fs::ReadDirMeta::None)
                    .await
                    .unwrap();
                let mut out = Vec::new();
                while let Some(Ok(ent)) = stream.next().await {
                    out.push(String::from_utf8_lossy(&ent.name()).into_owned());
                }
                out
            }
        };
        let sam_fs = GrantFs::new(&fx.root, member("sam"), fx.drive_id.clone(), fx.db.clone());
        assert_eq!(names(&sam_fs, "docs").await, vec!["Diary"]);
        let admin_fs = GrantFs::new(&fx.root, admin(), fx.drive_id.clone(), fx.db.clone());
        assert!(names(&admin_fs, "docs").await.is_empty());
        assert!(admin_fs.metadata(&davpath("docs/Diary")).await.is_err());
        let read = OpenOptions {
            read: true,
            ..Default::default()
        };
        let mut f = sam_fs
            .open(&davpath("docs/Diary/entry.txt"), read)
            .await
            .unwrap();
        assert_eq!(f.read_bytes(64).await.unwrap().as_ref(), b"dear diary");

        // Moving it keeps its disk entry and re-keys the row.
        sam_fs
            .rename(&davpath("docs/Diary"), &davpath("elsewhere/Journal"))
            .await
            .unwrap();
        assert!(crate::private::item_at(&fx.root, "docs/Diary").is_none());
        assert_eq!(
            crate::private::item_at(&fx.root, "elsewhere/Journal").map(|i| i.owner),
            Some("sam".into())
        );
        assert!(fx.root.join("elsewhere").join(&disk).exists());
    }

    /// A same-folder rename of a private item keeps its one disk entry:
    /// the substituted destination leaf is the source's own opaque
    /// name, so there is no disk move to make, only the row to re-key.
    #[tokio::test]
    async fn grantfs_private_item_renames_within_its_folder() {
        let fx = fixture();
        {
            let conn = fx.db.lock().unwrap();
            crate::db::insert_user(&conn, "admin-1", "admin", "Admin", "hash", "admin").unwrap();
            crate::db::insert_user(&conn, "sam", "sam", "Sam", "hash", "user").unwrap();
            std::fs::create_dir_all(fx.root.join("docs")).unwrap();
            crate::files::mkdir_as(&conn, &fx.drive_id, "docs/Diary", Some("sam")).unwrap();
        }
        let disk = crate::private::disk_leaf(&fx.root, "docs/Diary").unwrap();
        std::fs::write(
            fx.root.join("docs").join(&disk).join("entry.txt"),
            b"dear diary",
        )
        .unwrap();
        grant(&fx, "sam", "docs", crate::access::CAP_ALL);
        let sam_fs = GrantFs::new(&fx.root, member("sam"), fx.drive_id.clone(), fx.db.clone());

        sam_fs
            .rename(&davpath("docs/Diary"), &davpath("docs/Journal"))
            .await
            .unwrap();

        assert!(crate::private::item_at(&fx.root, "docs/Diary").is_none());
        assert_eq!(
            crate::private::item_at(&fx.root, "docs/Journal").map(|i| i.owner),
            Some("sam".to_string())
        );
        assert_eq!(
            std::fs::read(fx.root.join("docs").join(&disk).join("entry.txt")).unwrap(),
            b"dear diary"
        );
    }

    /// On a case-insensitive drive, renaming a private item to a name
    /// that folds to a different private sibling's name must refuse:
    /// private items sit on disk under opaque names, so the plain
    /// filesystem checks cannot see the collision.
    #[test]
    fn private_rename_to_case_variant_of_private_sibling_refused_on_exfat() {
        let fx = fixture();
        force_exfat(&fx);
        {
            let conn = fx.db.lock().unwrap();
            crate::db::insert_user(&conn, "admin-1", "admin", "Admin", "hash", "admin").unwrap();
            crate::db::insert_user(&conn, "sam", "sam", "Sam", "hash", "user").unwrap();
            std::fs::create_dir_all(fx.root.join("docs")).unwrap();
            crate::files::mkdir_as(&conn, &fx.drive_id, "docs/Diary", Some("sam")).unwrap();
            crate::files::mkdir_as(&conn, &fx.drive_id, "docs/Journal", Some("sam")).unwrap();
            crate::files::mkdir_as(&conn, &fx.drive_id, "docs/\u{3c2}ecret", Some("sam")).unwrap();
        }
        let fs = JailedFs::new(&fx.root);

        assert_eq!(
            fs.rename_rel("docs/Diary", "docs/JOURNAL"),
            Err(FsError::Exists)
        );
        // The Greek sigma pair collides the same way on exFAT: U+03C3 and
        // U+03C2 uppercase to the same letter, so a sibling under either
        // spelling blocks a rename to the other.
        assert_eq!(
            fs.rename_rel("docs/Diary", "docs/\u{3c3}ecret"),
            Err(FsError::Exists)
        );

        assert!(crate::private::item_at(&fx.root, "docs/Diary").is_some());
        assert!(crate::private::item_at(&fx.root, "docs/Journal").is_some());
        assert!(crate::private::item_at(&fx.root, "docs/JOURNAL").is_none());
        assert!(crate::private::item_at(&fx.root, "docs/\u{3c2}ecret").is_some());
        assert!(crate::private::item_at(&fx.root, "docs/\u{3c3}ecret").is_none());
    }

    /// A symlink standing in another folder under the private item's
    /// opaque disk name, pointing at the item itself, must not satisfy
    /// the same-folder shortcut: the rename refuses instead of silently
    /// re-keying the row while the entry stays where it was.
    #[test]
    fn private_rename_with_symlink_at_destination_disk_entry_refused() {
        let fx = fixture();
        {
            let conn = fx.db.lock().unwrap();
            crate::db::insert_user(&conn, "admin-1", "admin", "Admin", "hash", "admin").unwrap();
            crate::db::insert_user(&conn, "sam", "sam", "Sam", "hash", "user").unwrap();
            std::fs::create_dir_all(fx.root.join("docs")).unwrap();
            std::fs::create_dir_all(fx.root.join("elsewhere")).unwrap();
            crate::files::mkdir_as(&conn, &fx.drive_id, "docs/Diary", Some("sam")).unwrap();
        }
        let disk = crate::private::disk_leaf(&fx.root, "docs/Diary").unwrap();
        let source_disk = fx.root.join("docs").join(&disk);
        symlink(&source_disk, fx.root.join("elsewhere").join(&disk)).unwrap();
        let fs = JailedFs::new(&fx.root);

        assert_eq!(
            fs.rename_rel("docs/Diary", "elsewhere/Journal"),
            Err(FsError::Exists)
        );

        assert!(crate::private::item_at(&fx.root, "docs/Diary").is_some());
        assert!(crate::private::item_at(&fx.root, "elsewhere/Journal").is_none());
        assert!(source_disk.is_dir());
        assert!(
            std::fs::symlink_metadata(fx.root.join("elsewhere").join(&disk))
                .unwrap()
                .file_type()
                .is_symlink()
        );
    }

    /// [`same_stored_entry`] follows no symlink at the leaf: only the
    /// same parent, the same leaf name and the same entry identity pass.
    #[test]
    fn same_stored_entry_requires_same_parent_leaf_and_identity() {
        let dir = tempfile::tempdir().unwrap();
        let one = dir.path().join("one");
        let two = dir.path().join("two");
        std::fs::create_dir(&one).unwrap();
        std::fs::create_dir(&two).unwrap();
        let entry = one.join("entry");
        std::fs::create_dir(&entry).unwrap();
        symlink(&entry, two.join("entry")).unwrap();
        symlink(&entry, one.join("link")).unwrap();
        let other = one.join("other");
        std::fs::create_dir(&other).unwrap();

        assert!(same_stored_entry(&entry, &entry));
        assert!(!same_stored_entry(&entry, &two.join("entry")));
        assert!(!same_stored_entry(&entry, &one.join("link")));
        assert!(!same_stored_entry(&entry, &other));
    }

    /// [`stored_entry_for_resolved`] resolves each component by
    /// identity from the drive root: an alias spelling of the parent
    /// still yields the stored leaf name.
    #[test]
    fn stored_entry_for_resolved_finds_stored_leaf_through_alias_parent() {
        let dir = tempfile::tempdir().unwrap();
        let stored_dir = dir.path().join("docs");
        std::fs::create_dir(&stored_dir).unwrap();
        let stored = stored_dir.join("Diary.txt");
        std::fs::write(&stored, b"dear diary").unwrap();
        symlink(&stored_dir, dir.path().join("alias")).unwrap();
        let via_alias = dir.path().join("alias").join("Diary.txt");

        assert_eq!(
            stored_entry_for_resolved(dir.path(), &via_alias),
            Some(stored_dir.canonicalize().unwrap().join("Diary.txt"))
        );
    }

    /// An aliased middle component resolves to its stored name too,
    /// not just the leaf: the walk replaces every alias component on
    /// the way down from the drive root.
    #[test]
    fn stored_entry_for_resolved_finds_stored_path_through_alias_middle() {
        let dir = tempfile::tempdir().unwrap();
        let stored_dir = dir.path().join("docs").join("Sub");
        std::fs::create_dir_all(&stored_dir).unwrap();
        let stored = stored_dir.join("Diary.txt");
        std::fs::write(&stored, b"dear diary").unwrap();
        symlink(dir.path().join("docs"), dir.path().join("alias")).unwrap();
        let via_alias_middle = dir.path().join("alias/Sub/Diary.txt");

        assert_eq!(
            stored_entry_for_resolved(dir.path(), &via_alias_middle),
            Some(stored_dir.canonicalize().unwrap().join("Diary.txt"))
        );
        assert_eq!(
            stored_entry_for_resolved(dir.path(), &dir.path().join("alias/missing.txt")),
            None,
            "a component with no matching entry fails the whole walk"
        );
    }

    /// DAV copies a folder as a create plus its children; a private folder
    /// must still come out private, children and nested private items too.
    #[tokio::test]
    async fn grantfs_folder_copy_keeps_private_folders_private() {
        let fx = fixture();
        {
            let conn = fx.db.lock().unwrap();
            crate::db::insert_user(&conn, "admin-1", "admin", "Admin", "hash", "admin").unwrap();
            crate::db::insert_user(&conn, "sam", "sam", "Sam", "hash", "user").unwrap();
            crate::files::mkdir_as(&conn, &fx.drive_id, "Vault", Some("sam")).unwrap();
        }
        grant(&fx, "sam", "", crate::access::CAP_ALL);
        let sam_fs = GrantFs::new(&fx.root, member("sam"), fx.drive_id.clone(), fx.db.clone())
            .with_copy(Some(("Vault".into(), "Vault copy".into())));
        sam_fs.create_dir(&davpath("Vault copy")).await.unwrap();
        assert!(!fx.root.join("Vault copy").exists());
        // The copy builds under its staging tree and publishes (re-keying
        // the private row to the destination) only when the request fs
        // is dropped and the whole copy is known to have succeeded.
        drop(sam_fs);
        assert_eq!(
            crate::private::item_at(&fx.root, "Vault copy").map(|i| i.owner),
            Some("sam".into())
        );
        assert!(!fx.root.join("Vault copy").exists());
        // The Admin can't see the copy any more than the original.
        let admin_fs = GrantFs::new(&fx.root, admin(), fx.drive_id.clone(), fx.db.clone());
        assert!(admin_fs.metadata(&davpath("Vault copy")).await.is_err());
    }

    /// A DAV rename retargets member/link subject rows — a grant on the old
    /// path must follow the file instead of resurrecting onto the next
    /// occupant of the name.
    #[tokio::test]
    async fn grantfs_rename_repaths_member_grants() {
        let fx = fixture();
        std::fs::create_dir_all(fx.root.join("docs/sub")).unwrap();
        std::fs::write(fx.root.join("docs/sub/f.txt"), b"f").unwrap();
        grant(&fx, "sam", "docs", CAP_VIEW);
        grant(&fx, "sam", "docs/sub", CAP_VIEW);
        let fs = GrantFs::new(&fx.root, admin(), fx.drive_id.clone(), fx.db.clone());

        fs.rename(&davpath("docs"), &davpath("moved"))
            .await
            .unwrap();

        let mut paths = member_paths(&fx, "sam");
        paths.sort();
        assert_eq!(paths, vec!["moved".to_string(), "moved/sub".to_string()]);
    }

    /// `MKCOL .luna-trash` (at any depth) would create a real dir shadowing
    /// the API alias — refuse it, and refuse rename/copy into it too.
    #[tokio::test]
    async fn grantfs_rejects_trash_alias_paths() {
        let fx = fixture();
        std::fs::create_dir_all(fx.root.join("docs")).unwrap();
        std::fs::write(fx.root.join("docs/a.txt"), b"a").unwrap();
        let fs = GrantFs::new(&fx.root, admin(), fx.drive_id.clone(), fx.db.clone());

        assert_eq!(
            fs.create_dir(&davpath(".luna-trash")).await.unwrap_err(),
            FsError::Forbidden
        );
        assert_eq!(
            fs.create_dir(&davpath("docs/.luna-trash"))
                .await
                .unwrap_err(),
            FsError::Forbidden
        );
        assert!(
            fs.rename(&davpath("docs/a.txt"), &davpath(".luna-trash/a.txt"))
                .await
                .is_err()
        );
        assert!(
            fs.copy(&davpath("docs/a.txt"), &davpath("docs/.luna-trash"))
                .await
                .is_err()
        );
        assert!(fx.root.join("docs/a.txt").exists());
        assert!(!fx.root.join(".luna-trash").exists());
    }

    fn trash_entries(root: &Path) -> Vec<String> {
        let prefix = crate::drives::drive_db::prefix_for(root).unwrap();
        let trash = root.join(format!("{prefix}-trash"));
        match std::fs::read_dir(&trash) {
            Ok(read) => read
                .filter_map(|e| e.ok())
                .map(|e| e.file_name().to_string_lossy().into_owned())
                .collect(),
            Err(_) => Vec::new(),
        }
    }

    /// A recursive DELETE (children first, the directory last — the order
    /// dav-server's `delete_items` uses) must land as ONE trash entry for
    /// the requested path, not a scatter of per-child entries.
    #[tokio::test]
    async fn grantfs_delete_tree_lands_as_one_trash_entry() {
        let fx = fixture();
        std::fs::create_dir_all(fx.root.join("a/sub")).unwrap();
        std::fs::write(fx.root.join("a/f.txt"), b"f").unwrap();
        std::fs::write(fx.root.join("a/sub/g.txt"), b"g").unwrap();
        let fs = GrantFs::new(&fx.root, admin(), fx.drive_id.clone(), fx.db.clone());

        // The DELETE sets the walk root on its first listing; the last
        // `remove_dir` commits the whole tree while the request is live.
        use futures_util::StreamExt;
        let mut listed = fs
            .read_dir(&davpath("a"), ReadDirMeta::DataSymlink)
            .await
            .unwrap();
        while listed.next().await.is_some() {}
        fs.remove_file(&davpath("a/sub/g.txt")).await.unwrap();
        fs.remove_file(&davpath("a/f.txt")).await.unwrap();
        fs.remove_dir(&davpath("a/sub")).await.unwrap();
        fs.remove_dir(&davpath("a")).await.unwrap();

        assert!(
            !fx.root.join("a").exists(),
            "committed at the requested root"
        );
        drop(fs);

        assert!(!fx.root.join("a").exists());
        let entries = trash_entries(&fx.root);
        assert_eq!(entries.len(), 1, "one tree delete = one trash entry");
        assert!(
            entries[0].ends_with("-a"),
            "top-level dir trashed: {entries:?}"
        );
        // The whole subtree went with it.
        let trash = fx.root.join(format!(
            "{}-trash/{}",
            crate::drives::drive_db::prefix_for(&fx.root).unwrap(),
            entries[0]
        ));
        assert!(trash.join("sub/g.txt").exists());
        assert!(trash.join("f.txt").exists());
    }

    /// MOVE overwriting a visible destination: dav-server deletes the dest
    /// first (a buffered remove), then renames. The rename must flush the
    /// buffer — and the noreplace move must not clobber if it didn't.
    #[tokio::test]
    async fn grantfs_move_over_deleted_destination_works() {
        let fx = fixture();
        std::fs::create_dir_all(fx.root.join("docs")).unwrap();
        std::fs::create_dir_all(fx.root.join("drop")).unwrap();
        std::fs::write(fx.root.join("docs/a.txt"), b"a").unwrap();
        std::fs::write(fx.root.join("drop/existing.txt"), b"old").unwrap();
        grant(&fx, "sam", "docs", crate::access::CAP_ALL);
        grant(&fx, "sam", "drop", crate::access::CAP_ALL);
        let fs = GrantFs::new(&fx.root, member("sam"), fx.drive_id.clone(), fx.db.clone());

        fs.remove_file(&davpath("drop/existing.txt")).await.unwrap();
        fs.rename(&davpath("docs/a.txt"), &davpath("drop/existing.txt"))
            .await
            .unwrap();

        assert_eq!(
            std::fs::read(fx.root.join("drop/existing.txt")).unwrap(),
            b"a"
        );
        let entries = trash_entries(&fx.root);
        assert_eq!(entries.len(), 1);
        assert!(entries[0].ends_with("-existing.txt"));
    }

    /// An upload-only member can PUT a new name, but a second PUT onto the
    /// now-existing file is an edit, and a create_new open on an existing
    /// file fails atomically — never a silent clobber.
    #[tokio::test]
    async fn grantfs_upload_only_member_cannot_overwrite() {
        let fx = fixture();
        std::fs::create_dir_all(fx.root.join("drop")).unwrap();
        grant(&fx, "sam", "drop", CAP_UPLOAD);
        let fs = GrantFs::new(&fx.root, member("sam"), fx.drive_id.clone(), fx.db.clone());

        let create_put = || OpenOptions {
            write: true,
            create: true,
            truncate: true,
            ..Default::default()
        };
        fs.open(&davpath("drop/new.txt"), create_put())
            .await
            .unwrap();
        assert_eq!(std::fs::read(fx.root.join("drop/new.txt")).unwrap(), b"");

        // Exists now: rewriting needs CAP_EDIT, which an upload grant lacks.
        assert_eq!(
            fs.open(&davpath("drop/new.txt"), create_put())
                .await
                .unwrap_err(),
            FsError::Forbidden
        );
        // Exclusive create on an existing file fails instead of truncating.
        assert_eq!(
            fs.open(
                &davpath("drop/new.txt"),
                OpenOptions {
                    write: true,
                    create_new: true,
                    ..Default::default()
                }
            )
            .await
            .unwrap_err(),
            FsError::Exists
        );
    }

    /// The raw jailed fs never clobbers either: rename and copy onto an
    /// existing destination fail instead of replacing it.
    #[tokio::test]
    async fn jailedfs_rename_and_copy_never_clobber() {
        let root = tempfile::tempdir().unwrap();
        std::fs::write(root.path().join("a.txt"), b"a").unwrap();
        std::fs::write(root.path().join("b.txt"), b"b").unwrap();
        let fs = JailedFs::new(root.path());

        assert_eq!(
            fs.rename(&davpath("a.txt"), &davpath("b.txt"))
                .await
                .unwrap_err(),
            FsError::Exists
        );
        assert_eq!(
            fs.copy(&davpath("a.txt"), &davpath("b.txt"))
                .await
                .unwrap_err(),
            FsError::Exists
        );
        assert_eq!(std::fs::read(root.path().join("b.txt")).unwrap(), b"b");
        assert!(root.path().join("a.txt").exists());
    }

    /// A member with a deep grant can PROPFIND ancestor dirs to reach it,
    /// but those waypoints must not leak real sizes/mtimes — that would be
    /// an activity-timing oracle inside folders they cannot see.
    #[tokio::test]
    async fn grantfs_waypoint_ancestor_metadata_is_masked() {
        let fx = fixture();
        std::fs::create_dir_all(fx.root.join("family/photos")).unwrap();
        std::fs::write(fx.root.join("family/photos/a.txt"), b"a").unwrap();
        grant(&fx, "sam", "family/photos", CAP_VIEW);
        let fs = GrantFs::new(&fx.root, member("sam"), fx.drive_id.clone(), fx.db.clone());

        // The waypoint ancestor: dir type stays real, everything else masked.
        let meta = fs.symlink_metadata(&davpath("family")).await.unwrap();
        assert!(meta.is_dir());
        assert_eq!(meta.len(), 0);
        assert_eq!(meta.modified().unwrap(), SystemTime::UNIX_EPOCH);

        // The granted path reports real metadata.
        let real = std::fs::symlink_metadata(fx.root.join("family/photos")).unwrap();
        let meta = fs
            .symlink_metadata(&davpath("family/photos"))
            .await
            .unwrap();
        assert!(meta.is_dir());
        assert_eq!(meta.modified().unwrap(), real.modified().unwrap());

        // PROPFIND-style listing: `family` shows up in the root listing but
        // with masked entry metadata.
        use futures_util::StreamExt;
        let mut stream = fs
            .read_dir(&davpath(""), ReadDirMeta::DataSymlink)
            .await
            .unwrap();
        let mut found = false;
        while let Some(item) = stream.next().await {
            let ent = item.unwrap();
            if ent.name() == b"family" {
                found = true;
                let m = ent.metadata().await.unwrap();
                assert!(m.is_dir());
                assert_eq!(m.len(), 0);
                assert_eq!(m.modified().unwrap(), SystemTime::UNIX_EPOCH);
            }
        }
        assert!(found, "waypoint ancestor must still be listed");

        // Admins (and the grant inside it) see real metadata.
        let admin_fs = GrantFs::new(&fx.root, admin(), fx.drive_id.clone(), fx.db.clone());
        let meta = admin_fs.symlink_metadata(&davpath("family")).await.unwrap();
        assert_eq!(
            meta.modified().unwrap(),
            std::fs::symlink_metadata(fx.root.join("family"))
                .unwrap()
                .modified()
                .unwrap()
        );
    }

    /// A WebDAV path lands in the one canonical form REST, grants and
    /// private rows agree on: `a//b` and `a/./b` are `a/b`, while `\` and
    /// `..` are refused outright — never reinterpreted as separators.
    #[tokio::test]
    async fn dav_rel_uses_the_one_canonical_form() {
        let fx = fixture();
        std::fs::create_dir_all(fx.root.join("a")).unwrap();
        std::fs::write(fx.root.join("a/b.txt"), b"b").unwrap();
        let fs = GrantFs::new(&fx.root, admin(), fx.drive_id.clone(), fx.db.clone());

        for (raw, want) in [
            ("/a//b.txt", "a/b.txt"),
            ("/a/./b.txt", "a/b.txt"),
            ("/a/b.txt/", "a/b.txt"),
        ] {
            let p = DavPath::new(raw).unwrap();
            assert_eq!(JailedFs::rel(&p).unwrap(), want, "{raw}");
        }
        fs.symlink_metadata(&davpath("a//b.txt")).await.unwrap();

        // `\` stays refused outright — never a separator.
        if let Ok(p) = DavPath::new("/a\\b.txt") {
            assert!(JailedFs::rel(&p).is_err(), "a backslash must fail");
        }
        // DavPath resolves `..` when it parses, so `rel` only ever sees
        // the already-folded path — the escape can never reach us.
        for (raw, want) in [("/a/../b.txt", "b.txt"), ("/a//../b.txt", "b.txt")] {
            let p = DavPath::new(raw).unwrap();
            assert_eq!(JailedFs::rel(&p).unwrap(), want, "{raw}");
        }

        // The trash dir's real name is reserved over DAV, same as every
        // `.luna-*` internal — the API alias is the only way into trash.
        let prefix = crate::drives::drive_db::prefix_for(&fx.root).unwrap();
        let err = fs
            .symlink_metadata(&davpath(&format!("{prefix}-trash")))
            .await
            .unwrap_err();
        assert_eq!(err, FsError::NotFound);
        let err = fs
            .create_dir(&davpath(&format!("{prefix}-trash/x")))
            .await
            .unwrap_err();
        assert_eq!(err, FsError::Forbidden);
    }

    fn stage_form(fx: &Fixture, op: &str, rel: &str) {
        let conn = fx.db.lock().unwrap();
        crate::files::note_trash_form_staging_state(
            &conn,
            op,
            &fx.drive_id,
            rel,
            rel,
            "1-rsvp.lunaform",
            None,
            None,
            &[],
        )
        .unwrap();
    }

    /// A staged form in a folder cannot be moved out from under the Trash
    /// candidate that still holds its answers. The guard also covers
    /// descendants, so MOVE of the parent is refused as well.
    #[tokio::test]
    async fn grantfs_move_refuses_a_staged_form_descendant() {
        let fx = fixture();
        std::fs::create_dir_all(fx.root.join("docs")).unwrap();
        std::fs::write(fx.root.join("docs/rsvp.lunaform"), b"original").unwrap();
        stage_form(&fx, "op-dav-move", "docs/rsvp.lunaform");
        let fs = GrantFs::new(&fx.root, admin(), fx.drive_id.clone(), fx.db.clone());

        assert_eq!(
            fs.rename(&davpath("docs"), &davpath("moved"))
                .await
                .unwrap_err(),
            FsError::Forbidden
        );
        assert!(fx.root.join("docs/rsvp.lunaform").exists());
        assert!(!fx.root.join("moved").exists());
    }

    /// A recursive WebDAV DELETE walks children before their directory. Once
    /// a staged form refuses the delete, the error must reach the caller and
    /// teardown must not trash the siblings buffered earlier in the request.
    #[tokio::test]
    async fn grantfs_staged_delete_aborts_the_whole_tree() {
        let fx = fixture();
        std::fs::create_dir_all(fx.root.join("docs")).unwrap();
        std::fs::write(fx.root.join("docs/rsvp.lunaform"), b"original").unwrap();
        std::fs::write(fx.root.join("docs/other.txt"), b"other").unwrap();
        stage_form(&fx, "op-dav-delete", "docs/rsvp.lunaform");
        let fs = GrantFs::new(&fx.root, admin(), fx.drive_id.clone(), fx.db.clone());

        // dav-server lists a folder before walking its children; without the
        // listing this would be a standalone one-file DELETE.
        use futures_util::StreamExt;
        let mut listed = fs
            .read_dir(&davpath("docs"), ReadDirMeta::DataSymlink)
            .await
            .unwrap();
        while listed.next().await.is_some() {}
        fs.remove_file(&davpath("docs/other.txt")).await.unwrap();
        assert_eq!(
            fs.remove_file(&davpath("docs/rsvp.lunaform"))
                .await
                .unwrap_err(),
            FsError::Forbidden
        );
        assert_eq!(
            fs.remove_dir(&davpath("docs")).await.unwrap_err(),
            FsError::Forbidden
        );
        drop(fs);

        assert!(fx.root.join("docs/other.txt").exists());
        assert!(fx.root.join("docs/rsvp.lunaform").exists());
        assert!(
            trash_entries(&fx.root).is_empty(),
            "no sibling was trashed by a refused DELETE"
        );
    }

    /// A refused MOVE must not leave the destination in Trash. The source is
    /// checked before the buffered removal of the destination is committed,
    /// and the buffer is discarded on refusal.
    #[tokio::test]
    async fn grantfs_move_refuses_a_staged_form_without_trashing_the_destination() {
        let fx = fixture();
        std::fs::create_dir_all(fx.root.join("docs")).unwrap();
        std::fs::create_dir_all(fx.root.join("drop")).unwrap();
        std::fs::write(fx.root.join("docs/rsvp.lunaform"), b"original").unwrap();
        std::fs::write(fx.root.join("drop/existing.txt"), b"old").unwrap();
        stage_form(&fx, "op-dav-move-dest", "docs/rsvp.lunaform");
        let fs = GrantFs::new(&fx.root, admin(), fx.drive_id.clone(), fx.db.clone());

        // dav-server checks the MOVE source before removing the destination.
        fs.symlink_metadata(&davpath("docs/rsvp.lunaform"))
            .await
            .unwrap();
        fs.remove_file(&davpath("drop/existing.txt")).await.unwrap();
        assert_eq!(
            fs.rename(
                &davpath("docs/rsvp.lunaform"),
                &davpath("drop/existing.txt")
            )
            .await
            .unwrap_err(),
            FsError::Forbidden
        );
        drop(fs);

        assert_eq!(
            std::fs::read(fx.root.join("drop/existing.txt")).unwrap(),
            b"old",
            "the destination survived the refused MOVE"
        );
        assert!(fx.root.join("docs/rsvp.lunaform").exists());
        assert!(
            trash_entries(&fx.root).is_empty(),
            "the buffered removal was discarded"
        );
    }

    /// A form staged after the children were buffered is caught while the
    /// request is still live: the parent's remove returns the conflict and no
    /// sibling reaches Trash.
    #[tokio::test]
    async fn grantfs_tree_delete_propagates_a_late_staging_conflict() {
        let fx = fixture();
        std::fs::create_dir_all(fx.root.join("docs")).unwrap();
        std::fs::write(fx.root.join("docs/a.txt"), b"a").unwrap();
        std::fs::write(fx.root.join("docs/b.txt"), b"b").unwrap();
        let fs = GrantFs::new(&fx.root, admin(), fx.drive_id.clone(), fx.db.clone());

        use futures_util::StreamExt;
        let mut listed = fs
            .read_dir(&davpath("docs"), ReadDirMeta::DataSymlink)
            .await
            .unwrap();
        while listed.next().await.is_some() {}
        fs.remove_file(&davpath("docs/a.txt")).await.unwrap();
        fs.remove_file(&davpath("docs/b.txt")).await.unwrap();
        stage_form(&fx, "op-dav-late", "docs/b.txt");

        assert_eq!(
            fs.remove_dir(&davpath("docs")).await.unwrap_err(),
            FsError::Forbidden
        );
        drop(fs);
        assert!(fx.root.join("docs/a.txt").exists());
        assert!(fx.root.join("docs/b.txt").exists());
        assert!(trash_entries(&fx.root).is_empty());
    }

    /// Teardown re-checks staging over every buffered path, so a conflict in
    /// the narrow window after the last DAV call cannot trash only the
    /// siblings.
    #[tokio::test]
    async fn grantfs_teardown_never_trashes_half_a_staged_subtree() {
        let fx = fixture();
        std::fs::create_dir_all(fx.root.join("docs")).unwrap();
        std::fs::write(fx.root.join("docs/a.txt"), b"a").unwrap();
        std::fs::write(fx.root.join("docs/b.txt"), b"b").unwrap();
        let fs = GrantFs::new(&fx.root, admin(), fx.drive_id.clone(), fx.db.clone());

        use futures_util::StreamExt;
        let mut listed = fs
            .read_dir(&davpath("docs"), ReadDirMeta::DataSymlink)
            .await
            .unwrap();
        while listed.next().await.is_some() {}
        fs.remove_file(&davpath("docs/a.txt")).await.unwrap();
        fs.remove_file(&davpath("docs/b.txt")).await.unwrap();
        stage_form(&fx, "op-dav-teardown", "docs/b.txt");
        drop(fs);

        assert!(fx.root.join("docs/a.txt").exists());
        assert!(fx.root.join("docs/b.txt").exists());
        assert!(trash_entries(&fx.root).is_empty());
    }

    /// A PUT cannot rewrite a form whose answers are staged at a Trash
    /// candidate: expiry recovery would attach those answers to the new
    /// document's inode.
    #[tokio::test]
    async fn grantfs_put_refuses_a_staged_form() {
        let fx = fixture();
        std::fs::write(fx.root.join("rsvp.lunaform"), b"original").unwrap();
        stage_form(&fx, "op-dav-put", "rsvp.lunaform");
        let fs = GrantFs::new(&fx.root, admin(), fx.drive_id.clone(), fx.db.clone());

        let put = || OpenOptions {
            write: true,
            create: true,
            truncate: true,
            ..Default::default()
        };
        assert_eq!(
            fs.open(&davpath("rsvp.lunaform"), put()).await.unwrap_err(),
            FsError::Forbidden
        );
        assert_eq!(
            fs.open(
                &davpath("rsvp.lunaform"),
                OpenOptions {
                    write: true,
                    ..Default::default()
                }
            )
            .await
            .unwrap_err(),
            FsError::Forbidden
        );
        assert_eq!(
            std::fs::read(fx.root.join("rsvp.lunaform")).unwrap(),
            b"original"
        );
    }

    /// A PUT holds the file open while dav-server streams the body. If the
    /// delete starts staging after the open, the install at flush must refuse
    /// the write instead of overwriting the document recovery identifies by
    /// inode.
    #[tokio::test]
    async fn grantfs_put_staged_after_open_is_refused_at_install() {
        let fx = fixture();
        std::fs::write(fx.root.join("rsvp.lunaform"), b"original").unwrap();
        let fs = GrantFs::new(&fx.root, admin(), fx.drive_id.clone(), fx.db.clone());

        let mut file = fs
            .open(
                &davpath("rsvp.lunaform"),
                OpenOptions {
                    write: true,
                    create: true,
                    truncate: true,
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        file.write_bytes(Bytes::from_static(b"replacement"))
            .await
            .unwrap();
        stage_form(&fx, "op-dav-put-late", "rsvp.lunaform");

        assert_eq!(file.flush().await.unwrap_err(), FsError::Forbidden);
        drop(file);
        assert_eq!(
            std::fs::read(fx.root.join("rsvp.lunaform")).unwrap(),
            b"original"
        );
    }

    /// The ordinary case: the streamed body is installed on flush and leaves
    /// no temp file behind.
    #[tokio::test]
    async fn grantfs_put_stream_installs_on_flush() {
        let fx = fixture();
        std::fs::write(fx.root.join("note.txt"), b"old").unwrap();
        let fs = GrantFs::new(&fx.root, admin(), fx.drive_id.clone(), fx.db.clone());

        let mut file = fs
            .open(
                &davpath("note.txt"),
                OpenOptions {
                    write: true,
                    create: true,
                    truncate: true,
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        file.write_bytes(Bytes::from_static(b"new bytes"))
            .await
            .unwrap();
        file.flush().await.unwrap();
        // The body is only staged at flush; the HTTP handler commits it once
        // dav-server has accepted the whole request.
        fs.write_gate().commit().unwrap();

        assert_eq!(
            std::fs::read(fx.root.join("note.txt")).unwrap(),
            b"new bytes"
        );
        assert!(
            std::fs::read_dir(&fx.root)
                .unwrap()
                .filter_map(|e| e.ok())
                .all(|e| !e.file_name().to_string_lossy().contains("-upload."))
        );
    }

    /// dav-server walks an existing MOVE destination before calling `rename`.
    /// That walk must not commit the destination to Trash first: a refused
    /// source must leave the whole destination where it was.
    #[tokio::test]
    async fn grantfs_move_destination_walk_waits_for_the_source_check() {
        let fx = fixture();
        std::fs::create_dir_all(fx.root.join("docs")).unwrap();
        std::fs::create_dir_all(fx.root.join("drop/existing")).unwrap();
        std::fs::write(fx.root.join("docs/rsvp.lunaform"), b"original").unwrap();
        std::fs::write(fx.root.join("drop/existing/child.txt"), b"child").unwrap();
        stage_form(&fx, "op-dav-move-walk", "docs/rsvp.lunaform");
        let fs =
            GrantFs::new(&fx.root, admin(), fx.drive_id.clone(), fx.db.clone()).with_method("MOVE");

        // Same order as dav-server: source metadata, destination listing,
        // bottom-up removes, then the rename that refuses the staged source.
        fs.symlink_metadata(&davpath("docs/rsvp.lunaform"))
            .await
            .unwrap();
        use futures_util::StreamExt;
        let mut listed = fs
            .read_dir(&davpath("drop/existing"), ReadDirMeta::DataSymlink)
            .await
            .unwrap();
        while listed.next().await.is_some() {}
        fs.remove_file(&davpath("drop/existing/child.txt"))
            .await
            .unwrap();
        fs.remove_dir(&davpath("drop/existing")).await.unwrap();
        assert_eq!(
            fs.rename(&davpath("docs/rsvp.lunaform"), &davpath("drop/existing"))
                .await
                .unwrap_err(),
            FsError::Forbidden
        );
        drop(fs);

        assert!(fx.root.join("drop/existing/child.txt").exists());
        assert!(fx.root.join("drop/existing").is_dir());
        assert!(fx.root.join("docs/rsvp.lunaform").exists());
        assert!(trash_entries(&fx.root).is_empty());
    }

    /// A MOVE whose source is inside the destination is refused at the
    /// rename, where both endpoints are known. The destination walk's removes
    /// are only buffered, so refusing the MOVE discards them all and no tree
    /// holding the source reaches Trash.
    #[tokio::test]
    async fn grantfs_move_onto_an_ancestor_discards_the_destination_walk() {
        let fx = fixture();
        std::fs::create_dir_all(fx.root.join("docs/sub")).unwrap();
        std::fs::write(fx.root.join("docs/sub/a.txt"), b"a").unwrap();
        let fs =
            GrantFs::new(&fx.root, admin(), fx.drive_id.clone(), fx.db.clone()).with_method("MOVE");

        // dav-server checks the source, then walks the destination. The walk
        // buffers removes; it does not commit them yet.
        fs.symlink_metadata(&davpath("docs/sub/a.txt"))
            .await
            .unwrap();
        use futures_util::StreamExt;
        let mut listed = fs
            .read_dir(&davpath("docs"), ReadDirMeta::DataSymlink)
            .await
            .unwrap();
        while listed.next().await.is_some() {}
        fs.remove_file(&davpath("docs/sub/a.txt")).await.unwrap();
        fs.remove_dir(&davpath("docs/sub")).await.unwrap();
        assert_eq!(
            fs.rename(&davpath("docs/sub/a.txt"), &davpath("docs"))
                .await
                .unwrap_err(),
            FsError::Forbidden
        );
        drop(fs);

        assert!(fx.root.join("docs/sub/a.txt").exists());
        assert!(fx.root.join("docs/sub").is_dir());
        assert!(trash_entries(&fx.root).is_empty());
    }

    /// A MOVE refused for a missing source cap still has to discard the
    /// destination walk: teardown cannot tell the client about a partial trash.
    #[tokio::test]
    async fn grantfs_move_without_source_edit_cap_keeps_the_destination() {
        let fx = fixture();
        std::fs::create_dir_all(fx.root.join("docs")).unwrap();
        std::fs::create_dir_all(fx.root.join("drop/existing")).unwrap();
        std::fs::write(fx.root.join("docs/a.txt"), b"a").unwrap();
        std::fs::write(fx.root.join("drop/existing/child.txt"), b"child").unwrap();
        grant(&fx, "sam", "docs", CAP_VIEW);
        grant(&fx, "sam", "drop", crate::access::CAP_ALL);
        let fs = GrantFs::new(&fx.root, member("sam"), fx.drive_id.clone(), fx.db.clone())
            .with_method("MOVE");

        fs.symlink_metadata(&davpath("docs/a.txt")).await.unwrap();
        use futures_util::StreamExt;
        let mut listed = fs
            .read_dir(&davpath("drop/existing"), ReadDirMeta::DataSymlink)
            .await
            .unwrap();
        while listed.next().await.is_some() {}
        fs.remove_file(&davpath("drop/existing/child.txt"))
            .await
            .unwrap();
        fs.remove_dir(&davpath("drop/existing")).await.unwrap();
        assert_eq!(
            fs.rename(&davpath("docs/a.txt"), &davpath("drop/existing"))
                .await
                .unwrap_err(),
            FsError::Forbidden,
            "the source needs CAP_EDIT"
        );
        drop(fs);

        assert!(fx.root.join("drop/existing/child.txt").exists());
        assert!(fx.root.join("drop/existing").is_dir());
        assert!(trash_entries(&fx.root).is_empty());
    }

    /// dav-server clears `truncate` for ranged PUT and PATCH. The untouched
    /// bytes must survive the temp-file install, and a form staged after the
    /// open must still stop that install.
    #[tokio::test]
    async fn grantfs_ranged_write_keeps_the_untouched_bytes() {
        let fx = fixture();
        std::fs::write(fx.root.join("note.txt"), b"abcdef").unwrap();
        let fs = GrantFs::new(&fx.root, admin(), fx.drive_id.clone(), fx.db.clone());

        let mut file = fs
            .open(
                &davpath("note.txt"),
                OpenOptions {
                    write: true,
                    create: true,
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        file.seek(SeekFrom::Start(2)).await.unwrap();
        file.write_bytes(Bytes::from_static(b"XY")).await.unwrap();
        file.flush().await.unwrap();
        fs.write_gate().commit().unwrap();
        assert_eq!(std::fs::read(fx.root.join("note.txt")).unwrap(), b"abXYef");
    }

    /// SabreDAV's append PATCH opens in append mode but still seeks to 0;
    /// the bytes must land after the original, not over it.
    #[tokio::test]
    async fn grantfs_append_patch_keeps_the_original_prefix() {
        let fx = fixture();
        std::fs::write(fx.root.join("note.txt"), b"ab").unwrap();
        let fs = GrantFs::new(&fx.root, admin(), fx.drive_id.clone(), fx.db.clone());

        let mut file = fs
            .open(
                &davpath("note.txt"),
                OpenOptions {
                    write: true,
                    create: true,
                    append: true,
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        file.seek(SeekFrom::Start(0)).await.unwrap();
        file.write_bytes(Bytes::from_static(b"cd")).await.unwrap();
        file.flush().await.unwrap();
        fs.write_gate().commit().unwrap();
        assert_eq!(std::fs::read(fx.root.join("note.txt")).unwrap(), b"abcd");
    }

    #[tokio::test]
    async fn grantfs_ranged_write_staged_after_open_is_refused_at_install() {
        let fx = fixture();
        std::fs::write(fx.root.join("rsvp.lunaform"), b"original").unwrap();
        let fs = GrantFs::new(&fx.root, admin(), fx.drive_id.clone(), fx.db.clone());

        let mut file = fs
            .open(
                &davpath("rsvp.lunaform"),
                OpenOptions {
                    write: true,
                    create: true,
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        file.seek(SeekFrom::Start(1)).await.unwrap();
        file.write_bytes(Bytes::from_static(b"X")).await.unwrap();
        stage_form(&fx, "op-dav-range", "rsvp.lunaform");

        assert_eq!(file.flush().await.unwrap_err(), FsError::Forbidden);
        drop(file);
        assert_eq!(
            std::fs::read(fx.root.join("rsvp.lunaform")).unwrap(),
            b"original"
        );
    }

    /// dav-server flushes the file before it answers 400 for a body whose
    /// length is wrong. Flush only stages the bytes; the handler discards
    /// them on failure, so neither a short body nor an over-long one replaces
    /// the document.
    #[tokio::test]
    async fn grantfs_put_with_wrong_body_length_keeps_the_original() {
        let fx = fixture();
        std::fs::write(fx.root.join("note.txt"), b"original").unwrap();
        let fs = GrantFs::new(&fx.root, admin(), fx.drive_id.clone(), fx.db.clone());
        let put = || OpenOptions {
            write: true,
            create: true,
            truncate: true,
            size: Some(5),
            ..Default::default()
        };

        let mut short = fs.open(&davpath("note.txt"), put()).await.unwrap();
        short.write_bytes(Bytes::from_static(b"ab")).await.unwrap();
        short.flush().await.unwrap();
        drop(short);
        fs.write_gate().discard();
        assert_eq!(
            std::fs::read(fx.root.join("note.txt")).unwrap(),
            b"original"
        );

        let mut long = fs.open(&davpath("note.txt"), put()).await.unwrap();
        long.write_bytes(Bytes::from_static(b"abcdef"))
            .await
            .unwrap();
        long.flush().await.unwrap();
        drop(long);
        fs.write_gate().discard();
        assert_eq!(
            std::fs::read(fx.root.join("note.txt")).unwrap(),
            b"original"
        );
        assert!(
            std::fs::read_dir(&fx.root)
                .unwrap()
                .filter_map(|e| e.ok())
                .all(|e| !e.file_name().to_string_lossy().contains("-upload."))
        );
    }

    /// Opening the temp file must not invalidate a listing taken while the
    /// body is still streaming; the successful install must invalidate it.
    #[tokio::test]
    async fn grantfs_streamed_put_invalidates_listings_at_install() {
        let fx = fixture_named("dav-stream-cache");
        std::fs::write(fx.root.join("note.txt"), b"old").unwrap();
        let before = crate::drives::ram_cache::drive_write_gen(&fx.drive_id);
        let cache = crate::drives::ram_cache::RamCache::new();
        let fs = GrantFs::new(&fx.root, admin(), fx.drive_id.clone(), fx.db.clone())
            .with_cache(cache.clone());

        let mut file = fs
            .open(
                &davpath("note.txt"),
                OpenOptions {
                    write: true,
                    create: true,
                    truncate: true,
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        assert_eq!(
            crate::drives::ram_cache::drive_write_gen(&fx.drive_id),
            before,
            "opening a temp file is not a landed write"
        );
        file.write_bytes(Bytes::from_static(b"new")).await.unwrap();
        file.flush().await.unwrap();
        assert_eq!(
            crate::drives::ram_cache::drive_write_gen(&fx.drive_id),
            before,
            "staging a body is not a landed write"
        );
        fs.write_gate().commit().unwrap();
        assert!(
            crate::drives::ram_cache::drive_write_gen(&fx.drive_id) > before,
            "the install must forget cached listings"
        );
    }

    /// A DELETE of a single file has no listing to commit at. Its trash move
    /// must happen inside the request so a failure is reported, not swallowed
    /// at teardown. A file where the trash directory should be makes the
    /// commit fail deterministically.
    #[tokio::test]
    async fn grantfs_single_file_delete_reports_a_commit_failure() {
        let fx = fixture();
        std::fs::write(fx.root.join("gone.txt"), b"x").unwrap();
        let prefix = crate::drives::drive_db::prefix_for(&fx.root).unwrap();
        std::fs::write(fx.root.join(format!("{prefix}-trash")), b"not a dir").unwrap();
        let fs = GrantFs::new(&fx.root, admin(), fx.drive_id.clone(), fx.db.clone())
            .with_method("DELETE");

        let err = fs.remove_file(&davpath("gone.txt")).await.unwrap_err();
        assert_eq!(err, FsError::Exists);
        drop(fs);
        assert!(fx.root.join("gone.txt").exists());
        assert!(
            trash_entries(&fx.root).is_empty(),
            "teardown must not retry a commit that already failed"
        );
    }

    /// On a case-insensitive drive the staging journal must find a form even
    /// when the MOVE or PUT spells it with different capitals.
    #[tokio::test]
    async fn grantfs_case_variant_of_a_staged_form_is_refused_on_exfat() {
        let fx = fixture();
        crate::files::fsrules::force_rules_for_tests(
            &fx.root,
            crate::files::fsrules::FsRules {
                reserved_chars: true,
                case_insensitive: true,
                max_file: None,
            },
        );
        std::fs::write(fx.root.join("Rsvp.LunaForm"), b"original").unwrap();
        stage_form(&fx, "op-dav-case", "Rsvp.LunaForm");
        let fs = GrantFs::new(&fx.root, admin(), fx.drive_id.clone(), fx.db.clone());

        assert_eq!(
            fs.rename(&davpath("rsvp.lunaform"), &davpath("moved"))
                .await
                .unwrap_err(),
            FsError::Forbidden
        );
        assert_eq!(
            fs.open(
                &davpath("RSVP.LUNAFORM"),
                OpenOptions {
                    write: true,
                    ..Default::default()
                }
            )
            .await
            .unwrap_err(),
            FsError::Forbidden
        );
        assert_eq!(
            std::fs::read(fx.root.join("Rsvp.LunaForm")).unwrap(),
            b"original"
        );
    }

    /// A COPY destination that holds the source cannot be cleared first:
    /// dav-server deletes the destination before copying, and the file-copy
    /// path flushed that walk into Trash along with the source.
    #[tokio::test]
    async fn grantfs_copy_onto_an_ancestor_keeps_the_source() {
        let fx = fixture();
        std::fs::create_dir_all(fx.root.join("docs/sub")).unwrap();
        std::fs::write(fx.root.join("docs/sub/a.txt"), b"a").unwrap();
        let fs = GrantFs::new(&fx.root, admin(), fx.drive_id.clone(), fx.db.clone())
            .with_method("COPY")
            .with_copy(Some(("docs/sub/a.txt".into(), "docs".into())));

        // Same order as dav-server: check the source, walk the existing
        // destination, buffer its children for removal, then copy the file.
        fs.symlink_metadata(&davpath("docs/sub/a.txt"))
            .await
            .unwrap();
        use futures_util::StreamExt;
        let mut listed = fs
            .read_dir(&davpath("docs"), ReadDirMeta::DataSymlink)
            .await
            .unwrap();
        while listed.next().await.is_some() {}
        fs.remove_file(&davpath("docs/sub/a.txt")).await.unwrap();
        assert_eq!(
            fs.copy(&davpath("docs/sub/a.txt"), &davpath("docs/sub/a.txt"))
                .await
                .unwrap_err(),
            FsError::Forbidden
        );
        drop(fs);

        assert_eq!(std::fs::read(fx.root.join("docs/sub/a.txt")).unwrap(), b"a");
        assert!(trash_entries(&fx.root).is_empty());
    }

    /// Directory COPY creates the destination before copying children. That
    /// `create_dir` must refuse an ancestor of the source before it flushes
    /// the destination walk, or the source goes to Trash with the folder.
    #[tokio::test]
    async fn grantfs_dir_copy_create_onto_an_ancestor_keeps_the_source() {
        let fx = fixture();
        std::fs::create_dir_all(fx.root.join("docs/sub")).unwrap();
        std::fs::write(fx.root.join("docs/sub/a.txt"), b"a").unwrap();
        let fs = GrantFs::new(&fx.root, admin(), fx.drive_id.clone(), fx.db.clone())
            .with_method("COPY")
            .with_copy(Some(("docs/sub".into(), "docs".into())));

        fs.symlink_metadata(&davpath("docs/sub")).await.unwrap();
        use futures_util::StreamExt;
        let mut listed = fs
            .read_dir(&davpath("docs"), ReadDirMeta::DataSymlink)
            .await
            .unwrap();
        while listed.next().await.is_some() {}
        fs.remove_file(&davpath("docs/sub/a.txt")).await.unwrap();
        fs.remove_dir(&davpath("docs/sub")).await.unwrap();
        assert_eq!(
            fs.create_dir(&davpath("docs/sub")).await.unwrap_err(),
            FsError::Forbidden
        );
        drop(fs);

        assert_eq!(std::fs::read(fx.root.join("docs/sub/a.txt")).unwrap(), b"a");
        assert!(trash_entries(&fx.root).is_empty());
    }

    fn force_exfat(fx: &Fixture) {
        crate::files::fsrules::force_rules_for_tests(
            &fx.root,
            crate::files::fsrules::FsRules {
                reserved_chars: true,
                case_insensitive: true,
                max_file: None,
            },
        );
    }

    /// On exFAT the source's capitalisation need not match the destination's
    /// for them to be the same path. A differently spelled ancestor must be
    /// refused just like an exactly spelled one.
    #[tokio::test]
    async fn grantfs_move_case_alias_ancestor_is_refused_on_exfat() {
        let fx = fixture();
        force_exfat(&fx);
        std::fs::create_dir_all(fx.root.join("Docs/sub")).unwrap();
        std::fs::write(fx.root.join("Docs/sub/a.txt"), b"a").unwrap();
        let fs =
            GrantFs::new(&fx.root, admin(), fx.drive_id.clone(), fx.db.clone()).with_method("MOVE");

        fs.symlink_metadata(&davpath("Docs/sub/a.txt"))
            .await
            .unwrap();
        assert_eq!(
            fs.rename(&davpath("Docs/sub/a.txt"), &davpath("docs"))
                .await
                .unwrap_err(),
            FsError::Forbidden
        );
        assert_eq!(
            fs.remove_dir(&davpath("docs/sub")).await.unwrap_err(),
            FsError::Forbidden
        );
        drop(fs);

        assert_eq!(std::fs::read(fx.root.join("Docs/sub/a.txt")).unwrap(), b"a");
        assert!(trash_entries(&fx.root).is_empty());
    }

    /// Case-insensitive overlap detection must not swallow a genuine
    /// capitals-only rename, which names the same entry on exFAT.
    #[tokio::test]
    async fn grantfs_valid_case_only_rename_still_works_on_exfat() {
        let fx = fixture();
        force_exfat(&fx);
        std::fs::create_dir(fx.root.join("Docs")).unwrap();
        std::fs::write(fx.root.join("Docs/a.txt"), b"a").unwrap();
        let fs =
            GrantFs::new(&fx.root, admin(), fx.drive_id.clone(), fx.db.clone()).with_method("MOVE");

        fs.symlink_metadata(&davpath("Docs/a.txt")).await.unwrap();
        // dav-server sees the differently capitalized destination as an
        // existing file and walks it as a delete before the rename. A file
        // has no directory walk, so the destination remove itself is the
        // case-alias path the overlap check must let through. The host is
        // case-sensitive, so the rename must find `Docs` through the alias.
        fs.remove_file(&davpath("docs/a.txt")).await.unwrap();
        fs.rename(&davpath("Docs/a.txt"), &davpath("docs/a.txt"))
            .await
            .unwrap();
        let alias = crate::files::fsrules::resolve_case_alias(&fx.root.join("docs/a.txt")).unwrap();
        assert_eq!(std::fs::read(alias).unwrap(), b"a");
        drop(fs);
        assert!(trash_entries(&fx.root).is_empty());
    }

    /// Flush stages the body; only the handler's successful answer commits it.
    #[tokio::test]
    async fn grantfs_put_commits_only_after_the_handler_accepts_the_body() {
        let fx = fixture();
        std::fs::write(fx.root.join("note.txt"), b"original").unwrap();
        let fs = GrantFs::new(&fx.root, admin(), fx.drive_id.clone(), fx.db.clone());
        let mut file = fs
            .open(
                &davpath("note.txt"),
                OpenOptions {
                    write: true,
                    create: true,
                    truncate: true,
                    size: Some(11),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        file.write_bytes(Bytes::from_static(b"replacement"))
            .await
            .unwrap();
        file.flush().await.unwrap();
        assert_eq!(
            std::fs::read(fx.root.join("note.txt")).unwrap(),
            b"original",
            "flush must not install before dav-server validates the body"
        );
        fs.write_gate().commit().unwrap();
        assert_eq!(
            std::fs::read(fx.root.join("note.txt")).unwrap(),
            b"replacement"
        );
    }

    /// A Content-Range-only PUT leaves `OpenOptions::size` unset. The handler
    /// still validates the body itself, so the staged bytes commit only on
    /// success.
    #[tokio::test]
    async fn grantfs_put_without_declared_length_commits_the_streamed_body() {
        let fx = fixture();
        std::fs::write(fx.root.join("note.txt"), b"original").unwrap();
        let fs = GrantFs::new(&fx.root, admin(), fx.drive_id.clone(), fx.db.clone());
        let mut file = fs
            .open(
                &davpath("note.txt"),
                OpenOptions {
                    write: true,
                    create: true,
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        file.write_bytes(Bytes::from_static(b"new")).await.unwrap();
        file.flush().await.unwrap();
        assert_eq!(
            std::fs::read(fx.root.join("note.txt")).unwrap(),
            b"original"
        );
        fs.write_gate().commit().unwrap();
        assert_eq!(std::fs::read(fx.root.join("note.txt")).unwrap(), b"new");
    }

    /// Two ranged writes seed their temps from the same original. Installing
    /// the second must notice the destination changed and keep the first
    /// write's bytes instead of replacing them with a stale copy.
    #[tokio::test]
    async fn grantfs_concurrent_ranged_writes_do_not_lose_edits() {
        let fx = fixture();
        std::fs::write(fx.root.join("note.txt"), b"abcdef").unwrap();
        let first_fs = GrantFs::new(&fx.root, admin(), fx.drive_id.clone(), fx.db.clone());
        let second_fs = GrantFs::new(&fx.root, admin(), fx.drive_id.clone(), fx.db.clone());

        let mut first = first_fs
            .open(
                &davpath("note.txt"),
                OpenOptions {
                    write: true,
                    create: true,
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        first.seek(SeekFrom::Start(0)).await.unwrap();
        first.write_bytes(Bytes::from_static(b"AB")).await.unwrap();
        first.flush().await.unwrap();

        let mut second = second_fs
            .open(
                &davpath("note.txt"),
                OpenOptions {
                    write: true,
                    create: true,
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        second.seek(SeekFrom::Start(4)).await.unwrap();
        second.write_bytes(Bytes::from_static(b"EF")).await.unwrap();
        second.flush().await.unwrap();

        first_fs.write_gate().commit().unwrap();
        assert_eq!(std::fs::read(fx.root.join("note.txt")).unwrap(), b"ABcdef");
        assert!(
            second_fs.write_gate().commit().is_err(),
            "a temp seeded from an older version must not install"
        );
        assert_eq!(
            std::fs::read(fx.root.join("note.txt")).unwrap(),
            b"ABcdef",
            "the first write must survive"
        );
    }

    /// A ranged write whose seed copy fails leaves a hidden temp file unless
    /// the path is guarded from the moment it is created.
    #[tokio::test]
    async fn grantfs_failed_range_seed_removes_the_temp_file() {
        let fx = fixture();
        // A directory answers a read open but fails the seed copy, after the
        // temp file has been created and before StreamingFile owns its path.
        std::fs::create_dir(fx.root.join("folder")).unwrap();
        let fs = GrantFs::new(&fx.root, admin(), fx.drive_id.clone(), fx.db.clone());

        assert!(
            fs.open(
                &davpath("folder"),
                OpenOptions {
                    write: true,
                    create: true,
                    ..Default::default()
                },
            )
            .await
            .is_err()
        );
        assert!(
            std::fs::read_dir(&fx.root)
                .unwrap()
                .filter_map(|e| e.ok())
                .all(|e| !e.file_name().to_string_lossy().contains("-upload.")),
            "a failed range setup must not leak a hidden temp file"
        );
    }

    /// A capitals-only rename of a nonempty folder on exFAT: dav-server walks
    /// the destination (the source under another spelling) and visits its
    /// children first. Classifying the MOVE from both endpoints must let the
    /// whole walk through, keep the children, and re-key private rows under
    /// the parent spelling actually left on disk.
    #[tokio::test]
    async fn grantfs_case_only_folder_move_keeps_its_children_on_exfat() {
        let fx = fixture();
        force_exfat(&fx);
        std::fs::create_dir_all(fx.root.join("Docs/Sub")).unwrap();
        std::fs::write(fx.root.join("Docs/Sub/child.txt"), b"child").unwrap();
        let prefix = crate::private::prefix_of(&fx.root).unwrap();
        crate::private::create_with_id(&fx.root, "Docs/Sub/secret.txt", "admin-1", "secret-id")
            .unwrap();
        std::fs::write(
            fx.root
                .join("Docs/Sub")
                .join(crate::private::disk_name(&prefix, "secret-id")),
            b"secret",
        )
        .unwrap();
        let fs =
            GrantFs::new(&fx.root, admin(), fx.drive_id.clone(), fx.db.clone()).with_method("MOVE");

        fs.symlink_metadata(&davpath("Docs/Sub")).await.unwrap();
        // dav-server walks the existing destination with a listing. The
        // fixture forces case rules but the host fs still resolves the two
        // spellings as different paths, so the listing itself may fail; the
        // walk still buffers its removes for the rename to decide on.
        let _ = fs
            .read_dir(&davpath("docs/sub"), ReadDirMeta::DataSymlink)
            .await;
        // Children first, then the folder itself, as dav-server's walk does.
        fs.remove_file(&davpath("docs/sub/child.txt"))
            .await
            .unwrap();
        fs.remove_dir(&davpath("docs/sub")).await.unwrap();
        // The `docs` parent does not exist on the host: the case-insensitive
        // alias lookup must find `Docs` before the rename can land.
        fs.rename(&davpath("Docs/Sub"), &davpath("docs/sub"))
            .await
            .unwrap();

        // The rename leaves the parent spelled `Docs` on disk; an alias
        // lookup would hide that the leaf never acquired its new spelling.
        assert_eq!(
            std::fs::read(fx.root.join("Docs/sub/child.txt")).unwrap(),
            b"child"
        );
        assert!(
            crate::private::item_at(&fx.root, "Docs/sub/secret.txt").is_some(),
            "the private child must be re-keyed under the on-disk parent"
        );
        assert!(
            crate::private::children_of(&fx.root, "Docs/sub")
                .values()
                .any(|item| item.path == "Docs/sub/secret.txt"),
            "listing the on-disk parent must find its private child"
        );
        drop(fs);
        assert!(trash_entries(&fx.root).is_empty());
    }

    /// A destination flushed into Trash before the rename must come back
    /// when the rename then refuses the name, with its member grant and share
    /// link intact. Forced exFAT rules make the destination's `:` illegal on
    /// the drive while the host fixture still holds the file, so the refusal
    /// is deterministic.
    #[tokio::test]
    async fn grantfs_failed_move_restores_the_destination() {
        let fx = fixture();
        force_exfat(&fx);
        std::fs::write(fx.root.join("src.txt"), b"source").unwrap();
        std::fs::create_dir(fx.root.join("drop")).unwrap();
        std::fs::write(fx.root.join("drop/bad:name.txt"), b"destination").unwrap();
        grant(&fx, "sam", "drop/bad:name.txt", CAP_VIEW);
        link(&fx, "bad-name-link", "drop/bad:name.txt");
        let fs =
            GrantFs::new(&fx.root, admin(), fx.drive_id.clone(), fx.db.clone()).with_method("MOVE");

        // Same order as dav-server: source metadata, destination walk.
        fs.symlink_metadata(&davpath("src.txt")).await.unwrap();
        fs.remove_file(&davpath("drop/bad:name.txt")).await.unwrap();
        assert_eq!(
            fs.rename(&davpath("src.txt"), &davpath("drop/bad:name.txt"))
                .await
                .unwrap_err(),
            FsError::Forbidden
        );
        drop(fs);

        assert_eq!(
            std::fs::read(fx.root.join("drop/bad:name.txt")).unwrap(),
            b"destination"
        );
        assert_eq!(std::fs::read(fx.root.join("src.txt")).unwrap(), b"source");
        assert!(
            member_paths(&fx, "sam").contains(&"drop/bad:name.txt".to_string()),
            "a refused MOVE must keep the destination's member grant"
        );
        {
            let conn = fx.db.lock().unwrap();
            assert!(
                crate::db::get_access_link(&conn, "bad-name-link")
                    .unwrap()
                    .is_some(),
                "a refused MOVE must keep the destination's share link"
            );
        }
        assert!(
            trash_entries(&fx.root).is_empty(),
            "a refused MOVE must not leave the destination in Trash"
        );
    }

    /// A MOVE whose private re-key fails after the disk rename landed
    /// must roll the source back before the overwritten destination is
    /// restored from Trash. Left at the destination address, the moved
    /// source would block that restoration and strand the original
    /// folder in Trash. The trigger makes every private-row update on
    /// the drive index fail, so the re-key cannot land.
    #[tokio::test]
    async fn grantfs_move_rolls_the_source_back_when_the_private_rekey_fails() {
        let fx = fixture();
        {
            let conn = fx.db.lock().unwrap();
            crate::db::insert_user(&conn, "admin-1", "admin", "Admin", "hash", "admin").unwrap();
            crate::db::insert_user(&conn, "sam", "sam", "Sam", "hash", "user").unwrap();
            std::fs::create_dir_all(fx.root.join("incoming")).unwrap();
            crate::files::mkdir_as(&conn, &fx.drive_id, "incoming/secret", Some("sam")).unwrap();
        }
        std::fs::write(fx.root.join("incoming/plain.txt"), b"source").unwrap();
        let secret_disk = crate::private::disk_leaf(&fx.root, "incoming/secret").unwrap();
        std::fs::write(
            fx.root
                .join("incoming")
                .join(&secret_disk)
                .join("inner.txt"),
            b"secret",
        )
        .unwrap();
        std::fs::create_dir_all(fx.root.join("dest")).unwrap();
        std::fs::write(fx.root.join("dest/old.txt"), b"destination").unwrap();
        grant(&fx, "sam", "dest", CAP_VIEW);
        link(&fx, "dest-move-link", "dest");
        let fs =
            GrantFs::new(&fx.root, admin(), fx.drive_id.clone(), fx.db.clone()).with_method("MOVE");

        // Same order as dav-server: source metadata, destination walk.
        fs.symlink_metadata(&davpath("incoming")).await.unwrap();
        use futures_util::StreamExt;
        let mut listed = fs
            .read_dir(&davpath("dest"), ReadDirMeta::DataSymlink)
            .await
            .unwrap();
        while listed.next().await.is_some() {}
        fs.remove_file(&davpath("dest/old.txt")).await.unwrap();
        fs.remove_dir(&davpath("dest")).await.unwrap();
        {
            let conn = crate::drives::drive_db::open(&fx.root).unwrap();
            conn.execute(
                "CREATE TRIGGER fail_private_repath BEFORE UPDATE ON private_items \
                 BEGIN SELECT RAISE(ABORT, 'boom'); END;",
                [],
            )
            .unwrap();
        }
        assert_eq!(
            fs.rename(&davpath("incoming"), &davpath("dest"))
                .await
                .unwrap_err(),
            FsError::GeneralFailure
        );
        drop(fs);

        assert_eq!(
            std::fs::read(fx.root.join("incoming/plain.txt")).unwrap(),
            b"source",
            "the source rolls back to its own address"
        );
        assert_eq!(
            std::fs::read(
                fx.root
                    .join("incoming")
                    .join(&secret_disk)
                    .join("inner.txt")
            )
            .unwrap(),
            b"secret"
        );
        assert_eq!(
            crate::private::item_at(&fx.root, "incoming/secret").map(|i| i.owner),
            Some("sam".to_string()),
            "the private row still names the source path"
        );
        assert_eq!(
            std::fs::read(fx.root.join("dest/old.txt")).unwrap(),
            b"destination",
            "the overwritten destination is restored, not left in Trash"
        );
        assert!(
            !fx.root.join("dest/plain.txt").exists(),
            "no part of the source stays at the destination"
        );
        assert!(
            member_paths(&fx, "sam").contains(&"dest".to_string()),
            "a refused MOVE must keep the destination's member grant"
        );
        {
            let conn = fx.db.lock().unwrap();
            assert!(
                crate::db::get_access_link(&conn, "dest-move-link")
                    .unwrap()
                    .is_some(),
                "a refused MOVE must keep the destination's share link"
            );
        }
        assert!(
            trash_entries(&fx.root).is_empty(),
            "a refused MOVE must not leave the destination in Trash"
        );
    }

    /// A MOVE whose source grant repath fails after the rename landed
    /// and the replaced destination's grants were revoked must roll both
    /// filesystem entries back: the source returns to the path its
    /// grants still name, and the destination comes back from Trash
    /// with its grants restored by the same savepoint rollback. The
    /// trigger makes every access_links update fail, so repathing the
    /// source link cannot land.
    #[tokio::test]
    async fn grantfs_move_rolls_back_when_the_source_grant_repath_fails() {
        let fx = fixture();
        {
            let conn = fx.db.lock().unwrap();
            crate::db::insert_user(&conn, "admin-1", "admin", "Admin", "hash", "admin").unwrap();
            crate::db::insert_user(&conn, "sam", "sam", "Sam", "hash", "user").unwrap();
        }
        std::fs::create_dir_all(fx.root.join("incoming")).unwrap();
        std::fs::write(fx.root.join("incoming/plain.txt"), b"source").unwrap();
        std::fs::create_dir_all(fx.root.join("dest")).unwrap();
        std::fs::write(fx.root.join("dest/old.txt"), b"destination").unwrap();
        grant(&fx, "sam", "incoming", CAP_VIEW);
        grant(&fx, "sam", "dest", CAP_VIEW);
        link(&fx, "source-move-link", "incoming");
        link(&fx, "dest-move-link", "dest");
        let fs =
            GrantFs::new(&fx.root, admin(), fx.drive_id.clone(), fx.db.clone()).with_method("MOVE");

        // Same order as dav-server: source metadata, destination walk.
        fs.symlink_metadata(&davpath("incoming")).await.unwrap();
        use futures_util::StreamExt;
        let mut listed = fs
            .read_dir(&davpath("dest"), ReadDirMeta::DataSymlink)
            .await
            .unwrap();
        while listed.next().await.is_some() {}
        fs.remove_file(&davpath("dest/old.txt")).await.unwrap();
        fs.remove_dir(&davpath("dest")).await.unwrap();
        {
            let conn = fx.db.lock().unwrap();
            conn.execute(
                "CREATE TRIGGER fail_link_repath BEFORE UPDATE ON access_links \
                 BEGIN SELECT RAISE(ABORT, 'boom'); END;",
                [],
            )
            .unwrap();
        }
        assert_eq!(
            fs.rename(&davpath("incoming"), &davpath("dest"))
                .await
                .unwrap_err(),
            FsError::GeneralFailure
        );
        drop(fs);

        assert_eq!(
            std::fs::read(fx.root.join("incoming/plain.txt")).unwrap(),
            b"source",
            "the source rolls back to its own address"
        );
        assert_eq!(
            std::fs::read(fx.root.join("dest/old.txt")).unwrap(),
            b"destination",
            "the overwritten destination is restored, not left in Trash"
        );
        assert!(
            !fx.root.join("dest/plain.txt").exists(),
            "no part of the source stays at the destination"
        );
        let sam_paths = member_paths(&fx, "sam");
        assert!(
            sam_paths.contains(&"incoming".to_string()),
            "the source member grant stayed at the source path"
        );
        assert!(
            sam_paths.contains(&"dest".to_string()),
            "the destination member grant was restored with the destination"
        );
        {
            let conn = fx.db.lock().unwrap();
            assert_eq!(
                crate::db::get_access_link(&conn, "source-move-link")
                    .unwrap()
                    .unwrap()
                    .path,
                "incoming",
                "the source link stayed at the source path"
            );
            assert_eq!(
                crate::db::get_access_link(&conn, "dest-move-link")
                    .unwrap()
                    .unwrap()
                    .path,
                "dest",
                "the destination link was restored with the destination"
            );
        }
        assert!(
            trash_entries(&fx.root).is_empty(),
            "a refused MOVE must not leave the destination in Trash"
        );
    }

    /// A MOVE of a public form to a non-form name carries no sidecar
    /// (the destination has no form answers path, so the sidecar stays
    /// at the source). If the grant commit then fails, the rollback
    /// must undo the forward rename from its record: re-running it in
    /// reverse would refuse on the sidecar still standing at the
    /// restored form name and strand the document at the destination.
    #[tokio::test]
    async fn grantfs_move_of_a_form_to_a_plain_name_rolls_back_when_the_grant_commit_fails() {
        let fx = fixture();
        {
            let conn = fx.db.lock().unwrap();
            crate::db::insert_user(&conn, "admin-1", "admin", "Admin", "hash", "admin").unwrap();
            crate::db::insert_user(&conn, "sam", "sam", "Sam", "hash", "user").unwrap();
        }
        std::fs::create_dir_all(fx.root.join("docs")).unwrap();
        std::fs::write(fx.root.join("docs/rsvp.lunaform"), b"original").unwrap();
        std::fs::write(
            fx.root.join("docs/.rsvp.lunaform.responses.sqlite"),
            b"answers",
        )
        .unwrap();
        link(&fx, "source-form-link", "docs/rsvp.lunaform");
        let fs =
            GrantFs::new(&fx.root, admin(), fx.drive_id.clone(), fx.db.clone()).with_method("MOVE");

        fs.symlink_metadata(&davpath("docs/rsvp.lunaform"))
            .await
            .unwrap();
        {
            let conn = fx.db.lock().unwrap();
            conn.execute(
                "CREATE TRIGGER fail_link_repath BEFORE UPDATE ON access_links \
                 BEGIN SELECT RAISE(ABORT, 'boom'); END;",
                [],
            )
            .unwrap();
        }
        assert_eq!(
            fs.rename(&davpath("docs/rsvp.lunaform"), &davpath("docs/moved.txt"))
                .await
                .unwrap_err(),
            FsError::GeneralFailure
        );
        drop(fs);

        assert_eq!(
            std::fs::read(fx.root.join("docs/rsvp.lunaform")).unwrap(),
            b"original",
            "the form document is back at its source name"
        );
        assert_eq!(
            std::fs::read(fx.root.join("docs/.rsvp.lunaform.responses.sqlite")).unwrap(),
            b"answers",
            "its answers sidecar never moved"
        );
        assert!(
            !fx.root.join("docs/moved.txt").exists(),
            "no part of the form stays at the destination"
        );
        {
            let conn = fx.db.lock().unwrap();
            assert_eq!(
                crate::db::get_access_link(&conn, "source-form-link")
                    .unwrap()
                    .unwrap()
                    .path,
                "docs/rsvp.lunaform",
                "the source link stayed at the source path"
            );
        }
    }

    /// A COPY that fails after dav-server cleared its destination must put
    /// that destination back and leave no partial replacement behind. A
    /// directory source fails the file copy deterministically once the
    /// destination has been trashed.
    #[tokio::test]
    async fn grantfs_failed_copy_restores_the_destination() {
        let fx = fixture();
        std::fs::create_dir(fx.root.join("src_dir")).unwrap();
        std::fs::write(fx.root.join("dest.txt"), b"destination").unwrap();
        grant(&fx, "sam", "dest.txt", CAP_VIEW);
        link(&fx, "dest-link", "dest.txt");
        let fs =
            GrantFs::new(&fx.root, admin(), fx.drive_id.clone(), fx.db.clone()).with_method("COPY");

        // Same order as dav-server: source metadata, destination walk.
        fs.symlink_metadata(&davpath("src_dir")).await.unwrap();
        fs.remove_file(&davpath("dest.txt")).await.unwrap();
        assert!(
            fs.copy(&davpath("src_dir"), &davpath("dest.txt"))
                .await
                .is_err()
        );
        drop(fs);

        assert_eq!(
            std::fs::read(fx.root.join("dest.txt")).unwrap(),
            b"destination"
        );
        assert!(
            member_paths(&fx, "sam").contains(&"dest.txt".to_string()),
            "a refused COPY must keep the destination's member grant"
        );
        {
            let conn = fx.db.lock().unwrap();
            assert!(
                crate::db::get_access_link(&conn, "dest-link")
                    .unwrap()
                    .is_some(),
                "a refused COPY must keep the destination's share link"
            );
        }
        assert!(
            trash_entries(&fx.root).is_empty(),
            "a refused COPY must not leave the destination in Trash"
        );
    }

    /// Cancelling a streamed body after its folder moved must remove the
    /// staged temp from the moved folder, not from the old absolute path.
    #[tokio::test]
    async fn grantfs_cancelled_upload_after_folder_move_leaves_no_temp() {
        let fx = fixture();
        std::fs::create_dir(fx.root.join("docs")).unwrap();
        std::fs::write(fx.root.join("docs/note.txt"), b"original").unwrap();
        let fs = GrantFs::new(&fx.root, admin(), fx.drive_id.clone(), fx.db.clone());
        let mut file = fs
            .open(
                &davpath("docs/note.txt"),
                OpenOptions {
                    write: true,
                    create: true,
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        file.write_bytes(Bytes::from_static(b"new")).await.unwrap();
        file.flush().await.unwrap();
        let gate = fs.write_gate();
        assert!(
            std::fs::read_dir(fx.root.join("docs"))
                .unwrap()
                .flatten()
                .any(|e| e.file_name().to_string_lossy().contains("-upload.")),
            "the body should be staged beside the document"
        );

        fs.rename(&davpath("docs"), &davpath("renamed"))
            .await
            .unwrap();
        // No handler answer: the last gate handle going away cancels it.
        drop(file);
        drop(fs);
        drop(gate);

        assert!(
            std::fs::read_dir(fx.root.join("renamed"))
                .unwrap()
                .flatten()
                .all(|e| !e.file_name().to_string_lossy().contains("-upload.")),
            "a cancelled upload must not leak its temp into the moved folder"
        );
    }

    /// A source removed by another request after dav-server's metadata check
    /// must not cost the destination its contents: revalidate under the lock
    /// before flushing the destination walk into Trash.
    #[tokio::test]
    async fn grantfs_move_with_a_vanished_source_keeps_the_destination() {
        let fx = fixture();
        std::fs::write(fx.root.join("src.txt"), b"source").unwrap();
        std::fs::create_dir_all(fx.root.join("drop/existing")).unwrap();
        std::fs::write(fx.root.join("drop/existing/child.txt"), b"child").unwrap();
        let fs =
            GrantFs::new(&fx.root, admin(), fx.drive_id.clone(), fx.db.clone()).with_method("MOVE");

        // Same order as dav-server: source metadata, destination walk.
        fs.symlink_metadata(&davpath("src.txt")).await.unwrap();
        use futures_util::StreamExt;
        let mut listed = fs
            .read_dir(&davpath("drop/existing"), ReadDirMeta::DataSymlink)
            .await
            .unwrap();
        while listed.next().await.is_some() {}
        fs.remove_file(&davpath("drop/existing/child.txt"))
            .await
            .unwrap();
        fs.remove_dir(&davpath("drop/existing")).await.unwrap();
        // Another request removes the source between the metadata check and
        // the rename.
        std::fs::remove_file(fx.root.join("src.txt")).unwrap();
        assert_eq!(
            fs.rename(&davpath("src.txt"), &davpath("drop/existing"))
                .await
                .unwrap_err(),
            FsError::NotFound
        );
        drop(fs);

        assert_eq!(
            std::fs::read(fx.root.join("drop/existing/child.txt")).unwrap(),
            b"child"
        );
        assert!(fx.root.join("drop/existing").is_dir());
        assert!(trash_entries(&fx.root).is_empty());
    }

    /// A brand-new file goes through the same gate as a replacement: flush
    /// stages it, and only a successful handler answer installs it at the
    /// final address. Discarding a rejected body leaves nothing behind.
    #[tokio::test]
    async fn grantfs_new_file_put_installs_only_at_commit() {
        let fx = fixture();
        let fs = GrantFs::new(&fx.root, admin(), fx.drive_id.clone(), fx.db.clone());
        let mut file = fs
            .open(
                &davpath("fresh.txt"),
                OpenOptions {
                    write: true,
                    create_new: true,
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        file.write_bytes(Bytes::from_static(b"hello"))
            .await
            .unwrap();
        file.flush().await.unwrap();
        assert!(
            !fx.root.join("fresh.txt").exists(),
            "flush must not install a new file before dav-server validates the body"
        );
        // The handler discards a rejected body rather than committing it.
        fs.write_gate().discard();
        assert!(!fx.root.join("fresh.txt").exists());
        assert!(
            std::fs::read_dir(&fx.root)
                .unwrap()
                .filter_map(|e| e.ok())
                .all(|e| !e.file_name().to_string_lossy().contains("-upload.")),
            "a rejected create must not leave a staged temp file"
        );
    }

    /// Once a body is staged, a cancelled HTTP future runs neither commit nor
    /// discard. Dropping the last gate handle must still remove the temp file.
    #[tokio::test]
    async fn grantfs_dropping_the_gate_cleans_up_a_staged_upload() {
        let fx = fixture();
        std::fs::write(fx.root.join("note.txt"), b"original").unwrap();
        let fs = GrantFs::new(&fx.root, admin(), fx.drive_id.clone(), fx.db.clone());
        let gate = fs.write_gate();
        let mut file = fs
            .open(
                &davpath("note.txt"),
                OpenOptions {
                    write: true,
                    create: true,
                    truncate: true,
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        file.write_bytes(Bytes::from_static(b"replacement"))
            .await
            .unwrap();
        file.flush().await.unwrap();
        let temps: Vec<PathBuf> = std::fs::read_dir(&fx.root)
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.path())
            .filter(|p| {
                p.file_name()
                    .unwrap()
                    .to_string_lossy()
                    .contains("-upload.")
            })
            .collect();
        assert_eq!(temps.len(), 1, "the staged body must be in a temp sibling");

        // Simulate a dropped request: no commit() and no discard().
        drop(file);
        drop(fs);
        drop(gate);
        assert!(
            !temps[0].exists(),
            "a cancelled upload must not leak its temp"
        );
        assert_eq!(
            std::fs::read(fx.root.join("note.txt")).unwrap(),
            b"original"
        );
    }

    /// A COPY stages its bytes beside the destination and installs them
    /// with a no-overwrite move. If a concurrent write wins the destination
    /// while the body is being staged, the commit refuses and cleanup
    /// removes only this request's temp file -- never the winner's file.
    #[tokio::test]
    async fn grantfs_staged_copy_commit_never_deletes_a_concurrent_winner() {
        let fx = fixture();
        std::fs::create_dir_all(fx.root.join("docs")).unwrap();
        std::fs::create_dir_all(fx.root.join("drop")).unwrap();
        std::fs::write(fx.root.join("docs/a.txt"), b"copy").unwrap();
        grant(&fx, "sam", "drop/new.txt", CAP_VIEW);
        let fs = GrantFs::new(&fx.root, admin(), fx.drive_id.clone(), fx.db.clone());

        let mut staged = fs.inner.stage_copy("docs/a.txt", "drop/new.txt").unwrap();
        // Another request lands its file at the destination meanwhile.
        std::fs::write(fx.root.join("drop/new.txt"), b"winner").unwrap();
        assert_eq!(
            fs.commit_staged_copy(&mut staged, "drop/new.txt"),
            Err(FsError::Exists)
        );
        staged.discard();
        drop(fs);

        assert_eq!(
            std::fs::read(fx.root.join("drop/new.txt")).unwrap(),
            b"winner",
            "the concurrent winner must survive the failed copy"
        );
        assert!(
            member_paths(&fx, "sam").contains(&"drop/new.txt".to_string()),
            "a refused commit must not revoke the winner's grant"
        );
        let names: Vec<String> = std::fs::read_dir(fx.root.join("drop"))
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(names, vec!["new.txt".to_string()], "no staged temp is left");
    }

    /// A recursive folder COPY that fails on a child must put the original
    /// folder back with its shares intact and leave no partial tree. The
    /// `bad:name` child is refused by the forced exFAT name rules after the
    /// destination root was already created.
    #[tokio::test]
    async fn grantfs_failed_recursive_copy_restores_the_original_folder() {
        let fx = fixture();
        force_exfat(&fx);
        std::fs::create_dir_all(fx.root.join("src")).unwrap();
        std::fs::create_dir_all(fx.root.join("dest")).unwrap();
        std::fs::write(fx.root.join("src/f.txt"), b"new").unwrap();
        std::fs::write(fx.root.join("src/bad:name.txt"), b"bad").unwrap();
        std::fs::write(fx.root.join("dest/old.txt"), b"old").unwrap();
        grant(&fx, "sam", "dest", CAP_VIEW);
        link(&fx, "dest-folder-link", "dest");
        let fs = GrantFs::new(&fx.root, admin(), fx.drive_id.clone(), fx.db.clone())
            .with_method("COPY")
            .with_copy(Some(("src".into(), "dest".into())));

        // Same order as dav-server: source metadata, destination walk, root
        // create, then the children one by one.
        fs.symlink_metadata(&davpath("src")).await.unwrap();
        use futures_util::StreamExt;
        let mut listed = fs
            .read_dir(&davpath("dest"), ReadDirMeta::DataSymlink)
            .await
            .unwrap();
        while listed.next().await.is_some() {}
        fs.remove_file(&davpath("dest/old.txt")).await.unwrap();
        fs.remove_dir(&davpath("dest")).await.unwrap();
        fs.create_dir(&davpath("dest")).await.unwrap();
        fs.copy(&davpath("src/f.txt"), &davpath("dest/f.txt"))
            .await
            .unwrap();
        assert!(
            fs.copy(&davpath("src/bad:name.txt"), &davpath("dest/bad:name.txt"))
                .await
                .is_err()
        );
        drop(fs);

        assert_eq!(
            std::fs::read(fx.root.join("dest/old.txt")).unwrap(),
            b"old",
            "the original folder must be restored"
        );
        assert!(
            !fx.root.join("dest/f.txt").exists(),
            "no partial replacement tree may remain"
        );
        assert!(
            trash_entries(&fx.root).is_empty(),
            "the original folder must not be left in Trash"
        );
        assert!(
            member_paths(&fx, "sam").contains(&"dest".to_string()),
            "a failed COPY must keep the destination's member grant"
        );
        {
            let conn = fx.db.lock().unwrap();
            assert!(
                crate::db::get_access_link(&conn, "dest-folder-link")
                    .unwrap()
                    .is_some(),
                "a failed COPY must keep the destination's share link"
            );
        }
        assert!(fx.root.join("src/f.txt").exists());
    }

    /// The same recursive COPY succeeding replaces the destination: the
    /// parked original stays in Trash as one entry and its shares are
    /// revoked when the request settles.
    #[tokio::test]
    async fn grantfs_successful_recursive_copy_replaces_the_original_folder() {
        let fx = fixture();
        std::fs::create_dir_all(fx.root.join("src")).unwrap();
        std::fs::create_dir_all(fx.root.join("dest")).unwrap();
        std::fs::write(fx.root.join("src/f.txt"), b"new").unwrap();
        std::fs::write(fx.root.join("dest/old.txt"), b"old").unwrap();
        grant(&fx, "sam", "dest", CAP_VIEW);
        link(&fx, "dest-folder-link", "dest");
        let fs = GrantFs::new(&fx.root, admin(), fx.drive_id.clone(), fx.db.clone())
            .with_method("COPY")
            .with_copy(Some(("src".into(), "dest".into())));

        fs.symlink_metadata(&davpath("src")).await.unwrap();
        use futures_util::StreamExt;
        let mut listed = fs
            .read_dir(&davpath("dest"), ReadDirMeta::DataSymlink)
            .await
            .unwrap();
        while listed.next().await.is_some() {}
        fs.remove_file(&davpath("dest/old.txt")).await.unwrap();
        fs.remove_dir(&davpath("dest")).await.unwrap();
        fs.create_dir(&davpath("dest")).await.unwrap();
        fs.copy(&davpath("src/f.txt"), &davpath("dest/f.txt"))
            .await
            .unwrap();
        // While the copy builds, the live destination still holds the
        // original folder: the replacement is not exposed under its
        // shares, and the original's grant is not revoked yet.
        assert_eq!(
            std::fs::read(fx.root.join("dest/old.txt")).unwrap(),
            b"old",
            "the live destination still holds the original while building"
        );
        assert!(
            !fx.root.join("dest/f.txt").exists(),
            "the replacement must not appear at the live destination before the copy settles"
        );
        assert!(
            member_paths(&fx, "sam").contains(&"dest".to_string()),
            "the original's shares stay deferred until the copy settles"
        );
        drop(fs);

        assert_eq!(std::fs::read(fx.root.join("dest/f.txt")).unwrap(), b"new");
        assert!(!fx.root.join("dest/old.txt").exists());
        let entries = trash_entries(&fx.root);
        assert_eq!(entries.len(), 1, "the original folder is one trash entry");
        assert!(entries[0].ends_with("-dest"));
        assert!(
            !member_paths(&fx, "sam").contains(&"dest".to_string()),
            "a successful COPY must revoke the replaced folder's grant"
        );
        {
            let conn = fx.db.lock().unwrap();
            assert!(
                crate::db::get_access_link(&conn, "dest-folder-link")
                    .unwrap()
                    .is_none(),
                "a successful COPY must revoke the replaced folder's share link"
            );
        }
    }

    /// A case-only rename beneath a private folder must key private
    /// descendants (and a private child renamed itself) by logical path,
    /// not by the parent folder's opaque disk name.
    #[tokio::test]
    async fn grantfs_case_only_rename_beneath_a_private_folder_keeps_private_children() {
        let fx = fixture();
        force_exfat(&fx);
        {
            let conn = fx.db.lock().unwrap();
            crate::db::insert_user(&conn, "admin-1", "admin", "Admin", "hash", "admin").unwrap();
            crate::db::insert_user(&conn, "sam", "sam", "Sam", "hash", "user").unwrap();
            crate::files::mkdir_as(&conn, &fx.drive_id, "Vault", Some("admin-1")).unwrap();
        }
        let prefix = crate::private::prefix_of(&fx.root).unwrap();
        let vault_disk = fx
            .root
            .join(crate::private::disk_leaf(&fx.root, "Vault").unwrap());
        std::fs::create_dir_all(vault_disk.join("Inner")).unwrap();
        std::fs::write(vault_disk.join("Inner/plain.txt"), b"plain").unwrap();
        crate::private::create_with_id(&fx.root, "Vault/Inner/secret.txt", "admin-1", "secret-id")
            .unwrap();
        std::fs::write(
            vault_disk
                .join("Inner")
                .join(crate::private::disk_name(&prefix, "secret-id")),
            b"secret",
        )
        .unwrap();
        let fs =
            GrantFs::new(&fx.root, admin(), fx.drive_id.clone(), fx.db.clone()).with_method("MOVE");

        fs.symlink_metadata(&davpath("Vault/Inner")).await.unwrap();
        fs.remove_file(&davpath("Vault/INNER/plain.txt"))
            .await
            .unwrap();
        fs.remove_dir(&davpath("Vault/INNER")).await.unwrap();
        fs.rename(&davpath("Vault/Inner"), &davpath("Vault/INNER"))
            .await
            .unwrap();

        assert!(
            crate::private::item_at(&fx.root, "Vault/INNER/secret.txt").is_some(),
            "the private child must be re-keyed under the logical parent"
        );
        assert!(crate::private::item_at(&fx.root, "Vault/Inner/secret.txt").is_none());
        assert!(
            crate::private::children_of(&fx.root, "Vault/INNER")
                .values()
                .any(|item| item.path == "Vault/INNER/secret.txt"),
            "listing the renamed folder by logical path must find its private child"
        );
        assert_eq!(
            std::fs::read(vault_disk.join("INNER/plain.txt")).unwrap(),
            b"plain"
        );

        // The private child itself, renamed case-only: its disk entry keeps
        // its opaque name and only its row takes the new capitals.
        fs.symlink_metadata(&davpath("Vault/INNER/secret.txt"))
            .await
            .unwrap();
        fs.remove_file(&davpath("Vault/INNER/SECRET.txt"))
            .await
            .unwrap();
        fs.rename(
            &davpath("Vault/INNER/secret.txt"),
            &davpath("Vault/INNER/SECRET.txt"),
        )
        .await
        .unwrap();
        assert!(
            crate::private::item_at(&fx.root, "Vault/INNER/SECRET.txt").is_some(),
            "the private child itself must keep its row under the new capitals"
        );
        assert!(crate::private::item_at(&fx.root, "Vault/INNER/secret.txt").is_none());
        assert_eq!(
            std::fs::read(
                fx.root
                    .join(crate::private::disk_rel(&fx.root, "Vault/INNER/SECRET.txt"))
            )
            .unwrap(),
            b"secret"
        );
        drop(fs);
        assert!(trash_entries(&fx.root).is_empty());
    }

    /// An overwrite MOVE whose request spells the destination with
    /// different capitals than the stored entry must still revoke the
    /// replaced entry's grants and share links.
    #[tokio::test]
    async fn grantfs_move_over_a_differently_cased_destination_revokes_its_shares() {
        let fx = fixture();
        force_exfat(&fx);
        std::fs::create_dir(fx.root.join("Drop")).unwrap();
        std::fs::write(fx.root.join("Drop/Existing.txt"), b"old").unwrap();
        std::fs::write(fx.root.join("src.txt"), b"new").unwrap();
        grant(&fx, "sam", "Drop/Existing.txt", CAP_VIEW);
        link(&fx, "cased-dest-link", "Drop/Existing.txt");
        let fs =
            GrantFs::new(&fx.root, admin(), fx.drive_id.clone(), fx.db.clone()).with_method("MOVE");

        fs.symlink_metadata(&davpath("src.txt")).await.unwrap();
        fs.remove_file(&davpath("drop/existing.txt")).await.unwrap();
        fs.rename(&davpath("src.txt"), &davpath("drop/existing.txt"))
            .await
            .unwrap();
        drop(fs);

        assert_eq!(
            std::fs::read(fx.root.join("Drop/existing.txt")).unwrap(),
            b"new"
        );
        assert!(
            !member_paths(&fx, "sam").contains(&"Drop/Existing.txt".to_string()),
            "the replaced entry's stored grant must be revoked"
        );
        {
            let conn = fx.db.lock().unwrap();
            assert!(
                crate::db::get_access_link(&conn, "cased-dest-link")
                    .unwrap()
                    .is_none(),
                "the replaced entry's stored share link must be revoked"
            );
        }
        let entries = trash_entries(&fx.root);
        assert_eq!(entries.len(), 1);
        assert!(entries[0].ends_with("-Existing.txt"), "{entries:?}");
    }

    /// The COPY twin of the differently cased overwrite: the staged copy
    /// lands on the same entry and its stored shares die with the original.
    #[tokio::test]
    async fn grantfs_copy_over_a_differently_cased_destination_revokes_its_shares() {
        let fx = fixture();
        force_exfat(&fx);
        std::fs::create_dir(fx.root.join("Drop")).unwrap();
        std::fs::write(fx.root.join("Drop/Existing.txt"), b"old").unwrap();
        std::fs::write(fx.root.join("src.txt"), b"new").unwrap();
        grant(&fx, "sam", "Drop/Existing.txt", CAP_VIEW);
        link(&fx, "cased-dest-link", "Drop/Existing.txt");
        let fs =
            GrantFs::new(&fx.root, admin(), fx.drive_id.clone(), fx.db.clone()).with_method("COPY");

        fs.symlink_metadata(&davpath("src.txt")).await.unwrap();
        fs.remove_file(&davpath("drop/existing.txt")).await.unwrap();
        fs.copy(&davpath("src.txt"), &davpath("drop/existing.txt"))
            .await
            .unwrap();
        drop(fs);

        assert_eq!(
            std::fs::read(fx.root.join("Drop/existing.txt")).unwrap(),
            b"new"
        );
        assert_eq!(std::fs::read(fx.root.join("src.txt")).unwrap(), b"new");
        assert!(
            !member_paths(&fx, "sam").contains(&"Drop/Existing.txt".to_string()),
            "the replaced entry's stored grant must be revoked"
        );
        {
            let conn = fx.db.lock().unwrap();
            assert!(
                crate::db::get_access_link(&conn, "cased-dest-link")
                    .unwrap()
                    .is_none(),
                "the replaced entry's stored share link must be revoked"
            );
        }
        let entries = trash_entries(&fx.root);
        assert_eq!(entries.len(), 1);
        assert!(entries[0].ends_with("-Existing.txt"), "{entries:?}");
    }

    /// An overwrite must revoke grants stored under a third spelling:
    /// neither the entry's stored capitals nor the request's capitals
    /// (the grant and link here use two more), so only the ids captured
    /// before the rename can find them.
    #[tokio::test]
    async fn grantfs_overwrite_revokes_grants_stored_under_another_casing() {
        let fx = fixture();
        force_exfat(&fx);
        std::fs::create_dir(fx.root.join("Drop")).unwrap();
        std::fs::write(fx.root.join("Drop/Existing.txt"), b"old").unwrap();
        std::fs::write(fx.root.join("src.txt"), b"new").unwrap();
        grant(&fx, "sam", "DROP/EXISTING.TXT", CAP_VIEW);
        grant(&fx, "sam", "Drop/Existing.txt", CAP_VIEW);
        link(&fx, "alias-dest-link", "drop/Existing.TXT");
        let fs =
            GrantFs::new(&fx.root, admin(), fx.drive_id.clone(), fx.db.clone()).with_method("COPY");

        fs.symlink_metadata(&davpath("src.txt")).await.unwrap();
        fs.remove_file(&davpath("drop/existing.txt")).await.unwrap();
        fs.copy(&davpath("src.txt"), &davpath("drop/existing.txt"))
            .await
            .unwrap();
        drop(fs);

        assert_eq!(
            std::fs::read(fx.root.join("Drop/existing.txt")).unwrap(),
            b"new"
        );
        assert!(
            !member_paths(&fx, "sam").contains(&"DROP/EXISTING.TXT".to_string()),
            "the grant stored in all capitals must be revoked"
        );
        assert!(
            !member_paths(&fx, "sam").contains(&"Drop/Existing.txt".to_string()),
            "the grant stored under the entry spelling must be revoked"
        );
        {
            let conn = fx.db.lock().unwrap();
            assert!(
                crate::db::get_access_link(&conn, "alias-dest-link")
                    .unwrap()
                    .is_none(),
                "the link stored under another casing must be revoked"
            );
        }
        assert_eq!(trash_entries(&fx.root).len(), 1);
    }

    /// Rolling back a deferred flush revokes only the entries that
    /// stay in Trash: an entry restored to its path keeps its grants,
    /// and an entry blocked by an occupant loses only its own.
    #[test]
    fn grantfs_restore_or_revoke_keeps_grants_of_restored_entries_only() {
        let fx = fixture();
        std::fs::write(fx.root.join("first.txt"), b"first").unwrap();
        std::fs::write(fx.root.join("second.txt"), b"second").unwrap();
        grant(&fx, "sam", "first.txt", CAP_VIEW);
        grant(&fx, "sam", "second.txt", CAP_VIEW);
        let fs = GrantFs::new(&fx.root, admin(), fx.drive_id.clone(), fx.db.clone());
        let mut moves = Vec::new();
        {
            let conn = fx.db.lock().unwrap();
            for stored in ["first.txt", "second.txt"] {
                let (trash, captured) = crate::files::delete_to_trash_deferring_revoke_captured(
                    &conn,
                    &fx.drive_id,
                    stored,
                )
                .unwrap();
                moves.push(ReplacedDestination {
                    stored: stored.to_string(),
                    trash,
                    captured,
                });
            }
        }
        // An occupant in the second entry's place blocks its restore.
        std::fs::write(fx.root.join("second.txt"), b"occupant").unwrap();
        {
            let conn = fx.db.lock().unwrap();
            fs.restore_or_revoke_replaced(&conn, &moves);
        }

        assert_eq!(
            std::fs::read(fx.root.join("first.txt")).unwrap(),
            b"first",
            "the restored entry is back at its path"
        );
        assert_eq!(
            std::fs::read(fx.root.join("second.txt")).unwrap(),
            b"occupant",
            "the occupant is not overwritten by the blocked restore"
        );
        assert!(
            member_paths(&fx, "sam").contains(&"first.txt".to_string()),
            "the restored entry keeps its grant"
        );
        assert!(
            !member_paths(&fx, "sam").contains(&"second.txt".to_string()),
            "the entry left in Trash loses its grant"
        );
        assert_eq!(trash_entries(&fx.root).len(), 1);
    }

    /// Make revoking one grant fail, the way a database error at
    /// revoke time would: deleting that access member aborts.
    fn fail_revoke_for(fx: &Fixture, member_id: &str) {
        let conn = fx.db.lock().unwrap();
        conn.execute(
            &format!(
                "CREATE TRIGGER fail_revoke_test BEFORE DELETE ON access_members \
                 WHEN OLD.id = '{member_id}' \
                 BEGIN SELECT RAISE(ABORT, 'revoke failed'); END"
            ),
            [],
        )
        .unwrap();
    }

    /// Revoking replaced destinations is all-or-nothing: when a later
    /// entry's grant deletion fails, the earlier entries' deletions
    /// roll back with it, so an overwrite that then restores the
    /// originals from Trash brings every share back instead of
    /// restoring an entry with missing grants.
    #[test]
    fn grantfs_revoke_replaced_destination_rolls_back_every_grant_when_a_later_one_fails() {
        let fx = fixture();
        std::fs::write(fx.root.join("first.txt"), b"first").unwrap();
        std::fs::write(fx.root.join("second.txt"), b"second").unwrap();
        grant(&fx, "sam", "first.txt", CAP_VIEW);
        grant(&fx, "sam", "second.txt", CAP_VIEW);
        let fs = GrantFs::new(&fx.root, admin(), fx.drive_id.clone(), fx.db.clone());
        let mut moves = Vec::new();
        {
            let conn = fx.db.lock().unwrap();
            for stored in ["first.txt", "second.txt"] {
                let (trash, captured) = crate::files::delete_to_trash_deferring_revoke_captured(
                    &conn,
                    &fx.drive_id,
                    stored,
                )
                .unwrap();
                moves.push(ReplacedDestination {
                    stored: stored.to_string(),
                    trash,
                    captured,
                });
            }
        }
        fail_revoke_for(&fx, "g-sam-second.txt");
        {
            let conn = fx.db.lock().unwrap();
            assert!(
                fs.revoke_replaced_destination(&conn, &moves).is_err(),
                "revoking a grant the database refuses must fail"
            );
        }
        assert!(
            member_paths(&fx, "sam").contains(&"first.txt".to_string()),
            "the earlier entry's grant survives the rolled-back revoke"
        );
        assert!(
            member_paths(&fx, "sam").contains(&"second.txt".to_string()),
            "the failing entry's grant survives the rolled-back revoke"
        );

        {
            let conn = fx.db.lock().unwrap();
            conn.execute_batch("DROP TRIGGER fail_revoke_test").unwrap();
            fs.revoke_replaced_destination(&conn, &moves)
                .expect("revoking every captured grant succeeds without the failure");
        }
        assert!(
            !member_paths(&fx, "sam").contains(&"first.txt".to_string()),
            "a successful revoke still deletes the first entry's grant"
        );
        assert!(
            !member_paths(&fx, "sam").contains(&"second.txt".to_string()),
            "a successful revoke still deletes the second entry's grant"
        );
    }

    /// A RELEASE SQLite rejects at commit time must roll the
    /// savepoint back and close the transaction: returning the
    /// failure with the transaction still open would let the shared
    /// connection keep seeing the deletions the caller is about to
    /// undo on disk. A deferred foreign key on a temp table makes
    /// the outermost RELEASE fail the way a real commit failure
    /// would, with the savepoint still active.
    #[test]
    fn a_rejected_savepoint_release_rolls_back_and_closes_the_transaction() {
        let fx = fixture();
        let conn = fx.db.lock().unwrap();
        conn.execute_batch(
            "CREATE TEMP TABLE revoke_sp_parent (id TEXT PRIMARY KEY); \
             CREATE TEMP TABLE revoke_sp_child ( \
               id TEXT PRIMARY KEY, \
               parent_id TEXT NOT NULL REFERENCES revoke_sp_parent(id) DEFERRABLE INITIALLY DEFERRED \
             );",
        )
        .unwrap();
        let count_children = |conn: &rusqlite::Connection| -> i64 {
            conn.query_row("SELECT COUNT(*) FROM revoke_sp_child", [], |row| row.get(0))
                .unwrap()
        };

        let savepoint = RevokeSavepoint::new(&conn).unwrap();
        conn.execute(
            "INSERT INTO revoke_sp_child (id, parent_id) VALUES ('orphan', 'missing')",
            [],
        )
        .unwrap();
        assert!(
            savepoint.commit().is_err(),
            "SQLite rejects the RELEASE over the deferred violation"
        );
        assert!(
            conn.is_autocommit(),
            "no transaction is left open after the rejected release"
        );
        assert_eq!(
            count_children(&conn),
            0,
            "the rolled-back insert is gone, not pending in an open transaction"
        );

        // The same guard commits cleanly once the writes are valid.
        let savepoint = RevokeSavepoint::new(&conn).unwrap();
        conn.execute("INSERT INTO revoke_sp_parent (id) VALUES ('kept')", [])
            .unwrap();
        conn.execute(
            "INSERT INTO revoke_sp_child (id, parent_id) VALUES ('kept-child', 'kept')",
            [],
        )
        .unwrap();
        savepoint
            .commit()
            .expect("a valid release commits the savepoint");
        assert!(conn.is_autocommit(), "the release closed the transaction");
        assert_eq!(count_children(&conn), 1, "the committed insert landed");

        // And dropping the guard without committing rolls back too.
        let savepoint = RevokeSavepoint::new(&conn).unwrap();
        conn.execute(
            "INSERT INTO revoke_sp_child (id, parent_id) VALUES ('dropped-child', 'kept')",
            [],
        )
        .unwrap();
        drop(savepoint);
        assert!(conn.is_autocommit(), "the drop closed the transaction");
        assert_eq!(
            count_children(&conn),
            1,
            "the dropped savepoint's insert was rolled back"
        );
    }

    /// Revocation is part of a file COPY overwrite's commit: when it
    /// fails, the copy refuses, the installed file is taken back and
    /// the replaced entry is restored from Trash with its grant --
    /// the overwrite must never succeed with stale grants active on
    /// the new file.
    #[tokio::test]
    async fn grantfs_copy_overwrite_rolls_back_when_revoking_the_replaced_entry_fails() {
        let fx = fixture();
        std::fs::write(fx.root.join("existing.txt"), b"old").unwrap();
        std::fs::write(fx.root.join("src.txt"), b"new").unwrap();
        grant(&fx, "sam", "existing.txt", CAP_VIEW);
        fail_revoke_for(&fx, "g-sam-existing.txt");
        let fs =
            GrantFs::new(&fx.root, admin(), fx.drive_id.clone(), fx.db.clone()).with_method("COPY");

        fs.symlink_metadata(&davpath("src.txt")).await.unwrap();
        fs.remove_file(&davpath("existing.txt")).await.unwrap();
        let err = fs
            .copy(&davpath("src.txt"), &davpath("existing.txt"))
            .await
            .unwrap_err();
        assert_eq!(err, FsError::GeneralFailure);
        drop(fs);

        assert_eq!(std::fs::read(fx.root.join("existing.txt")).unwrap(), b"old");
        assert_eq!(std::fs::read(fx.root.join("src.txt")).unwrap(), b"new");
        assert!(
            member_paths(&fx, "sam").contains(&"existing.txt".to_string()),
            "the restored entry keeps its grant"
        );
        assert!(
            trash_entries(&fx.root).is_empty(),
            "the replaced entry went back from Trash"
        );
    }

    /// The MOVE twin: a failed revocation after the rename lands
    /// puts the source back and restores the replaced destination,
    /// instead of reporting success with its grants on the moved file.
    #[tokio::test]
    async fn grantfs_move_overwrite_rolls_back_when_revoking_the_replaced_entry_fails() {
        let fx = fixture();
        std::fs::write(fx.root.join("existing.txt"), b"old").unwrap();
        std::fs::write(fx.root.join("src.txt"), b"new").unwrap();
        grant(&fx, "sam", "existing.txt", CAP_VIEW);
        fail_revoke_for(&fx, "g-sam-existing.txt");
        let fs =
            GrantFs::new(&fx.root, admin(), fx.drive_id.clone(), fx.db.clone()).with_method("MOVE");

        fs.symlink_metadata(&davpath("src.txt")).await.unwrap();
        fs.remove_file(&davpath("existing.txt")).await.unwrap();
        let err = fs
            .rename(&davpath("src.txt"), &davpath("existing.txt"))
            .await
            .unwrap_err();
        assert_eq!(err, FsError::GeneralFailure);
        drop(fs);

        assert_eq!(std::fs::read(fx.root.join("existing.txt")).unwrap(), b"old");
        assert_eq!(std::fs::read(fx.root.join("src.txt")).unwrap(), b"new");
        assert!(
            member_paths(&fx, "sam").contains(&"existing.txt".to_string()),
            "the restored entry keeps its grant"
        );
        assert!(
            trash_entries(&fx.root).is_empty(),
            "the replaced entry went back from Trash"
        );
    }

    /// The folder COPY twin: a failed revocation at publish takes
    /// the published tree back into the holder and restores the
    /// original folder, so the settle refuses instead of succeeding
    /// with the original folder's shares on the replacement tree.
    #[tokio::test]
    async fn grantfs_folder_copy_rolls_back_when_revoking_the_replaced_folder_fails() {
        let fx = fixture();
        std::fs::create_dir_all(fx.root.join("src")).unwrap();
        std::fs::create_dir_all(fx.root.join("dest")).unwrap();
        std::fs::write(fx.root.join("src/f.txt"), b"new").unwrap();
        std::fs::write(fx.root.join("dest/old.txt"), b"old").unwrap();
        grant(&fx, "sam", "dest", CAP_VIEW);
        fail_revoke_for(&fx, "g-sam-dest");
        let fs = GrantFs::new(&fx.root, admin(), fx.drive_id.clone(), fx.db.clone())
            .with_method("COPY")
            .with_copy(Some(("src".into(), "dest".into())));

        fs.symlink_metadata(&davpath("src")).await.unwrap();
        use futures_util::StreamExt;
        let mut listed = fs
            .read_dir(&davpath("dest"), ReadDirMeta::DataSymlink)
            .await
            .unwrap();
        while listed.next().await.is_some() {}
        fs.remove_file(&davpath("dest/old.txt")).await.unwrap();
        fs.remove_dir(&davpath("dest")).await.unwrap();
        fs.create_dir(&davpath("dest")).await.unwrap();
        fs.copy(&davpath("src/f.txt"), &davpath("dest/f.txt"))
            .await
            .unwrap();
        drop(fs);

        assert_eq!(std::fs::read(fx.root.join("dest/old.txt")).unwrap(), b"old");
        assert!(
            !fx.root.join("dest/f.txt").exists(),
            "the published replacement tree was taken back"
        );
        assert!(
            member_paths(&fx, "sam").contains(&"dest".to_string()),
            "the restored folder keeps its grant"
        );
        assert!(
            trash_entries(&fx.root).is_empty(),
            "the replaced folder went back from Trash"
        );
    }

    /// The fold merges the Deseret capitals, but exFAT keeps the pair as
    /// distinct entries: a MOVE from one existing Deseret twin onto the
    /// other is an overwrite of a different entry, not a case-only
    /// rename. The buffered destination removal must land and the
    /// source must take the destination name, instead of the move
    /// dropping the removal and failing at the no-replace rename.
    #[tokio::test]
    async fn grantfs_move_overwrites_a_distinct_deseret_twin_on_exfat() {
        let fx = fixture();
        force_exfat(&fx);
        let src_name = "\u{10400}.txt";
        let dest_name = "\u{10428}.txt";
        // DavPath only takes printable ASCII, so the names travel
        // percent-encoded and decode to the Deseret spellings.
        let src_uri = "%F0%90%90%80.txt";
        let dest_uri = "%F0%90%90%A8.txt";
        std::fs::write(fx.root.join(src_name), b"new").unwrap();
        std::fs::write(fx.root.join(dest_name), b"old").unwrap();
        let fs =
            GrantFs::new(&fx.root, admin(), fx.drive_id.clone(), fx.db.clone()).with_method("MOVE");

        fs.symlink_metadata(&davpath(src_uri)).await.unwrap();
        fs.remove_file(&davpath(dest_uri)).await.unwrap();
        fs.rename(&davpath(src_uri), &davpath(dest_uri))
            .await
            .unwrap();
        drop(fs);

        assert_eq!(std::fs::read(fx.root.join(dest_name)).unwrap(), b"new");
        assert!(!fx.root.join(src_name).exists());
        assert_eq!(
            trash_entries(&fx.root).len(),
            1,
            "the replaced twin went to Trash"
        );
    }

    /// On a case-sensitive drive two entries can differ only in capitals.
    /// Resolving a request must return the exact twin it names, never the
    /// first case-insensitive match in the folder -- and a spelling with
    /// no exact twin names nothing. On a case-insensitive drive an exact
    /// match still wins over an earlier case-insensitive one.
    #[test]
    fn actual_logical_rel_prefers_the_exact_twin() {
        let fx = fixture();
        std::fs::write(fx.root.join("File.txt"), b"upper").unwrap();
        std::fs::write(fx.root.join("file.txt"), b"lower").unwrap();
        assert_eq!(
            crate::files::actual_logical_rel(&fx.root, "file.txt").as_deref(),
            Some("file.txt")
        );
        assert_eq!(
            crate::files::actual_logical_rel(&fx.root, "File.txt").as_deref(),
            Some("File.txt")
        );
        assert_eq!(
            crate::files::actual_logical_rel(&fx.root, "FILE.txt"),
            None,
            "a spelling with no exact twin names nothing on a case-sensitive drive"
        );

        let ci = fixture_named("drive-exact-ci");
        force_exfat(&ci);
        std::fs::write(ci.root.join("File.txt"), b"upper").unwrap();
        std::fs::write(ci.root.join("file.txt"), b"lower").unwrap();
        assert_eq!(
            crate::files::actual_logical_rel(&ci.root, "file.txt").as_deref(),
            Some("file.txt"),
            "an exact match wins even where case-insensitive aliasing is allowed"
        );
    }

    /// A WebDAV delete on a case-sensitive drive trashes only the exact
    /// entry the request names: a member with edit on `file.txt` cannot
    /// trash its `File.txt` twin by naming the twin's letters, and a name
    /// with no exact twin trashes nothing at all.
    #[tokio::test]
    async fn grantfs_delete_trashes_only_the_exact_case_twin() {
        let fx = fixture();
        std::fs::write(fx.root.join("File.txt"), b"victim").unwrap();
        std::fs::write(fx.root.join("file.txt"), b"target").unwrap();
        grant(&fx, "sam", "file.txt", crate::access::CAP_ALL);
        let fs = GrantFs::new(&fx.root, member("sam"), fx.drive_id.clone(), fx.db.clone());

        fs.remove_file(&davpath("file.txt")).await.unwrap();
        drop(fs);

        assert_eq!(
            std::fs::read(fx.root.join("File.txt")).unwrap(),
            b"victim",
            "the case twin must survive"
        );
        assert!(!fx.root.join("file.txt").exists());
        let entries = trash_entries(&fx.root);
        assert_eq!(entries.len(), 1);
        assert!(entries[0].ends_with("-file.txt"), "{entries:?}");

        // A request for a spelling that matches no exact entry fails
        // instead of flushing the buffered remove onto a case twin.
        let fs = GrantFs::new(&fx.root, admin(), fx.drive_id.clone(), fx.db.clone());
        assert_eq!(
            fs.remove_file(&davpath("FILE.txt")).await.unwrap_err(),
            FsError::NotFound
        );
        drop(fs);
        assert_eq!(std::fs::read(fx.root.join("File.txt")).unwrap(), b"victim");
        assert_eq!(trash_entries(&fx.root).len(), 1);
    }

    /// A capitals-only MOVE of a private leaf file on a case-insensitive
    /// drive: the leaf's disk name is opaque, so the case-only change must
    /// be detected on the logical paths. Only the private row moves.
    #[tokio::test]
    async fn grantfs_case_only_move_of_a_private_leaf_file_on_exfat() {
        let fx = fixture();
        force_exfat(&fx);
        {
            let conn = fx.db.lock().unwrap();
            crate::db::insert_user(&conn, "admin-1", "admin", "Admin", "hash", "admin").unwrap();
        }
        std::fs::create_dir(fx.root.join("docs")).unwrap();
        crate::private::create_with_id(&fx.root, "docs/Secret.txt", "admin-1", "leaf-secret-id")
            .unwrap();
        let prefix = crate::private::prefix_of(&fx.root).unwrap();
        std::fs::write(
            fx.root
                .join("docs")
                .join(crate::private::disk_name(&prefix, "leaf-secret-id")),
            b"secret",
        )
        .unwrap();
        let fs =
            GrantFs::new(&fx.root, admin(), fx.drive_id.clone(), fx.db.clone()).with_method("MOVE");

        fs.symlink_metadata(&davpath("docs/Secret.txt"))
            .await
            .unwrap();
        fs.remove_file(&davpath("docs/SECRET.txt")).await.unwrap();
        fs.rename(&davpath("docs/Secret.txt"), &davpath("docs/SECRET.txt"))
            .await
            .unwrap();

        assert!(crate::private::item_at(&fx.root, "docs/SECRET.txt").is_some());
        assert!(crate::private::item_at(&fx.root, "docs/Secret.txt").is_none());
        assert_eq!(
            std::fs::read(
                fx.root
                    .join(crate::private::disk_rel(&fx.root, "docs/SECRET.txt"))
            )
            .unwrap(),
            b"secret"
        );
        drop(fs);
        assert!(trash_entries(&fx.root).is_empty());
    }

    /// A MOVE to the very same file through its VFAT short leaf name:
    /// the outer same-entry check passes by identity, and the inner
    /// rename must take that verdict instead of requiring the name
    /// fold to equate the long and short spellings -- otherwise it
    /// falls through to a no-replace rename onto the occupied
    /// destination. The hard link stands in for the short name on
    /// this host: the kernel resolves both spellings to the one
    /// entry, and the VFAT rules say the second spelling is an
    /// alias, not a second entry. The file, its grant and the trash
    /// all stay exactly as they were under the stored long name.
    #[tokio::test]
    async fn grantfs_move_to_same_file_through_vfat_short_leaf_name() {
        let fx = fixture();
        crate::files::fsrules::force_rules_for_tests(
            &fx.root,
            crate::files::fsrules::FsRules::for_fs("vfat"),
        );
        std::fs::write(fx.root.join("longname.txt"), b"note").unwrap();
        std::fs::hard_link(fx.root.join("longname.txt"), fx.root.join("LONGNA~1.TXT")).unwrap();
        grant(&fx, "sam", "longname.txt", crate::access::CAP_ALL);
        let fs =
            GrantFs::new(&fx.root, admin(), fx.drive_id.clone(), fx.db.clone()).with_method("MOVE");

        fs.symlink_metadata(&davpath("longname.txt")).await.unwrap();
        // dav-server walks the existing destination (the same entry
        // under its short name) as a delete before the rename.
        fs.remove_file(&davpath("LONGNA~1.TXT")).await.unwrap();
        fs.rename(&davpath("longname.txt"), &davpath("LONGNA~1.TXT"))
            .await
            .unwrap();

        assert_eq!(
            std::fs::read(fx.root.join("longname.txt")).unwrap(),
            b"note",
            "the entry stays under its stored long name"
        );
        assert_eq!(
            member_paths(&fx, "sam"),
            vec!["longname.txt".to_string()],
            "the grant stays on the stored long name"
        );
        drop(fs);
        assert!(trash_entries(&fx.root).is_empty());
    }

    /// The destination changed while a copy's bytes were staging (here a
    /// replacement-value install lands a new entry at the address): the
    /// publish must refuse without flushing the buffered walk, so the
    /// replacement keeps its contents and no staged temp is left behind.
    #[tokio::test]
    async fn grantfs_copy_publish_refuses_a_destination_replaced_while_staging() {
        let fx = fixture();
        std::fs::create_dir_all(fx.root.join("docs")).unwrap();
        std::fs::create_dir_all(fx.root.join("drop")).unwrap();
        std::fs::write(fx.root.join("docs/a.txt"), b"copy").unwrap();
        std::fs::write(fx.root.join("drop/existing.txt"), b"original").unwrap();
        let fs =
            GrantFs::new(&fx.root, admin(), fx.drive_id.clone(), fx.db.clone()).with_method("COPY");

        // dav-server's destination walk buffers the remove; the copy
        // itself stages first and captures the original entry.
        fs.remove_file(&davpath("drop/existing.txt")).await.unwrap();
        let mut staged = fs
            .inner
            .stage_copy("docs/a.txt", "drop/existing.txt")
            .unwrap();
        // Another writer installs its own file at the destination address.
        std::fs::write(fx.root.join("drop/winner.tmp"), b"winner").unwrap();
        std::fs::rename(
            fx.root.join("drop/winner.tmp"),
            fx.root.join("drop/existing.txt"),
        )
        .unwrap();

        assert_eq!(
            fs.commit_staged_copy(&mut staged, "drop/existing.txt"),
            Err(FsError::Exists)
        );
        staged.discard();
        drop(fs);

        assert_eq!(
            std::fs::read(fx.root.join("drop/existing.txt")).unwrap(),
            b"winner",
            "the concurrent replacement must survive the refused copy"
        );
        assert!(
            trash_entries(&fx.root).is_empty(),
            "the buffered walk was never flushed"
        );
        let names: Vec<String> = std::fs::read_dir(fx.root.join("drop"))
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(
            names,
            vec!["existing.txt".to_string()],
            "no staged temp is left"
        );
    }

    /// A recursive folder COPY builds under a request-owned staging tree:
    /// the live destination keeps holding the original folder (with its
    /// shares) until the whole tree has built, then the staging tree
    /// publishes at once and the original lands in Trash as one entry.
    #[tokio::test]
    async fn grantfs_recursive_copy_publishes_the_staging_tree_only_when_it_settles() {
        let fx = fixture();
        std::fs::create_dir_all(fx.root.join("src/sub")).unwrap();
        std::fs::create_dir_all(fx.root.join("dest")).unwrap();
        std::fs::write(fx.root.join("src/f.txt"), b"new").unwrap();
        std::fs::write(fx.root.join("src/sub/g.txt"), b"nested").unwrap();
        std::fs::write(fx.root.join("dest/old.txt"), b"old").unwrap();
        let fs = GrantFs::new(&fx.root, admin(), fx.drive_id.clone(), fx.db.clone())
            .with_method("COPY")
            .with_copy(Some(("src".into(), "dest".into())));

        fs.symlink_metadata(&davpath("src")).await.unwrap();
        use futures_util::StreamExt;
        let mut listed = fs
            .read_dir(&davpath("dest"), ReadDirMeta::DataSymlink)
            .await
            .unwrap();
        while listed.next().await.is_some() {}
        fs.remove_file(&davpath("dest/old.txt")).await.unwrap();
        fs.remove_dir(&davpath("dest")).await.unwrap();
        fs.create_dir(&davpath("dest")).await.unwrap();
        fs.create_dir(&davpath("dest/sub")).await.unwrap();
        fs.copy(&davpath("src/f.txt"), &davpath("dest/f.txt"))
            .await
            .unwrap();
        fs.copy(&davpath("src/sub/g.txt"), &davpath("dest/sub/g.txt"))
            .await
            .unwrap();

        assert_eq!(
            std::fs::read(fx.root.join("dest/old.txt")).unwrap(),
            b"old",
            "the live destination still holds the original while building"
        );
        assert!(!fx.root.join("dest/f.txt").exists());
        assert!(!fx.root.join("dest/sub").exists());
        drop(fs);

        assert_eq!(std::fs::read(fx.root.join("dest/f.txt")).unwrap(), b"new");
        assert_eq!(
            std::fs::read(fx.root.join("dest/sub/g.txt")).unwrap(),
            b"nested"
        );
        assert!(!fx.root.join("dest/old.txt").exists());
        let entries = trash_entries(&fx.root);
        assert_eq!(entries.len(), 1, "the original folder is one trash entry");
        assert!(entries[0].ends_with("-dest"));
        let names: Vec<String> = std::fs::read_dir(&fx.root)
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        assert!(
            !names.iter().any(|n| n.contains("-copy.")),
            "no staging tree is left behind: {names:?}"
        );
    }

    /// A recursive COPY whose root create names a different path than
    /// the endpoint dav.rs staged the request under must be refused at
    /// the root, never built at the live destination dav-server already
    /// walked. The buffered walk of that destination is abandoned, so
    /// the original folder and its shares survive exactly as they were.
    #[tokio::test]
    async fn grantfs_copy_root_mismatch_refuses_instead_of_building_live() {
        let fx = fixture();
        std::fs::create_dir_all(fx.root.join("src")).unwrap();
        std::fs::write(fx.root.join("src/f.txt"), b"new").unwrap();
        std::fs::create_dir_all(fx.root.join("other")).unwrap();
        std::fs::write(fx.root.join("other/old.txt"), b"old").unwrap();
        grant(&fx, "sam", "other", CAP_VIEW);
        link(&fx, "other-folder-link", "other");
        let fs = GrantFs::new(&fx.root, admin(), fx.drive_id.clone(), fx.db.clone())
            .with_method("COPY")
            .with_copy(Some(("src".into(), "dest".into())));

        // Same order as dav-server: source metadata, destination walk,
        // then the root create at the path dav-server resolved.
        fs.symlink_metadata(&davpath("src")).await.unwrap();
        use futures_util::StreamExt;
        let mut listed = fs
            .read_dir(&davpath("other"), ReadDirMeta::DataSymlink)
            .await
            .unwrap();
        while listed.next().await.is_some() {}
        fs.remove_file(&davpath("other/old.txt")).await.unwrap();
        fs.remove_dir(&davpath("other")).await.unwrap();
        assert_eq!(
            fs.create_dir(&davpath("other")).await.unwrap_err(),
            FsError::Forbidden,
            "a root create away from the staging endpoint is refused"
        );
        drop(fs);

        assert_eq!(
            std::fs::read(fx.root.join("other/old.txt")).unwrap(),
            b"old",
            "the original folder must survive a refused COPY root"
        );
        assert!(!fx.root.join("other/f.txt").exists());
        assert!(
            !fx.root.join("dest").exists(),
            "nothing is built at the staged endpoint either"
        );
        assert!(trash_entries(&fx.root).is_empty());
        assert!(member_paths(&fx, "sam").contains(&"other".to_string()));
        {
            let conn = fx.db.lock().unwrap();
            assert!(
                crate::db::get_access_link(&conn, "other-folder-link")
                    .unwrap()
                    .is_some(),
                "a refused COPY must keep the destination's share link"
            );
        }
        assert!(fx.root.join("src/f.txt").exists());
    }

    /// The file COPY twin: a copy call whose destination is not the
    /// endpoint dav.rs staged the request under (and not a child of a
    /// staging tree) is refused instead of installing at the live
    /// destination dav-server already walked.
    #[tokio::test]
    async fn grantfs_file_copy_mismatch_refuses_instead_of_installing_live() {
        let fx = fixture();
        std::fs::write(fx.root.join("src.txt"), b"source").unwrap();
        std::fs::write(fx.root.join("other.txt"), b"destination").unwrap();
        grant(&fx, "sam", "other.txt", CAP_VIEW);
        link(&fx, "other-file-link", "other.txt");
        let fs = GrantFs::new(&fx.root, admin(), fx.drive_id.clone(), fx.db.clone())
            .with_method("COPY")
            .with_copy(Some(("src.txt".into(), "dest.txt".into())));

        fs.symlink_metadata(&davpath("src.txt")).await.unwrap();
        fs.remove_file(&davpath("other.txt")).await.unwrap();
        assert_eq!(
            fs.copy(&davpath("src.txt"), &davpath("other.txt"))
                .await
                .unwrap_err(),
            FsError::Forbidden,
            "a copy away from the staging endpoint is refused"
        );
        drop(fs);

        assert_eq!(
            std::fs::read(fx.root.join("other.txt")).unwrap(),
            b"destination",
            "the original file must survive a refused COPY"
        );
        assert_eq!(std::fs::read(fx.root.join("src.txt")).unwrap(), b"source");
        assert!(trash_entries(&fx.root).is_empty());
        assert!(member_paths(&fx, "sam").contains(&"other.txt".to_string()));
        {
            let conn = fx.db.lock().unwrap();
            assert!(
                crate::db::get_access_link(&conn, "other-file-link")
                    .unwrap()
                    .is_some(),
                "a refused COPY must keep the destination's share link"
            );
        }
    }

    /// A recursive COPY to a brand-new destination also publishes only at
    /// settle; before that, neither the destination nor (for a private
    /// source) its private rows exist at the final paths.
    #[tokio::test]
    async fn grantfs_recursive_copy_to_a_new_destination_publishes_at_settle() {
        let fx = fixture();
        std::fs::create_dir_all(fx.root.join("src")).unwrap();
        std::fs::write(fx.root.join("src/a.txt"), b"a").unwrap();
        let fs = GrantFs::new(&fx.root, admin(), fx.drive_id.clone(), fx.db.clone())
            .with_method("COPY")
            .with_copy(Some(("src".into(), "fresh".into())));

        fs.symlink_metadata(&davpath("src")).await.unwrap();
        fs.create_dir(&davpath("fresh")).await.unwrap();
        fs.copy(&davpath("src/a.txt"), &davpath("fresh/a.txt"))
            .await
            .unwrap();
        assert!(
            !fx.root.join("fresh").exists(),
            "the new destination appears only when the copy publishes"
        );
        drop(fs);

        assert_eq!(std::fs::read(fx.root.join("fresh/a.txt")).unwrap(), b"a");
        assert!(trash_entries(&fx.root).is_empty());
    }

    /// A recursive COPY that fails on a child discards only its staging
    /// tree. The live destination -- the original folder, its shares, and
    /// a concurrent write that landed in it while the copy was building --
    /// survives untouched: rollback never recursively deletes the live path.
    #[tokio::test]
    async fn grantfs_failed_recursive_copy_never_deletes_the_live_destination() {
        let fx = fixture();
        force_exfat(&fx);
        std::fs::create_dir_all(fx.root.join("src")).unwrap();
        std::fs::create_dir_all(fx.root.join("dest")).unwrap();
        std::fs::write(fx.root.join("src/f.txt"), b"new").unwrap();
        std::fs::write(fx.root.join("src/bad:name.txt"), b"bad").unwrap();
        std::fs::write(fx.root.join("dest/old.txt"), b"old").unwrap();
        grant(&fx, "sam", "dest", CAP_VIEW);
        link(&fx, "dest-folder-link-2", "dest");
        let fs = GrantFs::new(&fx.root, admin(), fx.drive_id.clone(), fx.db.clone())
            .with_method("COPY")
            .with_copy(Some(("src".into(), "dest".into())));

        fs.symlink_metadata(&davpath("src")).await.unwrap();
        use futures_util::StreamExt;
        let mut listed = fs
            .read_dir(&davpath("dest"), ReadDirMeta::DataSymlink)
            .await
            .unwrap();
        while listed.next().await.is_some() {}
        fs.remove_file(&davpath("dest/old.txt")).await.unwrap();
        fs.remove_dir(&davpath("dest")).await.unwrap();
        fs.create_dir(&davpath("dest")).await.unwrap();
        fs.copy(&davpath("src/f.txt"), &davpath("dest/f.txt"))
            .await
            .unwrap();
        // Another writer adds a file to the still-live original folder
        // while the copy is building under staging.
        std::fs::write(fx.root.join("dest/concurrent.txt"), b"concurrent").unwrap();
        assert!(
            fs.copy(&davpath("src/bad:name.txt"), &davpath("dest/bad:name.txt"))
                .await
                .is_err()
        );
        drop(fs);

        assert_eq!(std::fs::read(fx.root.join("dest/old.txt")).unwrap(), b"old");
        assert_eq!(
            std::fs::read(fx.root.join("dest/concurrent.txt")).unwrap(),
            b"concurrent",
            "rollback must not delete concurrent writes at the live destination"
        );
        assert!(!fx.root.join("dest/f.txt").exists());
        assert!(trash_entries(&fx.root).is_empty());
        assert!(member_paths(&fx, "sam").contains(&"dest".to_string()));
        {
            let conn = fx.db.lock().unwrap();
            assert!(
                crate::db::get_access_link(&conn, "dest-folder-link-2")
                    .unwrap()
                    .is_some(),
                "a failed COPY must keep the destination's share link"
            );
        }
        assert!(fx.root.join("src/f.txt").exists());
        let names: Vec<String> = std::fs::read_dir(&fx.root)
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        assert!(
            !names.iter().any(|n| n.contains("-copy.")),
            "no staging tree is left behind: {names:?}"
        );
    }

    /// A recursive COPY of a private folder builds its private rows under
    /// the staging paths and re-keys them to the destination only when
    /// the staging tree publishes.
    #[tokio::test]
    async fn grantfs_recursive_copy_of_a_private_folder_publishes_private_children() {
        let fx = fixture();
        {
            let conn = fx.db.lock().unwrap();
            crate::db::insert_user(&conn, "admin-1", "admin", "Admin", "hash", "admin").unwrap();
            crate::db::insert_user(&conn, "sam", "sam", "Sam", "hash", "user").unwrap();
            crate::files::mkdir_as(&conn, &fx.drive_id, "Vault", Some("sam")).unwrap();
        }
        grant(&fx, "sam", "", crate::access::CAP_ALL);
        let prefix = crate::private::prefix_of(&fx.root).unwrap();
        let vault_disk = fx
            .root
            .join(crate::private::disk_leaf(&fx.root, "Vault").unwrap());
        std::fs::write(vault_disk.join("plain.txt"), b"plain").unwrap();
        crate::private::create_with_id(&fx.root, "Vault/secret.txt", "sam", "vault-secret-id")
            .unwrap();
        std::fs::write(
            vault_disk.join(crate::private::disk_name(&prefix, "vault-secret-id")),
            b"secret",
        )
        .unwrap();
        let fs = GrantFs::new(&fx.root, member("sam"), fx.drive_id.clone(), fx.db.clone())
            .with_method("COPY")
            .with_copy(Some(("Vault".into(), "Vault copy".into())));

        fs.create_dir(&davpath("Vault copy")).await.unwrap();
        fs.copy(
            &davpath("Vault/plain.txt"),
            &davpath("Vault copy/plain.txt"),
        )
        .await
        .unwrap();
        fs.copy(
            &davpath("Vault/secret.txt"),
            &davpath("Vault copy/secret.txt"),
        )
        .await
        .unwrap();
        assert!(
            crate::private::item_at(&fx.root, "Vault copy").is_none(),
            "private rows publish with the staging tree, not before"
        );
        drop(fs);

        assert_eq!(
            crate::private::item_at(&fx.root, "Vault copy").map(|i| i.owner),
            Some("sam".into())
        );
        assert_eq!(
            crate::private::item_at(&fx.root, "Vault copy/secret.txt").map(|i| i.owner),
            Some("sam".into())
        );
        assert_eq!(
            std::fs::read(
                fx.root
                    .join(crate::private::disk_rel(&fx.root, "Vault copy/plain.txt"))
            )
            .unwrap(),
            b"plain"
        );
        assert_eq!(
            std::fs::read(
                fx.root
                    .join(crate::private::disk_rel(&fx.root, "Vault copy/secret.txt"))
            )
            .unwrap(),
            b"secret"
        );
        let admin_fs = GrantFs::new(&fx.root, admin(), fx.drive_id.clone(), fx.db.clone());
        assert!(admin_fs.metadata(&davpath("Vault copy")).await.is_err());
        assert!(
            admin_fs
                .metadata(&davpath("Vault copy/secret.txt"))
                .await
                .is_err()
        );
    }

    /// A recursive COPY child that this filesystem rejects at metadata
    /// time (a backslash in the name passes an ext4 listing but not the
    /// one canonical spelling) never reaches a copy call, and dav-server
    /// goes on with the surviving children. That rejected child must
    /// still fail the whole staging tree: publishing the partial tree
    /// would replace the original folder with an incomplete copy.
    #[tokio::test]
    async fn grantfs_rejected_child_metadata_discards_the_staging_tree() {
        let fx = fixture();
        std::fs::create_dir_all(fx.root.join("src")).unwrap();
        std::fs::create_dir_all(fx.root.join("dest")).unwrap();
        std::fs::write(fx.root.join("src/f.txt"), b"new").unwrap();
        std::fs::write(fx.root.join("src").join("bad\\name.txt"), b"bad").unwrap();
        std::fs::write(fx.root.join("dest/old.txt"), b"old").unwrap();
        grant(&fx, "sam", "dest", CAP_VIEW);
        link(&fx, "dest-backslash-link", "dest");
        let fs = GrantFs::new(&fx.root, admin(), fx.drive_id.clone(), fx.db.clone())
            .with_method("COPY")
            .with_copy(Some(("src".into(), "dest".into())));

        fs.symlink_metadata(&davpath("src")).await.unwrap();
        use futures_util::StreamExt;
        let mut listed = fs
            .read_dir(&davpath("dest"), ReadDirMeta::DataSymlink)
            .await
            .unwrap();
        while listed.next().await.is_some() {}
        fs.remove_file(&davpath("dest/old.txt")).await.unwrap();
        fs.remove_dir(&davpath("dest")).await.unwrap();
        fs.create_dir(&davpath("dest")).await.unwrap();
        fs.copy(&davpath("src/f.txt"), &davpath("dest/f.txt"))
            .await
            .unwrap();
        // dav-server checks this child's metadata before copying it; the
        // check refuses the backslash name and no copy call follows.
        assert_eq!(
            fs.symlink_metadata(&davpath("src/bad\\name.txt"))
                .await
                .unwrap_err(),
            FsError::Forbidden
        );
        drop(fs);

        assert_eq!(
            std::fs::read(fx.root.join("dest/old.txt")).unwrap(),
            b"old",
            "the original folder must survive a rejected child"
        );
        assert!(
            !fx.root.join("dest/f.txt").exists(),
            "no partial staging tree may publish"
        );
        assert!(trash_entries(&fx.root).is_empty());
        assert!(member_paths(&fx, "sam").contains(&"dest".to_string()));
        {
            let conn = fx.db.lock().unwrap();
            assert!(
                crate::db::get_access_link(&conn, "dest-backslash-link")
                    .unwrap()
                    .is_some(),
                "a failed COPY must keep the destination's share link"
            );
        }
        assert!(fx.root.join("src/f.txt").exists());
        let names: Vec<String> = std::fs::read_dir(&fx.root)
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        assert!(
            !names.iter().any(|n| n.contains("-copy.")),
            "no staging tree is left behind: {names:?}"
        );
    }

    /// A single-file COPY whose destination was replaced after
    /// dav-server buffered the walk must refuse at install: the buffered
    /// identity is the walked entry, so the replacement is never trashed
    /// to make room for the copy.
    #[tokio::test]
    async fn grantfs_file_copy_refuses_a_replacement_made_after_the_walk() {
        let fx = fixture();
        std::fs::create_dir_all(fx.root.join("docs")).unwrap();
        std::fs::create_dir_all(fx.root.join("drop")).unwrap();
        std::fs::write(fx.root.join("docs/a.txt"), b"copy").unwrap();
        std::fs::write(fx.root.join("drop/existing.txt"), b"original").unwrap();
        grant(&fx, "sam", "drop/existing.txt", CAP_VIEW);
        link(&fx, "existing-link", "drop/existing.txt");
        let fs =
            GrantFs::new(&fx.root, admin(), fx.drive_id.clone(), fx.db.clone()).with_method("COPY");

        fs.remove_file(&davpath("drop/existing.txt")).await.unwrap();
        // Another writer replaces the destination between the walk and
        // the copy staging.
        std::fs::write(fx.root.join("drop/winner.tmp"), b"replacement").unwrap();
        std::fs::rename(
            fx.root.join("drop/winner.tmp"),
            fx.root.join("drop/existing.txt"),
        )
        .unwrap();

        assert_eq!(
            fs.copy(&davpath("docs/a.txt"), &davpath("drop/existing.txt"))
                .await
                .unwrap_err(),
            FsError::Exists
        );
        drop(fs);

        assert_eq!(
            std::fs::read(fx.root.join("drop/existing.txt")).unwrap(),
            b"replacement",
            "the replacement must not be trashed by a stale walk"
        );
        assert!(trash_entries(&fx.root).is_empty());
        assert!(member_paths(&fx, "sam").contains(&"drop/existing.txt".to_string()));
        {
            let conn = fx.db.lock().unwrap();
            assert!(
                crate::db::get_access_link(&conn, "existing-link")
                    .unwrap()
                    .is_some(),
                "a refused COPY must keep the replacement's share link"
            );
        }
        let names: Vec<String> = std::fs::read_dir(fx.root.join("drop"))
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(names, vec!["existing.txt".to_string()]);
    }

    /// The folder COPY twin: a destination replaced after the walk must
    /// survive the publish step, which revalidates the buffered walk
    /// identities instead of the identity captured when staging began.
    #[tokio::test]
    async fn grantfs_folder_copy_refuses_a_replacement_made_after_the_walk() {
        let fx = fixture();
        std::fs::create_dir_all(fx.root.join("src")).unwrap();
        std::fs::create_dir_all(fx.root.join("dest")).unwrap();
        std::fs::write(fx.root.join("src/f.txt"), b"new").unwrap();
        std::fs::write(fx.root.join("dest/old.txt"), b"old").unwrap();
        grant(&fx, "sam", "dest", CAP_VIEW);
        link(&fx, "dest-replaced-link", "dest");
        let fs = GrantFs::new(&fx.root, admin(), fx.drive_id.clone(), fx.db.clone())
            .with_method("COPY")
            .with_copy(Some(("src".into(), "dest".into())));

        fs.symlink_metadata(&davpath("src")).await.unwrap();
        use futures_util::StreamExt;
        let mut listed = fs
            .read_dir(&davpath("dest"), ReadDirMeta::DataSymlink)
            .await
            .unwrap();
        while listed.next().await.is_some() {}
        fs.remove_file(&davpath("dest/old.txt")).await.unwrap();
        fs.remove_dir(&davpath("dest")).await.unwrap();
        // Another writer replaces the whole destination folder in the gap
        // between the walk and the staging root.
        std::fs::remove_dir_all(fx.root.join("dest")).unwrap();
        std::fs::create_dir(fx.root.join("dest")).unwrap();
        std::fs::write(fx.root.join("dest/replacement.txt"), b"replacement").unwrap();

        fs.create_dir(&davpath("dest")).await.unwrap();
        fs.copy(&davpath("src/f.txt"), &davpath("dest/f.txt"))
            .await
            .unwrap();
        drop(fs);

        assert_eq!(
            std::fs::read(fx.root.join("dest/replacement.txt")).unwrap(),
            b"replacement",
            "the replacement folder must survive the refused publish"
        );
        assert!(!fx.root.join("dest/f.txt").exists());
        assert!(trash_entries(&fx.root).is_empty());
        assert!(member_paths(&fx, "sam").contains(&"dest".to_string()));
        {
            let conn = fx.db.lock().unwrap();
            assert!(
                crate::db::get_access_link(&conn, "dest-replaced-link")
                    .unwrap()
                    .is_some(),
                "a refused publish must keep the destination's share link"
            );
        }
        let names: Vec<String> = std::fs::read_dir(&fx.root)
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        assert!(
            !names.iter().any(|n| n.contains("-copy.")),
            "no staging tree is left behind: {names:?}"
        );
    }

    /// The root of a recursive COPY validates the requested destination
    /// name itself, not only the generated staging name: a reserved Luna
    /// name and a name the drive format cannot hold are both refused
    /// before any staging tree exists.
    #[tokio::test]
    async fn grantfs_folder_copy_root_refuses_a_reserved_destination() {
        let fx = fixture();
        std::fs::create_dir_all(fx.root.join("src")).unwrap();
        std::fs::write(fx.root.join("src/f.txt"), b"new").unwrap();
        let fs = GrantFs::new(&fx.root, admin(), fx.drive_id.clone(), fx.db.clone())
            .with_method("COPY")
            .with_copy(Some(("src".into(), ".hidden.part".into())));
        assert_eq!(
            fs.create_dir(&davpath(".hidden.part")).await.unwrap_err(),
            FsError::Forbidden
        );
        drop(fs);
        assert!(!fx.root.join(".hidden.part").exists());
        assert!(fx.root.join("src/f.txt").exists());

        let fx = fixture_named("drive-reserved-name");
        force_exfat(&fx);
        std::fs::create_dir_all(fx.root.join("src")).unwrap();
        std::fs::write(fx.root.join("src/f.txt"), b"new").unwrap();
        let fs = GrantFs::new(&fx.root, admin(), fx.drive_id.clone(), fx.db.clone())
            .with_method("COPY")
            .with_copy(Some(("src".into(), "bad:name".into())));
        assert_eq!(
            fs.create_dir(&davpath("bad:name")).await.unwrap_err(),
            FsError::Forbidden
        );
        drop(fs);
        assert!(!fx.root.join("bad:name").exists());
        assert!(fx.root.join("src/f.txt").exists());
        let names: Vec<String> = std::fs::read_dir(&fx.root)
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        assert!(
            !names.iter().any(|n| n.contains("-copy.")),
            "no staging tree is left behind: {names:?}"
        );
    }

    /// Settling explicitly (as the HTTP handler now does before answering)
    /// reports a refused publish instead of only discarding the staging
    /// tree at teardown, and settling is idempotent: the replacement that
    /// landed while staging survives both the settle and the drop.
    #[tokio::test]
    async fn grantfs_settle_dir_copy_reports_a_refused_publish() {
        let fx = fixture();
        std::fs::create_dir_all(fx.root.join("src")).unwrap();
        std::fs::create_dir_all(fx.root.join("dest")).unwrap();
        std::fs::write(fx.root.join("src/f.txt"), b"new").unwrap();
        std::fs::write(fx.root.join("dest/old.txt"), b"old").unwrap();
        let fs = GrantFs::new(&fx.root, admin(), fx.drive_id.clone(), fx.db.clone())
            .with_method("COPY")
            .with_copy(Some(("src".into(), "dest".into())));

        fs.symlink_metadata(&davpath("src")).await.unwrap();
        use futures_util::StreamExt;
        let mut listed = fs
            .read_dir(&davpath("dest"), ReadDirMeta::DataSymlink)
            .await
            .unwrap();
        while listed.next().await.is_some() {}
        fs.remove_file(&davpath("dest/old.txt")).await.unwrap();
        fs.remove_dir(&davpath("dest")).await.unwrap();
        fs.create_dir(&davpath("dest")).await.unwrap();
        fs.copy(&davpath("src/f.txt"), &davpath("dest/f.txt"))
            .await
            .unwrap();
        // The destination changes while the tree is staging.
        std::fs::remove_dir_all(fx.root.join("dest")).unwrap();
        std::fs::create_dir(fx.root.join("dest")).unwrap();
        std::fs::write(fx.root.join("dest/replacement.txt"), b"replacement").unwrap();

        assert!(
            fs.settle_dir_copy().is_err(),
            "a refused publish must be reported, not hidden behind success"
        );
        assert_eq!(
            std::fs::read(fx.root.join("dest/replacement.txt")).unwrap(),
            b"replacement"
        );
        assert!(!fx.root.join("dest/f.txt").exists());
        assert!(trash_entries(&fx.root).is_empty());
        drop(fs);
        assert_eq!(
            std::fs::read(fx.root.join("dest/replacement.txt")).unwrap(),
            b"replacement",
            "teardown after an explicit settle must not publish or trash"
        );
        assert!(trash_entries(&fx.root).is_empty());
        let names: Vec<String> = std::fs::read_dir(&fx.root)
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        assert!(
            !names.iter().any(|n| n.contains("-copy.")),
            "no staging tree is left behind: {names:?}"
        );
    }

    /// The identity a buffered remove requires is the one from the
    /// metadata dav-server inspected, not the entry standing at the path
    /// when the remove arrives: a replacement landing between the
    /// inspection and the remove is a different entry and must survive.
    #[tokio::test]
    async fn grantfs_remove_uses_the_identity_dav_server_inspected_first() {
        let fx = fixture();
        std::fs::create_dir_all(fx.root.join("docs")).unwrap();
        std::fs::create_dir_all(fx.root.join("drop")).unwrap();
        std::fs::write(fx.root.join("docs/a.txt"), b"a").unwrap();
        std::fs::write(fx.root.join("drop/existing.txt"), b"old").unwrap();
        let fs =
            GrantFs::new(&fx.root, admin(), fx.drive_id.clone(), fx.db.clone()).with_method("MOVE");

        // dav-server inspects the destination before walking it.
        fs.symlink_metadata(&davpath("drop/existing.txt"))
            .await
            .unwrap();
        // A replacement with its own inode lands in the gap (created
        // beside the original, then renamed over it).
        std::fs::write(fx.root.join("drop/replacement.txt"), b"replacement").unwrap();
        std::fs::rename(
            fx.root.join("drop/replacement.txt"),
            fx.root.join("drop/existing.txt"),
        )
        .unwrap();
        fs.remove_file(&davpath("drop/existing.txt")).await.unwrap();

        assert_eq!(
            fs.rename(&davpath("docs/a.txt"), &davpath("drop/existing.txt"))
                .await
                .unwrap_err(),
            FsError::Exists,
            "the replacement is not the entry this request inspected"
        );
        drop(fs);

        assert_eq!(
            std::fs::read(fx.root.join("drop/existing.txt")).unwrap(),
            b"replacement",
            "the replacement must not be trashed by the stale walk"
        );
        assert!(fx.root.join("docs/a.txt").exists());
        assert!(trash_entries(&fx.root).is_empty());
    }

    /// Same race through a listing: the identity comes from the entry
    /// metadata the walk read, so replacing a listed child before its
    /// remove is buffered refuses the flush and keeps the replacement.
    #[tokio::test]
    async fn grantfs_remove_uses_the_identity_from_the_listing_metadata() {
        let fx = fixture();
        std::fs::create_dir_all(fx.root.join("dropdir")).unwrap();
        std::fs::write(fx.root.join("dropdir/child.txt"), b"old").unwrap();
        let fs = GrantFs::new(&fx.root, admin(), fx.drive_id.clone(), fx.db.clone())
            .with_method("DELETE");

        use futures_util::StreamExt;
        let mut listed = fs
            .read_dir(&davpath("dropdir"), ReadDirMeta::DataSymlink)
            .await
            .unwrap();
        while let Some(item) = listed.next().await {
            let ent = item.unwrap();
            ent.metadata().await.unwrap();
        }
        std::fs::write(fx.root.join("dropdir/replacement.txt"), b"replacement").unwrap();
        std::fs::rename(
            fx.root.join("dropdir/replacement.txt"),
            fx.root.join("dropdir/child.txt"),
        )
        .unwrap();
        fs.remove_file(&davpath("dropdir/child.txt")).await.unwrap();

        assert_eq!(
            fs.remove_dir(&davpath("dropdir")).await.unwrap_err(),
            FsError::Exists,
            "the listed child was replaced after its metadata was read"
        );
        drop(fs);

        assert_eq!(
            std::fs::read(fx.root.join("dropdir/child.txt")).unwrap(),
            b"replacement"
        );
        assert!(fx.root.join("dropdir").is_dir());
        assert!(trash_entries(&fx.root).is_empty());
    }

    /// Publishing is all or nothing: when re-keying the copied private
    /// rows fails on the drive index, the publish refuses, the staging
    /// tree is discarded, and the original folder is restored from Trash
    /// instead of staying there behind a reported success.
    #[tokio::test]
    async fn grantfs_folder_copy_publish_restores_the_original_when_the_private_rekey_fails() {
        let fx = fixture();
        {
            let conn = fx.db.lock().unwrap();
            crate::db::insert_user(&conn, "admin-1", "admin", "Admin", "hash", "admin").unwrap();
            crate::db::insert_user(&conn, "sam", "sam", "Sam", "hash", "user").unwrap();
            crate::files::mkdir_as(&conn, &fx.drive_id, "Vault", Some("sam")).unwrap();
        }
        let vault_disk = crate::private::disk_leaf(&fx.root, "Vault").unwrap();
        std::fs::write(fx.root.join(&vault_disk).join("plain.txt"), b"plain").unwrap();
        std::fs::create_dir_all(fx.root.join("dest")).unwrap();
        std::fs::write(fx.root.join("dest/old.txt"), b"old").unwrap();
        grant(&fx, "sam", "", crate::access::CAP_ALL);
        let fs = GrantFs::new(&fx.root, member("sam"), fx.drive_id.clone(), fx.db.clone())
            .with_method("COPY")
            .with_copy(Some(("Vault".into(), "dest".into())));

        // dav-server walks the existing destination, then builds the copy.
        use futures_util::StreamExt;
        let mut listed = fs
            .read_dir(&davpath("dest"), ReadDirMeta::DataSymlink)
            .await
            .unwrap();
        while listed.next().await.is_some() {}
        fs.remove_file(&davpath("dest/old.txt")).await.unwrap();
        fs.remove_dir(&davpath("dest")).await.unwrap();
        fs.create_dir(&davpath("dest")).await.unwrap();
        fs.copy(&davpath("Vault/plain.txt"), &davpath("dest/plain.txt"))
            .await
            .unwrap();
        // Every private-row update on the drive index now fails, so the
        // publish-time re-key cannot land.
        {
            let conn = crate::drives::drive_db::open(&fx.root).unwrap();
            conn.execute(
                "CREATE TRIGGER fail_private_repath BEFORE UPDATE ON private_items \
                 BEGIN SELECT RAISE(ABORT, 'boom'); END;",
                [],
            )
            .unwrap();
        }
        drop(fs);

        assert_eq!(
            std::fs::read(fx.root.join("dest/old.txt")).unwrap(),
            b"old",
            "the original folder was restored, not left in Trash"
        );
        assert!(!fx.root.join("dest/plain.txt").exists());
        assert!(crate::private::item_at(&fx.root, "dest").is_none());
        assert_eq!(
            crate::private::item_at(&fx.root, "Vault").map(|i| i.owner),
            Some("sam".into())
        );
        assert!(trash_entries(&fx.root).is_empty());
        let names: Vec<String> = std::fs::read_dir(&fx.root)
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        assert!(
            !names.iter().any(|n| n.contains("-copy.")),
            "no staging tree is left behind: {names:?}"
        );
    }

    /// A failed private re-key rolls back only the entry publish
    /// actually installed: when a concurrent writer replaced the
    /// published destination, that replacement stays at the
    /// destination, is never moved into the holder, and the
    /// original folder is left where the flush put it (in Trash)
    /// instead of being restored over it. Discarding the staging
    /// tree afterwards likewise leaves the replacement at the
    /// destination, not at the hidden staging path. Driven step by
    /// step through the exact state publish leaves at the re-key:
    /// sealed tree renamed onto the destination, destination
    /// swapped for a writer's entry, then the rollback publish
    /// itself runs on failure.
    #[tokio::test]
    async fn grantfs_failed_rekey_rollback_preserves_a_replacement_at_the_destination() {
        let fx = fixture();
        std::fs::create_dir_all(fx.root.join("src")).unwrap();
        std::fs::create_dir_all(fx.root.join("dest")).unwrap();
        std::fs::write(fx.root.join("src/f.txt"), b"new").unwrap();
        std::fs::write(fx.root.join("dest/old.txt"), b"old").unwrap();
        let fs = GrantFs::new(&fx.root, admin(), fx.drive_id.clone(), fx.db.clone())
            .with_method("COPY")
            .with_copy(Some(("src".into(), "dest".into())));

        fs.symlink_metadata(&davpath("src")).await.unwrap();
        use futures_util::StreamExt;
        let mut listed = fs
            .read_dir(&davpath("dest"), ReadDirMeta::DataSymlink)
            .await
            .unwrap();
        while listed.next().await.is_some() {}
        fs.remove_file(&davpath("dest/old.txt")).await.unwrap();
        fs.remove_dir(&davpath("dest")).await.unwrap();
        fs.create_dir(&davpath("dest")).await.unwrap();
        fs.copy(&davpath("src/f.txt"), &davpath("dest/f.txt"))
            .await
            .unwrap();

        let staging_disk = {
            let guard = fs.copy_backup.lock().unwrap();
            let backup = guard.as_ref().unwrap();
            let staging_disk = backup.staging_disk.clone();
            assert!(
                fs.seal_staging_in_holder(backup),
                "sealing the intact staging tree succeeds"
            );
            // Publish flushes the original destination aside, then
            // renames the sealed tree onto the destination leaf.
            std::fs::rename(fx.root.join("dest"), fx.root.join("original-aside")).unwrap();
            rename_at_noreplace(
                &backup.staging_holder,
                &backup.staging_leaf,
                &backup.staging_parent,
                "dest",
            )
            .unwrap();
            assert_eq!(
                entry_identity_at_in(&backup.staging_parent, "dest"),
                backup.staging_identity,
                "the published destination is the verified staging entry"
            );
            // A concurrent writer replaces the published
            // destination before the private re-key runs.
            std::fs::rename(fx.root.join("dest"), fx.root.join("published-aside")).unwrap();
            std::fs::create_dir(fx.root.join("dest")).unwrap();
            std::fs::write(fx.root.join("dest/replacement.txt"), b"writer").unwrap();
            let replacement_identity = entry_identity_at_in(&backup.staging_parent, "dest");
            assert!(
                replacement_identity.is_some() && replacement_identity != backup.staging_identity,
                "the destination now holds the writer's replacement"
            );

            // The re-key fails (driven directly, as publish calls it
            // on failure): the destination stays occupied, so the
            // original folder is not restored over the replacement.
            assert!(
                !fs.rollback_published_after_failed_rekey(backup, "dest"),
                "the destination is occupied by the replacement, so no restore is free to run"
            );
            assert_eq!(
                entry_identity_at_in(&backup.staging_holder, &backup.staging_leaf),
                None,
                "the replacement was never moved into the holder"
            );
            assert_eq!(
                entry_identity_at_in(&backup.staging_parent, "dest"),
                replacement_identity,
                "the replacement is preserved at the destination"
            );
            staging_disk
        };

        // Discarding the unpublished staging tree afterwards does
        // not strand the replacement at the hidden staging path.
        fs.discard_dir_copy();
        assert_eq!(
            std::fs::read(fx.root.join("dest/replacement.txt")).unwrap(),
            b"writer",
            "the replacement survives discard at the destination"
        );
        assert!(
            !staging_disk.join("replacement.txt").exists(),
            "the replacement was not put at the hidden staging path"
        );
        assert!(
            fx.root.join("original-aside/old.txt").exists(),
            "the original folder is left aside (in Trash) while the destination is occupied"
        );
        let names: Vec<String> = std::fs::read_dir(&fx.root)
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        assert!(
            names.iter().all(|n| !n.contains("-hold.")),
            "no holder directory is left in the parent: {names:?}"
        );
        drop(fs);
    }

    /// When a failed publish cannot restore the original folder --
    /// here the published destination was replaced before the rollback,
    /// so the flush's Trash entry stays parked -- the original's
    /// deferred subjects are revoked instead of staying active on the
    /// replacement now standing at the same path. Driven through the
    /// exact failed-rekey rollback publish runs, with the flush done
    /// as publish does it (deferred) before the destination swap.
    #[tokio::test]
    async fn grantfs_failed_rekey_rollback_revokes_subjects_when_restore_is_blocked() {
        let fx = fixture();
        std::fs::create_dir_all(fx.root.join("src")).unwrap();
        std::fs::create_dir_all(fx.root.join("dest")).unwrap();
        std::fs::write(fx.root.join("src/f.txt"), b"new").unwrap();
        std::fs::write(fx.root.join("dest/old.txt"), b"old").unwrap();
        grant(&fx, "sam", "dest", CAP_VIEW);
        link(&fx, "dest-folder-link", "dest");
        let fs = GrantFs::new(&fx.root, admin(), fx.drive_id.clone(), fx.db.clone())
            .with_method("COPY")
            .with_copy(Some(("src".into(), "dest".into())));

        fs.symlink_metadata(&davpath("src")).await.unwrap();
        use futures_util::StreamExt;
        let mut listed = fs
            .read_dir(&davpath("dest"), ReadDirMeta::DataSymlink)
            .await
            .unwrap();
        while listed.next().await.is_some() {}
        fs.remove_file(&davpath("dest/old.txt")).await.unwrap();
        fs.remove_dir(&davpath("dest")).await.unwrap();
        fs.create_dir(&davpath("dest")).await.unwrap();
        fs.copy(&davpath("src/f.txt"), &davpath("dest/f.txt"))
            .await
            .unwrap();

        {
            let guard = fs.copy_backup.lock().unwrap();
            let backup = guard.as_ref().unwrap();
            assert!(
                fs.seal_staging_in_holder(backup),
                "sealing the intact staging tree succeeds"
            );
            // Publish flushes the original aside with revocation
            // deferred, then renames the sealed tree onto "dest".
            let conn = fs.db.lock().unwrap();
            let moved = fs
                .flush_pending_under_with_conn_deferring_revoke(&conn, "dest")
                .unwrap();
            assert_eq!(moved.len(), 1, "the original folder parks in Trash");
            rename_at_noreplace(
                &backup.staging_holder,
                &backup.staging_leaf,
                &backup.staging_parent,
                "dest",
            )
            .unwrap();
            // A concurrent writer replaces the published destination
            // before the (failing) private re-key rollback runs.
            std::fs::rename(fx.root.join("dest"), fx.root.join("published-aside")).unwrap();
            std::fs::create_dir(fx.root.join("dest")).unwrap();
            std::fs::write(fx.root.join("dest/replacement.txt"), b"writer").unwrap();
            assert!(
                !fs.rollback_after_failed_rekey(&conn, backup, "dest", &moved),
                "the destination is occupied, so no restore is free to run"
            );
        }
        fs.discard_dir_copy();

        assert_eq!(
            std::fs::read(fx.root.join("dest/replacement.txt")).unwrap(),
            b"writer",
            "the replacement survives at the destination"
        );
        assert_eq!(
            trash_entries(&fx.root).len(),
            1,
            "the original folder stays in Trash, unrestored"
        );
        assert!(
            !member_paths(&fx, "sam").contains(&"dest".to_string()),
            "the original's deferred member grant must be revoked when its folder cannot be restored"
        );
        {
            let conn = fx.db.lock().unwrap();
            assert!(
                crate::db::get_access_link(&conn, "dest-folder-link")
                    .unwrap()
                    .is_none(),
                "the original's deferred share link must be revoked with it"
            );
        }
        drop(fs);
    }

    /// Recursive COPY children are built through the captured
    /// staging-root handle: when the staging leaf name is swapped for
    /// a replacement directory while the tree builds, later child
    /// folders and files still land in the captured staging tree
    /// (now renamed aside), never in the replacement at the leaf.
    #[tokio::test]
    async fn grantfs_recursive_copy_children_stay_in_the_captured_staging_tree_when_its_leaf_is_replaced()
     {
        let fx = fixture();
        std::fs::create_dir_all(fx.root.join("src/sub")).unwrap();
        std::fs::write(fx.root.join("src/f.txt"), b"one").unwrap();
        std::fs::write(fx.root.join("src/sub/h.txt"), b"two").unwrap();
        let fs = GrantFs::new(&fx.root, admin(), fx.drive_id.clone(), fx.db.clone())
            .with_method("COPY")
            .with_copy(Some(("src".into(), "dest".into())));

        fs.symlink_metadata(&davpath("src")).await.unwrap();
        fs.create_dir(&davpath("dest")).await.unwrap();
        fs.copy(&davpath("src/f.txt"), &davpath("dest/f.txt"))
            .await
            .unwrap();

        // A replacement directory takes the staging leaf name: the
        // staging pathname now resolves into it, not the tree this
        // request created.
        let staging_disk = {
            let guard = fs.copy_backup.lock().unwrap();
            guard.as_ref().unwrap().staging_disk.clone()
        };
        std::fs::rename(&staging_disk, fx.root.join("staging-aside")).unwrap();
        std::fs::create_dir(&staging_disk).unwrap();

        fs.create_dir(&davpath("dest/sub")).await.unwrap();
        fs.copy(&davpath("src/sub/h.txt"), &davpath("dest/sub/h.txt"))
            .await
            .unwrap();

        assert_eq!(
            std::fs::read_dir(&staging_disk).unwrap().count(),
            0,
            "no child may land in the replacement at the staging leaf"
        );
        assert_eq!(
            std::fs::read(fx.root.join("staging-aside/f.txt")).unwrap(),
            b"one"
        );
        assert_eq!(
            std::fs::read(fx.root.join("staging-aside/sub/h.txt")).unwrap(),
            b"two",
            "children built after the swap land in the captured staging tree"
        );

        fs.discard_dir_copy();
        assert_eq!(
            std::fs::read_dir(&staging_disk).unwrap().count(),
            0,
            "discard preserves the replacement, still empty"
        );
        assert!(
            fx.root.join("staging-aside/sub/h.txt").exists(),
            "the captured tree keeps the anchored children after discard"
        );
        drop(fs);
    }

    /// Cleanup follows the staging tree, not its original absolute path:
    /// renaming the destination's parent while a copy is staged moves the
    /// staging tree with it, and discarding the copy must still remove
    /// the hidden partial tree from under the renamed parent.
    #[tokio::test]
    async fn grantfs_discarded_staging_tree_follows_a_renamed_parent() {
        let fx = fixture();
        std::fs::create_dir_all(fx.root.join("src")).unwrap();
        std::fs::write(fx.root.join("src/f.txt"), b"new").unwrap();
        std::fs::create_dir_all(fx.root.join("parent/dest")).unwrap();
        std::fs::write(fx.root.join("parent/dest/old.txt"), b"old").unwrap();
        let fs = GrantFs::new(&fx.root, admin(), fx.drive_id.clone(), fx.db.clone())
            .with_method("COPY")
            .with_copy(Some(("src".into(), "parent/dest".into())));

        use futures_util::StreamExt;
        let mut listed = fs
            .read_dir(&davpath("parent/dest"), ReadDirMeta::DataSymlink)
            .await
            .unwrap();
        while listed.next().await.is_some() {}
        fs.remove_file(&davpath("parent/dest/old.txt"))
            .await
            .unwrap();
        fs.remove_dir(&davpath("parent/dest")).await.unwrap();
        fs.create_dir(&davpath("parent/dest")).await.unwrap();
        fs.copy(&davpath("src/f.txt"), &davpath("parent/dest/f.txt"))
            .await
            .unwrap();
        // The destination's parent is renamed while the tree is staging.
        std::fs::rename(fx.root.join("parent"), fx.root.join("moved")).unwrap();
        drop(fs);

        assert_eq!(
            std::fs::read(fx.root.join("moved/dest/old.txt")).unwrap(),
            b"old",
            "the original folder survived under its new parent"
        );
        assert!(!fx.root.join("moved/dest/f.txt").exists());
        assert!(trash_entries(&fx.root).is_empty());
        for dir in [fx.root.join("moved"), fx.root.join("moved/dest")] {
            let names: Vec<String> = std::fs::read_dir(&dir)
                .unwrap()
                .filter_map(|e| e.ok())
                .map(|e| e.file_name().to_string_lossy().into_owned())
                .collect();
            assert!(
                !names.iter().any(|n| n.contains("-copy.")),
                "no staging tree is left behind in {dir:?}: {names:?}"
            );
        }
    }

    /// The staging root is created through the parent handle captured
    /// before the tree exists, never by path: when the parent folder is
    /// replaced between capturing the handle and creating the root, the
    /// tree lands in the captured folder (the one cleanup holds), not in
    /// the replacement at the original path. This is the exact window
    /// the COPY root create runs in, driven here step by step.
    #[test]
    fn grantfs_staging_root_is_created_in_the_captured_parent() {
        let fx = fixture();
        std::fs::create_dir(fx.root.join("parent")).unwrap();
        let parent_handle = open_temp_dir(&fx.root.join("parent")).unwrap();
        // The parent is replaced in the gap the create runs in.
        std::fs::rename(fx.root.join("parent"), fx.root.join("moved")).unwrap();
        std::fs::create_dir(fx.root.join("parent")).unwrap();

        let mut inner = JailedFs::new(&fx.root);
        inner.copy = Some(("src".into(), "parent/staging-leaf".into()));
        inner.staging_root = Some("parent/staging-leaf".into());
        inner.staging_row_ids = Some(Arc::new(Mutex::new(BTreeSet::new())));
        let (leaf, staging_root) = inner
            .create_staging_dir_at(&parent_handle, "parent/staging-leaf", "staging-leaf")
            .unwrap();

        assert_eq!(leaf, "staging-leaf");
        assert_eq!(
            identity_of_handle(&staging_root),
            entry_identity_at_in(&parent_handle, &leaf),
            "the returned handle names the directory this call created"
        );
        assert!(
            fx.root.join("moved/staging-leaf").is_dir(),
            "the staging root lands in the captured parent"
        );
        assert!(
            !fx.root.join("parent/staging-leaf").exists(),
            "nothing is created in the replacement parent"
        );
    }

    /// The staging root identity comes from the open handle returned by
    /// creation, never from a by-name lookup after it: swapping the leaf
    /// in the gap where a separate identity capture used to run (here,
    /// immediately after `create_staging_dir_at` returns, which is where
    /// the caller captured identity by name) must not change the captured
    /// identity. The handle still names the created directory, the leaf
    /// now names a different entry, and a verified removal against the
    /// captured identity preserves the replacement.
    #[test]
    fn grantfs_staging_root_identity_comes_from_the_open_handle_not_the_leaf() {
        let fx = fixture();
        std::fs::create_dir(fx.root.join("parent")).unwrap();
        let parent_handle = open_temp_dir(&fx.root.join("parent")).unwrap();

        let mut inner = JailedFs::new(&fx.root);
        inner.copy = Some(("src".into(), "parent/staging-leaf".into()));
        inner.staging_root = Some("parent/staging-leaf".into());
        inner.staging_row_ids = Some(Arc::new(Mutex::new(BTreeSet::new())));
        let (leaf, staging_root) = inner
            .create_staging_dir_at(&parent_handle, "parent/staging-leaf", "staging-leaf")
            .unwrap();
        let captured = identity_of_handle(&staging_root);
        assert_eq!(captured, entry_identity_at_in(&parent_handle, &leaf));

        // Swap the leaf in the gap a by-name capture used to run in: the
        // created directory is renamed aside (so its inode cannot be
        // reused by the replacement) and a replacement takes the leaf.
        std::fs::rename(
            fx.root.join("parent/staging-leaf"),
            fx.root.join("parent/original-kept"),
        )
        .unwrap();
        std::fs::create_dir(fx.root.join("parent/staging-leaf")).unwrap();
        std::fs::write(
            fx.root.join("parent/staging-leaf/replacement.txt"),
            b"replacement",
        )
        .unwrap();

        assert_eq!(
            identity_of_handle(&staging_root),
            captured,
            "the handle still names the directory this request created"
        );
        assert_eq!(
            captured,
            entry_identity_at_in(&parent_handle, "original-kept")
        );
        assert_ne!(
            captured,
            entry_identity_at_in(&parent_handle, &leaf),
            "the leaf now names a different entry than the handled directory"
        );
        assert!(!remove_tree_at_verified(&parent_handle, &leaf, captured));
        assert_eq!(
            std::fs::read(fx.root.join("parent/staging-leaf/replacement.txt")).unwrap(),
            b"replacement",
            "verified removal against the handle identity preserves the replacement"
        );
    }

    /// `mkdir_at_open` creates and opens the directory inside a fresh
    /// holder directory, then renames it out to its leaf: the returned
    /// handle names the directory at the leaf, and no holder directory
    /// is left behind in the parent.
    #[test]
    fn mkdir_at_open_creates_in_a_holder_and_leaves_no_holder_behind() {
        let fx = fixture();
        std::fs::create_dir(fx.root.join("parent")).unwrap();
        let parent_handle = open_temp_dir(&fx.root.join("parent")).unwrap();

        let handle = mkdir_at_open(&parent_handle, "staging-leaf").unwrap();

        assert!(handle.metadata().unwrap().is_dir());
        assert_eq!(
            identity_of_handle(&handle),
            entry_identity_at_in(&parent_handle, "staging-leaf"),
            "the returned handle names the directory at the leaf"
        );
        let names: Vec<String> = std::fs::read_dir(fx.root.join("parent"))
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(
            names,
            ["staging-leaf"],
            "only the created directory is left in the parent: {names:?}"
        );
    }

    /// A failed open after a successful mkdir is a partial creation:
    /// the directory that landed on disk (and the holder it landed in)
    /// must be removed before `mkdir_at_open` returns, for both the
    /// holder open and the inner open, so no unrecorded directory is
    /// left behind when the caller never gets a staging backup. The
    /// open failures are forced with a stand-in opener, the same
    /// failure an `EMFILE` at that point produces.
    #[test]
    fn mkdir_at_open_removes_the_partial_directory_when_the_open_fails() {
        let fx = fixture();
        std::fs::create_dir(fx.root.join("parent")).unwrap();
        let parent_handle = open_temp_dir(&fx.root.join("parent")).unwrap();
        let parent_names = |fx: &Fixture| -> Vec<String> {
            std::fs::read_dir(fx.root.join("parent"))
                .unwrap()
                .filter_map(|e| e.ok())
                .map(|e| e.file_name().to_string_lossy().into_owned())
                .collect()
        };

        // The inner open fails after its mkdir succeeded.
        let inner_fails = |dir: &std::fs::File, name: &str| -> FsResult<std::fs::File> {
            if name == "staging-leaf" {
                Err(FsError::GeneralFailure)
            } else {
                open_dir_at(dir, name)
            }
        };
        assert!(
            mkdir_at_open_with(&parent_handle, "staging-leaf", inner_fails).is_err(),
            "the inner open failure is reported"
        );
        assert_eq!(
            parent_names(&fx),
            Vec::<String>::new(),
            "neither the partial directory nor its holder is left behind"
        );

        // The holder open fails after the holder mkdir succeeded.
        let holder_fails = |_dir: &std::fs::File, _name: &str| -> FsResult<std::fs::File> {
            Err(FsError::GeneralFailure)
        };
        assert!(
            mkdir_at_open_with(&parent_handle, "other-leaf", holder_fails).is_err(),
            "the holder open failure is reported"
        );
        assert_eq!(
            parent_names(&fx),
            Vec::<String>::new(),
            "the holder whose open failed is removed as well"
        );
    }

    /// The staging sandbox itself is captured identity-checked: a
    /// concurrent writer replacing the fresh sandbox leaf in the
    /// mkdir-to-open gap (here, inside the stand-in opener, exactly
    /// where the gap is) with another empty directory must be
    /// refused, not built inside -- the replacement is preserved at
    /// the leaf, the original sandbox stays aside, and no directory
    /// is created at the requested leaf.
    #[test]
    fn mkdir_at_open_refuses_a_sandbox_replaced_in_the_mkdir_open_gap() {
        let fx = fixture();
        std::fs::create_dir(fx.root.join("parent")).unwrap();
        let parent_handle = open_temp_dir(&fx.root.join("parent")).unwrap();
        let parent_path = fx.root.join("parent");

        let replace_sandbox = move |dir: &std::fs::File, name: &str| -> FsResult<std::fs::File> {
            if name.contains("-hold.") {
                // The writer in the gap: the fresh sandbox is renamed
                // aside (so its inode cannot be reused) and an empty
                // replacement takes its leaf before the open runs.
                std::fs::rename(parent_path.join(name), parent_path.join("aside-sandbox")).unwrap();
                std::fs::create_dir(parent_path.join(name)).unwrap();
            }
            open_dir_at(dir, name)
        };
        assert!(
            mkdir_at_open_with(&parent_handle, "staging-leaf", replace_sandbox).is_err(),
            "a sandbox replaced in the mkdir-to-open gap is refused"
        );

        assert!(
            !fx.root.join("parent/staging-leaf").exists(),
            "nothing was created at the requested leaf"
        );
        assert!(
            fx.root.join("parent/aside-sandbox").is_dir(),
            "the original sandbox is preserved aside"
        );
        let names: Vec<String> = std::fs::read_dir(fx.root.join("parent"))
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        let replacement = names
            .iter()
            .find(|name| name.contains("-hold."))
            .expect("the replacement sandbox leaf is preserved");
        let replacement_path = fx.root.join("parent").join(replacement);
        assert!(
            replacement_path.is_dir()
                && std::fs::read_dir(&replacement_path)
                    .unwrap()
                    .next()
                    .is_none(),
            "the replacement empty directory is preserved untouched at the leaf"
        );
    }

    /// The mode-synthesizing fallback is keyed to the filesystems
    /// that store no permission bits (FAT/exFAT statfs magics), and
    /// to nothing else: ordinary filesystems keep strict owner-only
    /// verification, so a widened sandbox is still refused there and
    /// the fallback cannot become a general bypass.
    #[test]
    fn mode_synthesized_isolation_applies_only_on_mode_synthesizing_filesystems() {
        assert!(mode_synthesizing_magic(0x4d44), "vfat magic");
        assert!(mode_synthesizing_magic(0x2011_b0b5), "exfat magic");
        assert!(!mode_synthesizing_magic(0xef53), "ext4 magic");
        assert!(!mode_synthesizing_magic(0x1021_994), "tmpfs magic");

        let fx = fixture();
        std::fs::create_dir(fx.root.join("parent")).unwrap();
        let parent_handle = open_temp_dir(&fx.root.join("parent")).unwrap();
        let prefix = crate::private::prefix_of(&fx.root).unwrap();
        let leaf = format!("{prefix}-copy.{}", crate::private::new_id());
        mkdir_at_mode(&parent_handle, &leaf, 0o700).unwrap();
        let handle = open_dir_at(&parent_handle, &leaf).unwrap();
        let identity = identity_of_handle(&handle);
        assert!(
            protect_sandbox(&handle, identity),
            "an owner-only directory passes the strict check"
        );
        assert!(
            !fs_synthesizes_modes(&handle),
            "the test filesystem stores real permission bits"
        );
        assert!(
            !mode_synthesized_isolation(&handle, identity, &leaf),
            "the fallback must not trigger on a POSIX filesystem"
        );
        chmod_dir_handle(&handle, 0o755).unwrap();
        assert!(
            !protect_sandbox(&handle, identity),
            "a widened directory fails the strict check"
        );
        assert!(
            !mode_synthesized_isolation(&handle, identity, &leaf),
            "widened on a POSIX filesystem is refused, not excused"
        );
        assert!(
            !mode_synthesized_isolation(&handle, None, &leaf),
            "the fallback requires a captured identity"
        );
    }

    /// A reserved entry stays unaddressable under a spelling that is not
    /// its stored name. The requested-spelling check passes these
    /// aliases, but resolution must not: a differently-cased name on a
    /// case-insensitive drive, and a second name for the same entry
    /// (the shape a VFAT 8.3 short name takes -- the kernel resolves it
    /// to the same entry, and the stored reserved name is found by
    /// identity in the same listing). This rejection during path
    /// resolution is what the mode-synthesizing fallback above relies
    /// on for its isolation claim on VFAT.
    #[tokio::test]
    async fn reserved_entries_stay_blocked_under_alias_spellings() {
        let fx = fixture();
        force_exfat(&fx);
        std::fs::create_dir(fx.root.join(".staging-copy.part")).unwrap();
        std::fs::write(fx.root.join(".staging-copy.part/secret.txt"), b"secret").unwrap();
        let cased = ".STAGING-COPY.PART";
        assert!(
            !is_reserved(cased),
            "the alias spelling itself reads harmless"
        );
        assert!(
            crate::files::rel_resolves_to_internal_temp(&fx.root, cased),
            "the case-variant spelling resolves to the reserved entry"
        );
        assert!(
            crate::files::rel_resolves_to_internal_temp(&fx.root, ".staging-copy.part/secret.txt"),
            "a child of a reserved entry resolves to it too"
        );

        std::fs::write(fx.root.join(".hidden-copy.part"), b"hidden").unwrap();
        std::fs::hard_link(fx.root.join(".hidden-copy.part"), fx.root.join("HIDDEN~1")).unwrap();
        assert!(
            !is_reserved("HIDDEN~1"),
            "the short-name spelling itself reads harmless"
        );
        assert!(
            crate::files::rel_resolves_to_internal_temp(&fx.root, "HIDDEN~1"),
            "the second name resolves to an entry with a reserved name"
        );

        std::fs::write(fx.root.join("note.txt"), b"note").unwrap();
        std::fs::hard_link(fx.root.join("note.txt"), fx.root.join("NOTE~1.TXT")).unwrap();
        assert!(
            !crate::files::rel_resolves_to_internal_temp(&fx.root, "NOTE~1.TXT"),
            "a second name for an ordinary entry is not reserved by association"
        );
        assert!(!crate::files::rel_resolves_to_internal_temp(
            &fx.root, "note.txt"
        ));

        let fs = JailedFs::new(&fx.root);
        assert_eq!(
            fs.symlink_metadata(&davpath("HIDDEN~1")).await.unwrap_err(),
            FsError::NotFound,
            "the alias spelling is refused at the jail, not just by the helper"
        );
        assert!(
            fs.read_dir(&davpath(cased), ReadDirMeta::DataSymlink)
                .await
                .is_err(),
            "the reserved directory does not list under its alias spelling"
        );
        assert!(
            fs.symlink_metadata(&davpath("NOTE~1.TXT")).await.is_ok(),
            "an ordinary entry still answers under its second name"
        );
    }

    /// A sandbox that cannot be verified isolated is refused
    /// before anything is created inside it: where the `fchmod`
    /// confirmation cannot pass and the mode-synthesizing fallback
    /// does not apply (this leaf is not a reserved Luna name, on a
    /// POSIX test filesystem), proceeding on the identity checks
    /// alone would let another writer replace the child after its check
    /// while the no-overwrite rename out protects only the
    /// destination name. The unprotectable sandbox is forced with
    /// a stand-in protection step; neither the child nor the
    /// sandbox is left behind.
    #[test]
    fn mkdir_at_open_refuses_a_sandbox_it_cannot_make_owner_only() {
        let fx = fixture();
        std::fs::create_dir(fx.root.join("parent")).unwrap();
        let parent_handle = open_temp_dir(&fx.root.join("parent")).unwrap();

        let unprotectable = |_dir: &std::fs::File, _identity: Option<(u64, u64)>| false;
        assert!(
            mkdir_at_open_checked(
                &parent_handle,
                "staging-leaf",
                open_dir_at,
                unprotectable,
                dir_is_empty_checked,
            )
            .is_err(),
            "a sandbox that is not verifiably owner-only is refused"
        );
        let names: Vec<String> = std::fs::read_dir(fx.root.join("parent"))
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(
            names,
            Vec::<String>::new(),
            "neither the child nor the sandbox is left behind: {names:?}"
        );
    }

    /// When opening the staged child consumed the last descriptor,
    /// the emptiness check on it cannot dup its handle and reports
    /// nothing. Cleanup must then not need a new descriptor either:
    /// the fresh child is removed by identity-checked `rmdir`
    /// through the sandbox handle while the child handle is still
    /// live, and the sandbox follows, so nothing is left on disk.
    /// The failed check is forced with a stand-in that answers the
    /// sandbox check and then reports the dup failure the `EMFILE`
    /// at that point produces.
    #[test]
    fn mkdir_at_open_removes_the_fresh_child_by_rmdir_when_the_emptiness_check_cannot_run() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let fx = fixture();
        std::fs::create_dir(fx.root.join("parent")).unwrap();
        let parent_handle = open_temp_dir(&fx.root.join("parent")).unwrap();

        let checks = Arc::new(AtomicUsize::new(0));
        let no_second_check = {
            let checks = Arc::clone(&checks);
            move |_dir: &std::fs::File| -> Option<bool> {
                if checks.fetch_add(1, Ordering::SeqCst) == 0 {
                    Some(true)
                } else {
                    None
                }
            }
        };
        assert!(
            mkdir_at_open_checked(
                &parent_handle,
                "staging-leaf",
                open_dir_at,
                protect_sandbox,
                no_second_check,
            )
            .is_err(),
            "a child whose emptiness could not be checked is refused"
        );
        let names: Vec<String> = std::fs::read_dir(fx.root.join("parent"))
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(
            names,
            Vec::<String>::new(),
            "neither the fresh child nor its sandbox is left behind: {names:?}"
        );
    }

    /// A mount that rejects the atomic no-overwrite rename fails
    /// closed: no checked plain-rename fallback runs, so an empty
    /// destination directory created during the attempt is preserved
    /// (not silently overwritten by the source) and the source stays
    /// where it was. The rejection is forced with a stand-in attempt
    /// that creates the destination and then reports the mount's
    /// EOPNOTSUPP, the race the old fallback lost.
    #[test]
    fn rename_at_noreplace_fails_closed_when_the_atomic_move_is_rejected() {
        let fx = fixture();
        std::fs::create_dir(fx.root.join("parent")).unwrap();
        std::fs::create_dir(fx.root.join("parent/source")).unwrap();
        let parent_handle = open_temp_dir(&fx.root.join("parent")).unwrap();
        let parent_path = fx.root.join("parent");
        let source_identity = entry_identity_at_in(&parent_handle, "source");

        let rejected = move |_src_dir: &std::fs::File,
                             _src_leaf: &str,
                             _dst_dir: &std::fs::File,
                             dst_leaf: &str|
              -> FsResult<()> {
            std::fs::create_dir(parent_path.join(dst_leaf)).unwrap();
            Err(io_to_fs(std::io::Error::from_raw_os_error(95)))
        };
        assert!(
            rename_at_noreplace_with(&parent_handle, "source", &parent_handle, "dest", rejected)
                .is_err(),
            "a rejected atomic move is reported, not fallen back from"
        );
        assert_eq!(
            entry_identity_at_in(&parent_handle, "source"),
            source_identity,
            "the source stays put when the atomic move is rejected"
        );
        let dest_identity = entry_identity_at_in(&parent_handle, "dest");
        assert!(
            dest_identity.is_some() && dest_identity != source_identity,
            "the empty destination created during the attempt is preserved as its own entry"
        );

        // The real atomic move still refuses a taken destination and
        // leaves both entries alone.
        std::fs::create_dir(fx.root.join("parent/other")).unwrap();
        assert_eq!(
            rename_at_noreplace(&parent_handle, "other", &parent_handle, "dest").unwrap_err(),
            FsError::Exists,
            "the atomic move never overwrites a taken destination"
        );
        assert_eq!(
            entry_identity_at_in(&parent_handle, "dest"),
            dest_identity,
            "the taken destination is untouched by the refused move"
        );
        assert!(entry_identity_at_in(&parent_handle, "other").is_some());
    }

    /// A private staging root whose mkdir fails (here: a read-only
    /// destination parent, forced for a non-root test process) rolls
    /// its registry row back instead of leaving a row with no
    /// directory behind. The rollback runs through the connection
    /// that inserted the row, so it needs no new database open.
    #[test]
    fn grantfs_failed_private_staging_root_removes_its_row() {
        let fx = fixture();
        {
            let conn = fx.db.lock().unwrap();
            crate::db::insert_user(&conn, "admin-1", "admin", "Admin", "hash", "admin").unwrap();
            crate::db::insert_user(&conn, "sam", "sam", "Sam", "hash", "user").unwrap();
            std::fs::create_dir_all(fx.root.join("src")).unwrap();
            crate::files::mkdir_as(&conn, &fx.drive_id, "src/secret", Some("sam")).unwrap();
        }
        std::fs::create_dir(fx.root.join("parent")).unwrap();
        let parent_handle = open_temp_dir(&fx.root.join("parent")).unwrap();
        let mut inner = JailedFs::new(&fx.root);
        inner.actor = Some("admin-1".into());
        inner.copy = Some(("src/secret".into(), "parent/staging-leaf".into()));
        inner.staging_root = Some("parent/staging-leaf".into());
        inner.staging_row_ids = Some(Arc::new(Mutex::new(BTreeSet::new())));

        // Root bypasses directory permissions, so a read-only parent
        // can only force the mkdir failure for a non-root process.
        if unsafe { libc::geteuid() } == 0 {
            return;
        }
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(
            &fx.root.join("parent"),
            std::fs::Permissions::from_mode(0o555),
        )
        .unwrap();
        let result =
            inner.create_staging_dir_at(&parent_handle, "parent/staging-leaf", "staging-leaf");
        std::fs::set_permissions(
            &fx.root.join("parent"),
            std::fs::Permissions::from_mode(0o755),
        )
        .unwrap();
        assert!(
            result.is_err(),
            "the staging root mkdir fails in a read-only folder"
        );
        assert!(
            crate::private::item_at(&fx.root, "parent/staging-leaf").is_none(),
            "the failed private staging row was rolled back"
        );
        assert!(
            crate::private::under(&fx.root, "parent").is_empty(),
            "no private row is left under the parent"
        );
        assert!(
            crate::private::item_at(&fx.root, "src/secret").is_some(),
            "the source private folder is untouched"
        );
    }

    /// Sealing moves the staging root into the holder and verifies it
    /// there: a replacement swapped in at the staging leaf before the
    /// seal is caught by that verification -- before the destination
    /// is flushed -- and moved back to the leaf it was found at.
    /// Discarding afterwards preserves it and removes the holder.
    #[tokio::test]
    async fn grantfs_sealing_refuses_a_replacement_and_moves_it_back() {
        let fx = fixture();
        std::fs::create_dir_all(fx.root.join("src")).unwrap();
        std::fs::create_dir_all(fx.root.join("dest")).unwrap();
        std::fs::write(fx.root.join("src/f.txt"), b"new").unwrap();
        std::fs::write(fx.root.join("dest/old.txt"), b"old").unwrap();
        let fs = GrantFs::new(&fx.root, admin(), fx.drive_id.clone(), fx.db.clone())
            .with_method("COPY")
            .with_copy(Some(("src".into(), "dest".into())));

        fs.symlink_metadata(&davpath("src")).await.unwrap();
        use futures_util::StreamExt;
        let mut listed = fs
            .read_dir(&davpath("dest"), ReadDirMeta::DataSymlink)
            .await
            .unwrap();
        while listed.next().await.is_some() {}
        fs.remove_file(&davpath("dest/old.txt")).await.unwrap();
        fs.remove_dir(&davpath("dest")).await.unwrap();
        fs.create_dir(&davpath("dest")).await.unwrap();
        fs.copy(&davpath("src/f.txt"), &davpath("dest/f.txt"))
            .await
            .unwrap();
        let staging_disk = {
            let guard = fs.copy_backup.lock().unwrap();
            guard.as_ref().unwrap().staging_disk.clone()
        };
        // A replacement takes the staging leaf while the copy builds:
        // the real tree is renamed aside (so its inode cannot be
        // reused), then the replacement is swapped in.
        let aside = fx.root.join("aside-staging");
        std::fs::rename(&staging_disk, &aside).unwrap();
        std::fs::create_dir(&staging_disk).unwrap();
        std::fs::write(staging_disk.join("replacement.txt"), b"replacement").unwrap();

        {
            let guard = fs.copy_backup.lock().unwrap();
            let backup = guard.as_ref().unwrap();
            assert!(
                !fs.seal_staging_in_holder(backup),
                "sealing must refuse the replacement entry"
            );
            assert_eq!(
                entry_identity_at_in(&backup.staging_holder, &backup.staging_leaf),
                None,
                "the replacement was moved back out of the holder"
            );
        }
        assert_eq!(
            std::fs::read(staging_disk.join("replacement.txt")).unwrap(),
            b"replacement",
            "the replacement sits intact at the leaf it was found at"
        );
        drop(fs);

        assert_eq!(
            std::fs::read(staging_disk.join("replacement.txt")).unwrap(),
            b"replacement",
            "discard preserves the replacement at the staging leaf"
        );
        assert_eq!(
            std::fs::read(fx.root.join("dest/old.txt")).unwrap(),
            b"old",
            "the original destination was never flushed"
        );
        let names: Vec<String> = std::fs::read_dir(&fx.root)
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        assert!(
            names.iter().all(|n| !n.contains("-hold.")),
            "no holder directory is left in the parent: {names:?}"
        );
        assert!(trash_entries(&fx.root).is_empty());
    }

    /// A sealed staging tree publishes from the holder: sealing before
    /// settle moves the tree into the holder, and the publishing
    /// rename then installs that verified entry on the destination
    /// (replacing the original folder) and removes the holder.
    #[tokio::test]
    async fn grantfs_sealed_staging_tree_publishes_from_the_holder() {
        let fx = fixture();
        std::fs::create_dir_all(fx.root.join("src")).unwrap();
        std::fs::create_dir_all(fx.root.join("dest")).unwrap();
        std::fs::write(fx.root.join("src/f.txt"), b"new").unwrap();
        std::fs::write(fx.root.join("dest/old.txt"), b"old").unwrap();
        let fs = GrantFs::new(&fx.root, admin(), fx.drive_id.clone(), fx.db.clone())
            .with_method("COPY")
            .with_copy(Some(("src".into(), "dest".into())));

        fs.symlink_metadata(&davpath("src")).await.unwrap();
        use futures_util::StreamExt;
        let mut listed = fs
            .read_dir(&davpath("dest"), ReadDirMeta::DataSymlink)
            .await
            .unwrap();
        while listed.next().await.is_some() {}
        fs.remove_file(&davpath("dest/old.txt")).await.unwrap();
        fs.remove_dir(&davpath("dest")).await.unwrap();
        fs.create_dir(&davpath("dest")).await.unwrap();
        fs.copy(&davpath("src/f.txt"), &davpath("dest/f.txt"))
            .await
            .unwrap();
        let staging_disk = {
            let guard = fs.copy_backup.lock().unwrap();
            let backup = guard.as_ref().unwrap();
            assert!(
                fs.seal_staging_in_holder(backup),
                "sealing the intact staging tree succeeds"
            );
            assert_eq!(
                entry_identity_at_in(&backup.staging_parent, &backup.staging_leaf),
                None,
                "the staging leaf is free once sealed"
            );
            assert_eq!(
                entry_identity_at_in(&backup.staging_holder, &backup.staging_leaf),
                backup.staging_identity,
                "the holder now holds the verified staging root"
            );
            backup.staging_disk.clone()
        };

        fs.settle_dir_copy().unwrap();

        assert_eq!(
            std::fs::read(fx.root.join("dest/f.txt")).unwrap(),
            b"new",
            "the sealed tree published onto the destination"
        );
        assert!(!fx.root.join("dest/old.txt").exists());
        assert!(!staging_disk.exists(), "no staging tree is left behind");
        let names: Vec<String> = std::fs::read_dir(&fx.root)
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        assert!(
            names
                .iter()
                .all(|n| !n.contains("-hold.") && !n.contains("-copy.")),
            "no holder or staging directory is left in the parent: {names:?}"
        );
        drop(fs);
    }

    /// A private staging child's row is tracked by id immediately after
    /// the row is inserted, before its mkdir, and removed by id when
    /// that mkdir fails: a parent rename in that gap re-keys the row to
    /// a new logical path (and fails the mkdir at the old one), so
    /// tracking only after a successful mkdir, or cleaning up by the
    /// old path, would strand the row untracked at its new path. The
    /// mkdir failure is forced with a read-only staging folder, so the
    /// failure assertions run only for a non-root test process.
    #[tokio::test]
    async fn grantfs_failed_private_staging_child_tracks_and_removes_its_row_by_id() {
        let fx = fixture();
        std::fs::create_dir_all(fx.root.join("src")).unwrap();
        {
            let conn = fx.db.lock().unwrap();
            crate::db::insert_user(&conn, "admin-1", "admin", "Admin", "hash", "admin").unwrap();
            crate::db::insert_user(&conn, "sam", "sam", "Sam", "hash", "user").unwrap();
            crate::files::mkdir_as(&conn, &fx.drive_id, "src/secret", Some("sam")).unwrap();
        }
        std::fs::create_dir_all(fx.root.join("parent")).unwrap();
        let fs = GrantFs::new(&fx.root, admin(), fx.drive_id.clone(), fx.db.clone())
            .with_method("COPY")
            .with_copy(Some(("src".into(), "parent/dest".into())));
        fs.create_dir(&davpath("parent/dest")).await.unwrap();
        let (staging_disk, staging_rel, staging_row_ids) = {
            let guard = fs.copy_backup.lock().unwrap();
            let backup = guard.as_ref().unwrap();
            (
                backup.staging_disk.clone(),
                backup.staging_rel.clone(),
                backup.staging_row_ids.clone(),
            )
        };
        // Root bypasses directory permissions, so a read-only staging
        // folder can only force the mkdir failure for a non-root process.
        if unsafe { libc::geteuid() } == 0 {
            return;
        }
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&staging_disk, std::fs::Permissions::from_mode(0o555)).unwrap();
        let result = fs.create_dir(&davpath("parent/dest/secret")).await;
        std::fs::set_permissions(&staging_disk, std::fs::Permissions::from_mode(0o755)).unwrap();
        assert!(
            result.is_err(),
            "the child mkdir fails in a read-only folder"
        );

        let tracked = staging_row_ids.lock().unwrap().clone();
        assert_eq!(
            tracked.len(),
            1,
            "the child row was tracked by id before its mkdir ran"
        );
        assert!(
            crate::private::item_at(&fx.root, &format!("{staging_rel}/secret")).is_none(),
            "the failed child row was removed by id, not left at the staging path"
        );
        assert!(
            crate::private::under(&fx.root, "parent")
                .iter()
                .all(|i| !tracked.contains(&i.id)),
            "no tracked staging row survives the failed child create"
        );
        assert!(
            crate::private::item_at(&fx.root, "src/secret").is_some(),
            "the source private folder is untouched"
        );

        drop(fs);
        assert!(
            crate::private::under(&fx.root, "parent").is_empty(),
            "discarding the staging tree leaves no private rows behind"
        );
        assert!(trash_entries(&fx.root).is_empty());
    }

    /// Cleanup of a discarded staging tree follows the captured parent
    /// handle on disk, and removes the tree's private rows by id: a Luna
    /// rename of the staging parent while the copy builds moves the
    /// tree and re-keys its private rows to the new logical path, so
    /// deleting rows under the original staging path would orphan them
    /// over the removed tree.
    #[tokio::test]
    async fn grantfs_discarded_staging_rows_are_removed_by_id_after_a_parent_rename() {
        let fx = fixture();
        {
            let conn = fx.db.lock().unwrap();
            crate::db::insert_user(&conn, "admin-1", "admin", "Admin", "hash", "admin").unwrap();
            crate::db::insert_user(&conn, "sam", "sam", "Sam", "hash", "user").unwrap();
            std::fs::create_dir_all(fx.root.join("src")).unwrap();
            crate::files::mkdir_as(&conn, &fx.drive_id, "src/secret", Some("sam")).unwrap();
        }
        std::fs::write(fx.root.join("src/f.txt"), b"new").unwrap();
        std::fs::create_dir_all(fx.root.join("parent/dest")).unwrap();
        std::fs::write(fx.root.join("parent/dest/old.txt"), b"old").unwrap();
        let fs = GrantFs::new(&fx.root, admin(), fx.drive_id.clone(), fx.db.clone())
            .with_method("COPY")
            .with_copy(Some(("src".into(), "parent/dest".into())));

        use futures_util::StreamExt;
        let mut listed = fs
            .read_dir(&davpath("parent/dest"), ReadDirMeta::DataSymlink)
            .await
            .unwrap();
        while listed.next().await.is_some() {}
        fs.remove_file(&davpath("parent/dest/old.txt"))
            .await
            .unwrap();
        fs.remove_dir(&davpath("parent/dest")).await.unwrap();
        fs.create_dir(&davpath("parent/dest")).await.unwrap();
        // A private child of the source copies as private under the
        // staging tree.
        fs.create_dir(&davpath("parent/dest/secret")).await.unwrap();
        assert!(
            !crate::private::under(&fx.root, "parent")
                .iter()
                .filter(|i| i.path.contains("-copy."))
                .collect::<Vec<_>>()
                .is_empty(),
            "the staging child row exists before the rename"
        );

        // A Luna rename of the staging parent (a second request, as a
        // concurrent client would) moves the tree and its private rows.
        let mover =
            GrantFs::new(&fx.root, admin(), fx.drive_id.clone(), fx.db.clone()).with_method("MOVE");
        mover
            .rename(&davpath("parent"), &davpath("moved"))
            .await
            .unwrap();
        drop(mover);
        let staging_ids: Vec<String> = crate::private::under(&fx.root, "moved")
            .iter()
            .filter(|i| i.path.contains("-copy."))
            .map(|i| i.id.clone())
            .collect();
        assert!(
            !staging_ids.is_empty(),
            "the parent rename re-keyed the staging rows under moved/"
        );

        drop(fs);

        assert_eq!(
            std::fs::read(fx.root.join("moved/dest/old.txt")).unwrap(),
            b"old",
            "the original folder survived under its new parent"
        );
        let names: Vec<String> = std::fs::read_dir(fx.root.join("moved"))
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        assert!(
            !names.iter().any(|n| n.contains("-copy.")),
            "no staging tree is left behind in moved/: {names:?}"
        );
        assert!(
            crate::private::under(&fx.root, "")
                .iter()
                .all(|i| !staging_ids.contains(&i.id)),
            "every staging private row is removed by id, wherever the rename put it"
        );
        assert!(
            crate::private::item_at(&fx.root, "src/secret").is_some(),
            "the source private folder is untouched"
        );
        assert!(trash_entries(&fx.root).is_empty());
    }

    /// A MOVE whose source is replaced after dav-server inspected it must
    /// refuse before flushing the destination: the entry at the source
    /// path is no longer the entry the client asked to move, so moving it
    /// over the destination would trash the destination for a different
    /// file than the one that was checked.
    #[tokio::test]
    async fn grantfs_move_refuses_a_source_replaced_after_the_metadata_check() {
        let fx = fixture();
        std::fs::write(fx.root.join("src.txt"), b"source").unwrap();
        std::fs::create_dir_all(fx.root.join("drop/existing")).unwrap();
        std::fs::write(fx.root.join("drop/existing/child.txt"), b"child").unwrap();
        let fs =
            GrantFs::new(&fx.root, admin(), fx.drive_id.clone(), fx.db.clone()).with_method("MOVE");

        // Same order as dav-server: source metadata, destination walk.
        fs.symlink_metadata(&davpath("src.txt")).await.unwrap();
        use futures_util::StreamExt;
        let mut listed = fs
            .read_dir(&davpath("drop/existing"), ReadDirMeta::DataSymlink)
            .await
            .unwrap();
        while listed.next().await.is_some() {}
        fs.remove_file(&davpath("drop/existing/child.txt"))
            .await
            .unwrap();
        fs.remove_dir(&davpath("drop/existing")).await.unwrap();
        // Another request replaces the source (its own inode renamed over
        // the inspected entry) between the metadata check and the rename.
        std::fs::write(fx.root.join("replacement.txt"), b"replacement").unwrap();
        std::fs::rename(fx.root.join("replacement.txt"), fx.root.join("src.txt")).unwrap();

        assert_eq!(
            fs.rename(&davpath("src.txt"), &davpath("drop/existing"))
                .await
                .unwrap_err(),
            FsError::Exists,
            "the replacement is not the entry this request inspected"
        );
        drop(fs);

        assert_eq!(
            std::fs::read(fx.root.join("src.txt")).unwrap(),
            b"replacement",
            "the replacement must not be moved"
        );
        assert_eq!(
            std::fs::read(fx.root.join("drop/existing/child.txt")).unwrap(),
            b"child",
            "the destination survives a refused MOVE"
        );
        assert!(trash_entries(&fx.root).is_empty());
    }

    /// A private folder COPY whose destination parent moves while the
    /// staging tree builds must refuse to publish: the staging root was
    /// created in the captured parent, but its private row is keyed on
    /// the old parent path, and the staging and destination disk paths
    /// (both built from that stale parent and the same private leaf)
    /// are identical. Treating equal paths as a landed rename would
    /// re-key the row to a destination where no folder exists.
    #[tokio::test]
    async fn grantfs_private_folder_copy_refuses_to_publish_after_the_parent_moves() {
        let fx = fixture();
        {
            let conn = fx.db.lock().unwrap();
            crate::db::insert_user(&conn, "admin-1", "admin", "Admin", "hash", "admin").unwrap();
            crate::db::insert_user(&conn, "sam", "sam", "Sam", "hash", "user").unwrap();
            crate::files::mkdir_as(&conn, &fx.drive_id, "Vault", Some("sam")).unwrap();
        }
        grant(&fx, "sam", "", crate::access::CAP_ALL);
        let vault_disk = fx
            .root
            .join(crate::private::disk_leaf(&fx.root, "Vault").unwrap());
        std::fs::write(vault_disk.join("plain.txt"), b"plain").unwrap();
        std::fs::create_dir_all(fx.root.join("parent")).unwrap();
        let fs = GrantFs::new(&fx.root, member("sam"), fx.drive_id.clone(), fx.db.clone())
            .with_method("COPY")
            .with_copy(Some(("Vault".into(), "parent/Vault copy".into())));

        fs.create_dir(&davpath("parent/Vault copy")).await.unwrap();
        fs.copy(
            &davpath("Vault/plain.txt"),
            &davpath("parent/Vault copy/plain.txt"),
        )
        .await
        .unwrap();
        let staging_ids: Vec<String> = crate::private::under(&fx.root, "parent")
            .iter()
            .filter(|i| i.path.contains("-copy."))
            .map(|i| i.id.clone())
            .collect();
        assert!(
            !staging_ids.is_empty(),
            "the private staging root row exists before the parent moves"
        );

        // The destination parent moves while the tree is staging.
        std::fs::rename(fx.root.join("parent"), fx.root.join("moved")).unwrap();

        assert!(
            fs.settle_dir_copy().is_err(),
            "publishing over stale paths must refuse"
        );
        drop(fs);

        assert!(crate::private::item_at(&fx.root, "parent/Vault copy").is_none());
        assert!(
            crate::private::item_at(&fx.root, "moved/Vault copy").is_none(),
            "the row was not re-keyed to a folder that does not exist"
        );
        assert!(
            crate::private::under(&fx.root, "")
                .iter()
                .all(|i| !staging_ids.contains(&i.id)),
            "every staging private row is removed"
        );
        assert!(
            crate::private::item_at(&fx.root, "Vault").is_some(),
            "the source private folder is untouched"
        );
        let names: Vec<String> = std::fs::read_dir(fx.root.join("moved"))
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        assert!(
            names.is_empty(),
            "no staging tree is left behind in moved/: {names:?}"
        );
        assert!(trash_entries(&fx.root).is_empty());
    }

    /// Discarding a staging tree whose root was replaced while the copy
    /// built must preserve the replacement: publication refuses on the
    /// identity mismatch, and cleanup must not recursively delete
    /// whatever now occupies the staging leaf instead of the entry this
    /// request created.
    #[tokio::test]
    async fn grantfs_discarded_staging_tree_preserves_a_replacement_at_the_staging_leaf() {
        let fx = fixture();
        std::fs::create_dir_all(fx.root.join("src")).unwrap();
        std::fs::create_dir_all(fx.root.join("dest")).unwrap();
        std::fs::write(fx.root.join("src/f.txt"), b"new").unwrap();
        std::fs::write(fx.root.join("dest/old.txt"), b"old").unwrap();
        let fs = GrantFs::new(&fx.root, admin(), fx.drive_id.clone(), fx.db.clone())
            .with_method("COPY")
            .with_copy(Some(("src".into(), "dest".into())));

        fs.symlink_metadata(&davpath("src")).await.unwrap();
        use futures_util::StreamExt;
        let mut listed = fs
            .read_dir(&davpath("dest"), ReadDirMeta::DataSymlink)
            .await
            .unwrap();
        while listed.next().await.is_some() {}
        fs.remove_file(&davpath("dest/old.txt")).await.unwrap();
        fs.remove_dir(&davpath("dest")).await.unwrap();
        fs.create_dir(&davpath("dest")).await.unwrap();
        fs.copy(&davpath("src/f.txt"), &davpath("dest/f.txt"))
            .await
            .unwrap();
        let staging_disk = {
            let guard = fs.copy_backup.lock().unwrap();
            guard.as_ref().unwrap().staging_disk.clone()
        };
        // A replacement lands at the staging leaf while the copy builds.
        // It is created while the real staging tree still exists, so it
        // cannot reuse the staging root inode, then swapped in.
        let replacement = fx.root.join("replacement-staging");
        std::fs::create_dir(&replacement).unwrap();
        std::fs::write(replacement.join("replacement.txt"), b"replacement").unwrap();
        std::fs::remove_dir_all(&staging_disk).unwrap();
        std::fs::rename(&replacement, &staging_disk).unwrap();
        drop(fs);

        assert_eq!(
            std::fs::read(staging_disk.join("replacement.txt")).unwrap(),
            b"replacement",
            "discard must preserve the replacement at the staging leaf"
        );
        assert_eq!(
            std::fs::read(fx.root.join("dest/old.txt")).unwrap(),
            b"old",
            "the original destination survives the refused publish"
        );
        assert!(!fx.root.join("dest/f.txt").exists());
        assert!(trash_entries(&fx.root).is_empty());
    }

    /// A private folder COPY whose captured staging identity is missing
    /// must refuse to publish when the staging entry is also missing:
    /// two missing identities are not a match, and the equal-paths
    /// branch for a private root must never re-key rows -- or report
    /// success -- for a tree that does not exist.
    #[tokio::test]
    async fn grantfs_private_folder_copy_with_missing_staging_identity_refuses_to_publish() {
        let fx = fixture();
        {
            let conn = fx.db.lock().unwrap();
            crate::db::insert_user(&conn, "admin-1", "admin", "Admin", "hash", "admin").unwrap();
            crate::db::insert_user(&conn, "sam", "sam", "Sam", "hash", "user").unwrap();
            crate::files::mkdir_as(&conn, &fx.drive_id, "Vault", Some("sam")).unwrap();
        }
        grant(&fx, "sam", "", crate::access::CAP_ALL);
        let vault_disk = fx
            .root
            .join(crate::private::disk_leaf(&fx.root, "Vault").unwrap());
        std::fs::write(vault_disk.join("plain.txt"), b"plain").unwrap();
        let fs = GrantFs::new(&fx.root, member("sam"), fx.drive_id.clone(), fx.db.clone())
            .with_method("COPY")
            .with_copy(Some(("Vault".into(), "Vault copy".into())));

        fs.create_dir(&davpath("Vault copy")).await.unwrap();
        fs.copy(
            &davpath("Vault/plain.txt"),
            &davpath("Vault copy/plain.txt"),
        )
        .await
        .unwrap();
        let (staging_disk, staging_row_id) = {
            let mut guard = fs.copy_backup.lock().unwrap();
            let backup = guard.as_mut().unwrap();
            backup.staging_identity = None;
            let staging_disk = backup.staging_disk.clone();
            let staging_rel = backup.staging_rel.clone();
            let staging_row_id = crate::private::item_at(&fx.root, &staging_rel).map(|i| i.id);
            (staging_disk, staging_row_id)
        };
        assert!(
            staging_row_id.is_some(),
            "the private staging root row exists before it is removed"
        );
        // The staging entry is missing at publication too.
        std::fs::remove_dir_all(&staging_disk).unwrap();

        assert!(
            fs.settle_dir_copy().is_err(),
            "a missing captured staging identity must refuse before flushing"
        );
        drop(fs);

        assert!(
            crate::private::item_at(&fx.root, "Vault copy").is_none(),
            "rows were not re-keyed for a nonexistent tree"
        );
        assert!(
            crate::private::under(&fx.root, "")
                .iter()
                .all(|i| staging_row_id.as_deref() != Some(i.id.as_str())),
            "the staging private row is removed by id"
        );
        assert!(
            crate::private::item_at(&fx.root, "Vault").is_some(),
            "the source private folder is untouched"
        );
        assert!(!staging_disk.exists());
        assert!(trash_entries(&fx.root).is_empty());
    }

    /// Deleting a staging row by id looks its path up at delete time: a
    /// rename re-keying the row between matching the id and deleting by
    /// the old path must not leave the row behind at its new path.
    #[test]
    fn remove_private_row_by_id_deletes_the_row_at_its_current_path() {
        let fx = fixture();
        {
            let conn = fx.db.lock().unwrap();
            crate::db::insert_user(&conn, "admin-1", "admin", "Admin", "hash", "admin").unwrap();
            crate::db::insert_user(&conn, "sam", "sam", "Sam", "hash", "user").unwrap();
            crate::files::mkdir_as(&conn, &fx.drive_id, "Vault", Some("sam")).unwrap();
        }
        let id = crate::private::item_at(&fx.root, "Vault").unwrap().id;
        // The re-key a parent rename lands between an id snapshot and the
        // delete that snapshot used to drive.
        crate::private::repath(&fx.root, "Vault", "Moved").unwrap();
        assert!(crate::private::item_at(&fx.root, "Moved").is_some());

        remove_private_row_by_id(&fx.root, &id);

        assert!(crate::private::item_at(&fx.root, "Moved").is_none());
        assert!(
            crate::private::under(&fx.root, "")
                .iter()
                .all(|i| i.id != id)
        );
    }

    #[test]
    fn same_entry_endpoints_use_parent_identity_and_stored_leaf() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        std::fs::create_dir_all(root.join("Docs/Sub")).unwrap();
        std::fs::write(root.join("Docs/Sub/file.txt"), b"x").unwrap();
        std::fs::create_dir_all(root.join("Other/Sub")).unwrap();
        std::fs::write(root.join("Other/Sub/file.txt"), b"y").unwrap();
        std::fs::hard_link(
            root.join("Docs/Sub/file.txt"),
            root.join("Docs/Sub/link.txt"),
        )
        .unwrap();

        assert!(same_entry_endpoints(
            root,
            "Docs/Sub/file.txt",
            "Docs/Sub/file.txt"
        ));
        assert!(
            !same_entry_endpoints(root, "Docs/Sub/file.txt", "Docs/Sub/link.txt"),
            "hard links in one parent under distinct names are distinct entries"
        );
        assert!(!same_entry_endpoints(
            root,
            "Docs/Sub/file.txt",
            "Other/Sub/file.txt"
        ));
        let variant = "docs/sub/file.txt";
        if resolve_child_nofollow(root, variant).is_ok() {
            // A case-insensitive host resolves the variant to the same
            // nested entry, whatever capitals its parent strings keep.
            assert!(same_entry_endpoints(root, "Docs/Sub/file.txt", variant));
        } else {
            assert!(!same_entry_endpoints(root, "Docs/Sub/file.txt", variant));
        }
    }
}
