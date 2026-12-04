//! Virtual files inside an email backup (`.lunamailbak`).
//!
//! A backup is one SQLite file, but its mail reads like a folder tree so the
//! name index, the content reader and Photos can treat it like any other
//! folder on the drive:
//!
//! ```text
//! Fastmail.lunamailbak/
//!   Inbox/
//!     981                  the message, as its original .eml bytes
//!       quote-v2.pdf       one attachment
//!   Sent/
//! ```
//!
//! Every path segment is a real, stable name: the message id is one whole
//! segment (so a content-index hit maps back to its conversation) and an
//! attachment keeps its own file name. Nothing here exists on disk; only the
//! `.lunamailbak` file does, and every access check resolves to it.
//!
//! The module is read-only. Writing a backup goes through the mail API, never
//! through the file layer. [`VirtualTree`] is the interface the indexers use;
//! [`Container`] is its only implementation, opened from one file.

use std::cell::{Cell, RefCell};
use std::collections::HashSet;
use std::path::Path;
use std::rc::Rc;

use crate::mailbak::errors::MailbakError;
use crate::mailbak::mime;
use crate::mailbak::store::{self, Folder, Store, StoredAttachment, StoredMessage};

/// Decompressed message bytes one open may hand to an indexer or the API.
/// The content reader records each message it finishes, so the next pass
/// continues after this ceiling instead of reading the same mail forever.
const MAX_READ_BYTES: u64 = 2 * 1024 * 1024 * 1024;
/// Virtual entries one open may list. A finished folder is skipped by its
/// recorded mtime on the next pass, so a very large real backup still makes
/// progress; a crafted tree that names millions of children stops here.
const MAX_LIST_ENTRIES: usize = 1_000_000;

/// File extension of an email backup, without the leading dot.
pub const EXTENSION: &str = "lunamailbak";

/// The suffix a backup file name ends with.
pub const SUFFIX: &str = ".lunamailbak";

/// One node in a backup's virtual tree.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VirtualEntry {
    /// The name of this node, never empty and never containing `/`.
    pub name: String,
    pub kind: VirtualKind,
    /// Content bytes: the `.eml` size for a message, the decoded size for an
    /// attachment, zero for a folder.
    pub size: u64,
    /// Unix seconds: the message date, or the backup file's mtime for a
    /// folder. Never negative.
    pub modified: i64,
    /// Entries directly below this one: the folder's held mail count, or 1
    /// for a message carrying attachments. Read it as "can be listed".
    pub children: usize,
    /// The message this node is, or the message an attachment belongs to.
    pub message_id: Option<i64>,
    /// The attachment row this node is, when it is one.
    pub attachment_id: Option<i64>,
    /// The server folder the message is filed under; empty at the root and
    /// for folder nodes (their name is the folder).
    pub folder: String,
    /// `message/rfc822`, the attachment's MIME type, or empty for a folder.
    pub mime: String,
}

impl VirtualEntry {
    /// Whether this node can be listed as a folder.
    pub fn has_children(&self) -> bool {
        self.children > 0
    }

    /// The file-index row for this entry, so a scan can treat it like any
    /// other file or folder on the drive.
    pub fn to_file_entry(&self) -> crate::files::FileEntry {
        crate::files::FileEntry {
            name: self.name.clone(),
            kind: if self.kind == VirtualKind::Folder {
                "dir"
            } else {
                "file"
            }
            .to_string(),
            size: self.size,
            modified: self.modified,
            hidden: luna_core::scan::is_hidden_name(&self.name),
            saving: false,
            save_failed: false,
            original_name: None,
            original_path: None,
            link_target: None,
            caps: String::new(),
            private: false,
            in_private: false,
        }
    }
}

/// What kind of thing a virtual entry is.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VirtualKind {
    /// A mail folder (`Inbox`), or the backup's own root.
    Folder,
    /// One message, read as its original `.eml` bytes.
    Message,
    /// One attachment file.
    Attachment,
}

impl VirtualKind {
    pub fn is_dir(self) -> bool {
        self == VirtualKind::Folder
    }
}

/// What the indexers need from a backup's virtual tree: list a folder and
/// read one file. D2 to D6 walk a backup through this trait, so they never
/// open SQLite themselves.
pub trait VirtualTree {
    /// The entries directly inside `inner` (`""` is the backup's root).
    fn list(&self, inner: &str) -> Result<Vec<VirtualEntry>, MailbakError>;

    /// One entry, or `None` when the path names nothing.
    fn stat(&self, inner: &str) -> Result<Option<VirtualEntry>, MailbakError>;

    /// The bytes of one virtual file (a message or an attachment).
    fn read(&self, inner: &str) -> Result<Vec<u8>, MailbakError>;
}

/// A backup file opened for reading. A zero-byte file (an email backup just
/// created, before its first setup) is a valid container with no entries.
pub struct Container {
    path: std::path::PathBuf,
    store: Option<Store>,
    /// The backup file's mtime, unix seconds.
    modified: i64,
    /// The backup file's size, bytes.
    size: u64,
    /// Decompressed message bytes handed out by this open.
    read_bytes: Cell<u64>,
    /// Virtual entries listed by this open.
    listed_entries: Cell<usize>,
    /// The last decompressed message, so reading several attachments does not
    /// decompress and parse the whole message again for each one.
    eml_cache: RefCell<Option<(i64, Rc<Vec<u8>>)>>,
}

impl Container {
    /// Open the backup at `path`. The file is read-only; readers never
    /// create, migrate or repair it.
    pub fn open(path: &Path) -> Result<Self, MailbakError> {
        let meta = std::fs::metadata(path).map_err(|e| internal(path, e))?;
        let modified = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_secs().min(i64::MAX as u64) as i64)
            .unwrap_or(0);
        let size = meta.len();
        let store = if size == 0 {
            None
        } else {
            Some(Store::open_readonly(path)?)
        };
        Ok(Self {
            path: path.to_path_buf(),
            store,
            modified,
            size,
            read_bytes: Cell::new(0),
            listed_entries: Cell::new(0),
            eml_cache: RefCell::new(None),
        })
    }

    /// Open a backup from a drive-relative path, translating a private
    /// folder's on-disk name to the name people see.
    pub fn open_in_drive(root: &Path, container_rel: &str) -> Result<Self, MailbakError> {
        let shown = root.join(container_rel);
        // Reject a symlinked container instead of following it out of the
        // drive. The DAV backend already resolves this way; the API, indexers
        // and Photos must agree.
        let path =
            luna_core::path::resolve_child_nofollow(root, container_rel).map_err(|error| {
                MailbakError::Internal(format!("Could not read {}: {error}", shown.display()))
            })?;
        Self::open(&path)
    }

    /// The file this container was opened from.
    pub fn path(&self) -> &Path {
        &self.path
    }

    /// The backup's own name (`Fastmail.lunamailbak`).
    pub fn name(&self) -> String {
        self.path
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default()
    }

    /// The backup file's mtime, unix seconds.
    pub fn modified(&self) -> i64 {
        self.modified
    }

    /// The entries directly inside `inner`; `""` is the root.
    pub fn list(&self, inner: &str) -> Result<Vec<VirtualEntry>, MailbakError> {
        <Self as VirtualTree>::list(self, inner)
    }

    /// One entry, or `None` when it does not exist.
    pub fn stat(&self, inner: &str) -> Result<Option<VirtualEntry>, MailbakError> {
        <Self as VirtualTree>::stat(self, inner)
    }

    /// The bytes of one virtual file.
    pub fn read(&self, inner: &str) -> Result<Vec<u8>, MailbakError> {
        <Self as VirtualTree>::read(self, inner)
    }

    fn store(&self, inner: &str) -> Result<&Store, MailbakError> {
        self.store.as_ref().ok_or_else(|| not_found(inner))
    }

    /// Charge decompressed bytes against this open's budget.
    fn charge_read(&self, bytes: usize) -> Result<(), MailbakError> {
        let used = self.read_bytes.get().saturating_add(bytes as u64);
        if used > MAX_READ_BYTES {
            return Err(over_budget("bytes"));
        }
        self.read_bytes.set(used);
        Ok(())
    }

    /// Charge listed entries against this open's budget.
    fn charge_entries(&self, count: usize) -> Result<(), MailbakError> {
        let used = self.listed_entries.get().saturating_add(count);
        if used > MAX_LIST_ENTRIES {
            return Err(over_budget("entries"));
        }
        self.listed_entries.set(used);
        Ok(())
    }

    /// One message as its original `.eml` bytes, decompressed once per open.
    fn eml(
        &self,
        store: &Store,
        message_id: i64,
        inner: &str,
    ) -> Result<Rc<Vec<u8>>, MailbakError> {
        if let Some((cached_id, bytes)) = self.eml_cache.borrow().as_ref()
            && *cached_id == message_id
        {
            return Ok(Rc::clone(bytes));
        }
        let raw = store
            .raw_message(message_id)?
            .ok_or_else(|| not_found(inner))?;
        let eml = Rc::new(mime::export_eml(&raw));
        self.charge_read(eml.len())?;
        *self.eml_cache.borrow_mut() = Some((message_id, Rc::clone(&eml)));
        Ok(eml)
    }

    fn list_folders(&self, store: &Store) -> Result<Vec<VirtualEntry>, MailbakError> {
        let mut entries = Vec::new();
        for (name, folder) in folder_entries(store)? {
            entries.push(VirtualEntry {
                name,
                kind: VirtualKind::Folder,
                size: 0,
                modified: self.modified,
                // Held mail excludes rows that left the folder, but those
                // are listed too, so a folder is always worth descending.
                children: folder.held.max(1) as usize,
                message_id: None,
                attachment_id: None,
                folder: String::new(),
                mime: String::new(),
            });
        }
        Ok(entries)
    }

    fn list_messages(
        &self,
        store: &Store,
        folder: &Folder,
    ) -> Result<Vec<VirtualEntry>, MailbakError> {
        let messages =
            store.folder_messages_capped(&folder.name, store::MAX_FOLDER_MESSAGES + 1)?;
        if messages.len() > store::MAX_FOLDER_MESSAGES {
            return Err(over_budget("folder"));
        }
        Ok(messages
            .into_iter()
            .map(|message| VirtualEntry {
                name: message.id.to_string(),
                kind: VirtualKind::Message,
                size: message.size.max(0) as u64,
                modified: if message.date > 0 {
                    message.date
                } else {
                    self.modified
                },
                children: if message.has_attachments { 1 } else { 0 },
                message_id: Some(message.id),
                attachment_id: None,
                folder: message.folder,
                mime: "message/rfc822".to_string(),
            })
            .collect())
    }

    fn list_attachments(&self, message: &StoredMessage) -> Result<Vec<VirtualEntry>, MailbakError> {
        let modified = if message.date > 0 {
            message.date
        } else {
            self.modified
        };
        Ok(named_attachments(&message.attachments)
            .into_iter()
            .map(|(name, attachment)| VirtualEntry {
                name,
                kind: VirtualKind::Attachment,
                size: attachment.size.max(0) as u64,
                modified,
                children: 0,
                message_id: Some(message.id),
                attachment_id: Some(attachment.id),
                folder: message.folder.clone(),
                mime: attachment.mime.clone(),
            })
            .collect())
    }

    fn find_folder(&self, store: &Store, segment: &str) -> Result<Folder, MailbakError> {
        folder_entries(store)?
            .into_iter()
            .find(|(name, _)| name == segment)
            .map(|(_, folder)| folder)
            .ok_or_else(|| not_found(segment))
    }

    fn find_message(
        &self,
        store: &Store,
        folder: &str,
        segment: &str,
    ) -> Result<StoredMessage, MailbakError> {
        let id: i64 = segment
            .parse()
            .map_err(|_| not_found(&format!("{folder}/{segment}")))?;
        let message = store
            .message(id)?
            .ok_or_else(|| not_found(&format!("{folder}/{segment}")))?;
        if message.folder != folder {
            return Err(not_found(&format!("{folder}/{segment}")));
        }
        Ok(message)
    }

    fn find_attachment(
        &self,
        message: &StoredMessage,
        segment: &str,
    ) -> Result<StoredAttachment, MailbakError> {
        named_attachments(&message.attachments)
            .into_iter()
            .find(|(name, _)| name == segment)
            .map(|(_, attachment)| attachment.clone())
            .ok_or_else(|| not_found(&format!("{}/{}", message.id, segment)))
    }
}

impl VirtualTree for Container {
    fn list(&self, inner: &str) -> Result<Vec<VirtualEntry>, MailbakError> {
        let parts = segments(inner)?;
        if parts.is_empty() && self.store.is_none() {
            return Ok(Vec::new());
        }
        let store = self.store(inner)?;
        let entries = match parts.as_slice() {
            [] => self.list_folders(store),
            [folder] => {
                let folder = self.find_folder(store, folder)?;
                self.list_messages(store, &folder)
            }
            [folder, message] => {
                let folder = self.find_folder(store, folder)?;
                let message = self.find_message(store, &folder.name, message)?;
                self.list_attachments(&message)
            }
            _ => Err(not_found(inner)),
        }?;
        self.charge_entries(entries.len())?;
        Ok(entries)
    }

    fn stat(&self, inner: &str) -> Result<Option<VirtualEntry>, MailbakError> {
        let parts = segments(inner)?;
        if parts.is_empty() {
            return Ok(Some(VirtualEntry {
                name: self.name(),
                kind: VirtualKind::Folder,
                size: self.size,
                modified: self.modified,
                children: self.list("")?.len(),
                message_id: None,
                attachment_id: None,
                folder: String::new(),
                mime: String::new(),
            }));
        }
        let Some(store) = self.store.as_ref() else {
            return Ok(None);
        };
        match parts.as_slice() {
            [segment] => {
                let folder = match self.find_folder(store, segment) {
                    Ok(folder) => folder,
                    Err(_) => return Ok(None),
                };
                let children = store.folder_message_count(&folder.name)?;
                if children > store::MAX_FOLDER_MESSAGES {
                    return Err(over_budget("folder"));
                }
                Ok(Some(VirtualEntry {
                    name: segment.to_string(),
                    kind: VirtualKind::Folder,
                    size: 0,
                    modified: self.modified,
                    children,
                    message_id: None,
                    attachment_id: None,
                    folder: String::new(),
                    mime: String::new(),
                }))
            }
            [folder, message] => {
                let folder = match self.find_folder(store, folder) {
                    Ok(folder) => folder,
                    Err(_) => return Ok(None),
                };
                let message = match self.find_message(store, &folder.name, message) {
                    Ok(message) => message,
                    Err(_) => return Ok(None),
                };
                Ok(Some(VirtualEntry {
                    name: message.id.to_string(),
                    kind: VirtualKind::Message,
                    size: message.size.max(0) as u64,
                    modified: if message.date > 0 {
                        message.date
                    } else {
                        self.modified
                    },
                    children: message.attachments.iter().filter(|a| !a.inline).count(),
                    message_id: Some(message.id),
                    attachment_id: None,
                    folder: message.folder,
                    mime: "message/rfc822".to_string(),
                }))
            }
            [folder, message, name] => {
                let folder = match self.find_folder(store, folder) {
                    Ok(folder) => folder,
                    Err(_) => return Ok(None),
                };
                let message = match self.find_message(store, &folder.name, message) {
                    Ok(message) => message,
                    Err(_) => return Ok(None),
                };
                Ok(self
                    .find_attachment(&message, name)
                    .ok()
                    .map(|attachment| VirtualEntry {
                        name: name.to_string(),
                        kind: VirtualKind::Attachment,
                        size: attachment.size.max(0) as u64,
                        modified: if message.date > 0 {
                            message.date
                        } else {
                            self.modified
                        },
                        children: 0,
                        message_id: Some(message.id),
                        attachment_id: Some(attachment.id),
                        folder: message.folder,
                        mime: attachment.mime,
                    }))
            }
            _ => Ok(None),
        }
    }

    fn read(&self, inner: &str) -> Result<Vec<u8>, MailbakError> {
        let parts = segments(inner)?;
        let store = self.store(inner)?;
        match parts.as_slice() {
            [folder, message] => {
                let folder = self.find_folder(store, folder)?;
                let message = self.find_message(store, &folder.name, message)?;
                Ok(self.eml(store, message.id, inner)?.as_ref().clone())
            }
            [folder, message, name] => {
                let folder = self.find_folder(store, folder)?;
                let message = self.find_message(store, &folder.name, message)?;
                let attachment = self.find_attachment(&message, name)?;
                // The column holds the zstd frame, not the message, so the
                // parser gets the decompressed `.eml` exactly as the message
                // and API paths do. The open caches it for the next attachment.
                let eml = self.eml(store, message.id, inner)?;
                let bytes = mime::attachment_bytes(eml.as_slice(), &attachment.part_path)
                    .ok_or_else(|| not_found(inner))?;
                self.charge_read(bytes.len())?;
                Ok(bytes)
            }
            _ => Err(not_found(inner)),
        }
    }
}

/// Walk every entry under `inner`, depth first. `visit` gets the path below
/// the backup's root (for example `Inbox/981/quote.pdf`) and the entry; it
/// returns `false` to stop early.
pub fn walk(
    tree: &impl VirtualTree,
    inner: &str,
    mut visit: impl FnMut(&str, &VirtualEntry) -> bool,
) -> Result<(), MailbakError> {
    let mut stack = vec![inner.trim_matches('/').to_string()];
    while let Some(dir) = stack.pop() {
        for entry in tree.list(&dir)? {
            let path = child(&dir, &entry.name);
            if !visit(&path, &entry) {
                return Ok(());
            }
            if entry.has_children() {
                stack.push(path);
            }
        }
    }
    Ok(())
}

/// Is this name an email backup file (case-insensitive)?
pub fn is_mailbak_name(name: &str) -> bool {
    let base = name.rsplit('/').next().unwrap_or(name);
    let lower = base.to_ascii_lowercase();
    lower.len() > SUFFIX.len() && lower.ends_with(SUFFIX)
}

/// Is this a SQLite sidecar of an email backup (`X.lunamailbak-journal`,
/// `-wal` or `-shm`)? Those are scratch files, never mail and never a user
/// file.
pub fn is_scratch_name(name: &str) -> bool {
    let base = name.rsplit('/').next().unwrap_or(name);
    ["-journal", "-wal", "-shm"]
        .iter()
        .any(|suffix| base.strip_suffix(suffix).is_some_and(is_mailbak_name))
}

/// Split a drive-relative path at its first `.lunamailbak` segment.
///
/// Returns the backup file's path and the virtual path inside it (`""` for
/// the file itself). `None` when no segment is an email backup.
pub fn split_ref(rel: &str) -> Option<(&str, &str)> {
    let mut start = 0usize;
    for segment in rel.split('/') {
        if is_mailbak_name(segment) {
            let end = start + segment.len();
            return Some((&rel[..end], rel[end..].trim_start_matches('/')));
        }
        start = end_of(start, segment);
    }
    None
}

fn end_of(start: usize, segment: &str) -> usize {
    start + segment.len() + 1
}

/// The backup file's path when `rel` names something **inside** one; `None`
/// for the file itself and for ordinary paths. Access checks use this so a
/// virtual child answers exactly to whoever can open the backup.
pub fn container_of(rel: &str) -> Option<&str> {
    split_ref(rel)
        .filter(|(_, inner)| !inner.is_empty())
        .map(|(container, _)| container)
}

/// [`split_ref`] with owned strings.
pub fn split(rel: &str) -> Option<(String, String)> {
    split_ref(rel).map(|(container, inner)| (container.to_string(), inner.to_string()))
}

/// The drive-relative path for `inner` inside `container_rel`.
pub fn join(container_rel: &str, inner: &str) -> String {
    let inner = inner.trim_matches('/');
    if inner.is_empty() {
        container_rel.trim_matches('/').to_string()
    } else {
        format!("{}/{inner}", container_rel.trim_matches('/'))
    }
}

/// The virtual path of `name` directly inside `dir` (`""` is the root).
pub fn child(dir: &str, name: &str) -> String {
    let dir = dir.trim_matches('/');
    if dir.is_empty() {
        name.to_string()
    } else {
        format!("{dir}/{name}")
    }
}

/// The virtual path of one message inside a backup: `Inbox/981`.
pub fn message_path(folder: &str, id: i64) -> String {
    child(&safe_segment(folder), &id.to_string())
}

/// The virtual name of a folder: one safe path segment.
pub fn folder_name(folder: &str) -> String {
    safe_segment(folder)
}

/// The virtual name of an attachment, made safe as one path segment. A
/// duplicate among `siblings` gets ` (2)`, ` (3)`, like a copied file.
pub fn attachment_name(name: &str, siblings: &[String]) -> String {
    let mut used: HashSet<String> = siblings.iter().cloned().collect();
    unique_name(&mut used, &safe_segment(name))
}

fn folder_entries(store: &Store) -> Result<Vec<(String, Folder)>, MailbakError> {
    let mut used = HashSet::new();
    let mut out = Vec::new();
    for folder in store.folders()? {
        let name = unique_name(&mut used, &safe_segment(&folder.name));
        out.push((name, folder));
    }
    Ok(out)
}

/// A message's file attachments with their final virtual names, in row
/// order. Inline images stay in the message body and are never files.
fn named_attachments(attachments: &[StoredAttachment]) -> Vec<(String, &StoredAttachment)> {
    let mut used = HashSet::new();
    attachments
        .iter()
        .filter(|attachment| !attachment.inline)
        .map(|attachment| {
            let name = unique_name(&mut used, &safe_segment(&attachment.name));
            (name, attachment)
        })
        .collect()
}

/// One safe path segment: no slashes, control characters, `"."` or `".."`.
fn safe_segment(name: &str) -> String {
    let base = name.rsplit(['/', '\\']).next().unwrap_or(name);
    if base.trim().is_empty() {
        return "attachment".to_string();
    }
    crate::files::content_disposition_filename(base)
}

/// `name`, or `name (2)` / `name (3)` when it is already taken.
fn unique_name(used: &mut HashSet<String>, name: &str) -> String {
    if used.insert(name.to_string()) {
        return name.to_string();
    }
    let (stem, extension) = match name.rsplit_once('.') {
        Some((stem, extension)) if !stem.is_empty() => (stem, format!(".{extension}")),
        _ => (name, String::new()),
    };
    let mut n = 2u32;
    loop {
        let candidate = format!("{stem} ({n}){extension}");
        if used.insert(candidate.clone()) {
            return candidate;
        }
        n += 1;
    }
}

fn segments(inner: &str) -> Result<Vec<&str>, MailbakError> {
    let trimmed = inner.trim_matches('/');
    if trimmed.is_empty() {
        return Ok(Vec::new());
    }
    let parts: Vec<&str> = trimmed.split('/').collect();
    if parts
        .iter()
        .any(|part| part.is_empty() || *part == "." || *part == "..")
    {
        return Err(not_found(inner));
    }
    Ok(parts)
}

fn not_found(inner: &str) -> MailbakError {
    MailbakError::Internal(format!("No virtual mail file is named \"{inner}\"."))
}

fn internal(path: &Path, error: std::io::Error) -> MailbakError {
    MailbakError::Internal(format!("Could not read {}: {error}", path.display()))
}

/// A crafted or enormous backup stopped at one of the read limits. The file
/// stays openable, and the indexers defer the rest to a later pass.
fn over_budget(what: &str) -> MailbakError {
    tracing::debug!(what, "email backup reached a read budget");
    MailbakError::OverBudget
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mailbak::mime;
    use crate::mailbak::store::{NewAttachment, NewEvent, NewMessage, Person};

    const RAW: &str = concat!(
        "From: Maria Chen <maria@chenbuilds.example>\r\n",
        "To: Sam <sam@example.com>\r\n",
        "Subject: Kitchen quote and timeline\r\n",
        "Date: Thu, 27 Nov 2025 09:30:00 +0000\r\n",
        "Message-ID: <quote-1@chenbuilds.example>\r\n",
        "MIME-Version: 1.0\r\n",
        "Content-Type: multipart/mixed; boundary=\"q\"\r\n",
        "\r\n",
        "--q\r\n",
        "Content-Type: text/plain; charset=utf-8\r\n",
        "\r\n",
        "Thanks for the call. The quote is attached.\r\n",
        "--q\r\n",
        "Content-Type: application/pdf\r\n",
        "Content-Disposition: attachment; filename=\"quote-v2.pdf\"\r\n",
        "Content-Transfer-Encoding: base64\r\n",
        "\r\n",
        "JVBERi0xLjQK\r\n",
        "--q\r\n",
        "Content-Type: image/png; name=\"screen.png\"\r\n",
        "Content-Disposition: inline; filename=\"screen.png\"\r\n",
        "Content-Transfer-Encoding: base64\r\n",
        "\r\n",
        "iVBORw0KGgo=\r\n",
        "--q--\r\n",
    );

    fn backup() -> (tempfile::TempDir, std::path::PathBuf) {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("Fastmail.lunamailbak");
        let mut store = Store::open(&path).unwrap();
        let folder = store.upsert_folder("Inbox", "inbox", 1).unwrap();
        let parsed = mime::parse(RAW.as_bytes());
        let raw = RAW.as_bytes();
        let message = NewMessage {
            folder_id: folder,
            uid: 1,
            message_id: parsed.headers.message_id.clone(),
            thread_key: parsed.thread_key.clone(),
            date: 1_764_229_000,
            from_name: parsed.headers.from_name.clone(),
            from_addr: parsed.headers.from_addr.clone(),
            to: vec![Person {
                name: "Sam".into(),
                addr: "sam@example.com".into(),
            }],
            cc: Vec::new(),
            subject: parsed.headers.subject.clone(),
            snippet: mime::snippet(&parsed),
            flags: 0,
            size: raw.len() as i64,
            has_attachments: true,
            list_id: String::new(),
            list_unsubscribe: String::new(),
            raw_zstd: mime::compress(raw),
            attachments: parsed
                .attachments
                .into_iter()
                .map(|attachment| NewAttachment {
                    part_path: attachment.part_path,
                    name: attachment.name,
                    mime: attachment.mime,
                    size: attachment.size,
                    blake3: attachment.blake3,
                    inline: attachment.inline,
                })
                .collect(),
            events: Vec::<NewEvent>::new(),
        };
        store.insert_message(&message).unwrap();
        drop(store);
        (dir, path)
    }

    #[test]
    fn paths_split_at_the_backup_file() {
        let (container, inner) =
            split_ref("Mail/Fastmail.lunamailbak/Inbox/981/quote.pdf").expect("split");
        assert_eq!(container, "Mail/Fastmail.lunamailbak");
        assert_eq!(inner, "Inbox/981/quote.pdf");
        assert_eq!(
            split("Fastmail.lunamailbak"),
            Some(("Fastmail.lunamailbak".into(), String::new()))
        );
        assert_eq!(split("notes.txt"), None);
        assert!(is_mailbak_name("Fastmail.lunamailbak"));
        assert!(is_mailbak_name("Fastmail.LunaMailBak"));
        assert!(!is_mailbak_name("Fastmail.lunamailbak-journal"));
        assert_eq!(join("Fastmail.lunamailbak", ""), "Fastmail.lunamailbak");
        assert_eq!(
            join("Fastmail.lunamailbak", "Inbox"),
            "Fastmail.lunamailbak/Inbox"
        );
        assert_eq!(child("Inbox", "981"), "Inbox/981");
        assert_eq!(message_path("Inbox", 981), "Inbox/981");
    }

    #[test]
    fn a_backup_lists_folders_messages_and_attachments() {
        let (_dir, path) = backup();
        let tree = Container::open(&path).unwrap();

        let root = tree.list("").unwrap();
        assert_eq!(root.len(), 1);
        assert_eq!(root[0].name, "Inbox");
        assert_eq!(root[0].kind, VirtualKind::Folder);
        assert!(root[0].has_children());

        let messages = tree.list("Inbox").unwrap();
        assert_eq!(messages.len(), 1);
        let message = &messages[0];
        assert_eq!(message.name, message.message_id.unwrap().to_string());
        assert_eq!(message.kind, VirtualKind::Message);
        assert_eq!(message.size, RAW.len() as u64);
        assert!(message.has_children());

        let files = tree.list(&format!("Inbox/{}", message.name)).unwrap();
        let names: Vec<&str> = files.iter().map(|f| f.name.as_str()).collect();
        assert_eq!(names, ["quote-v2.pdf"], "inline images are not files");
        assert_eq!(files[0].kind, VirtualKind::Attachment);
        assert_eq!(files[0].mime, "application/pdf");
        assert_eq!(files[0].size, 9);

        let inner = format!("Inbox/{}/quote-v2.pdf", message.name);
        let entry = tree.stat(&inner).unwrap().expect("the attachment");
        assert_eq!(entry.name, "quote-v2.pdf");
        assert_eq!(
            tree.read(&format!("Inbox/{}", message.name)).unwrap(),
            RAW.as_bytes()
        );
        assert_eq!(
            tree.read(&inner).unwrap(),
            b"%PDF-1.4\n".to_vec(),
            "the decoded attachment bytes"
        );
        assert!(tree.stat("Inbox/999").unwrap().is_none());
        assert!(tree.read("Inbox/981/missing.pdf").is_err());
    }

    #[test]
    fn walk_visits_every_file_below_the_root() {
        let (_dir, path) = backup();
        let tree = Container::open(&path).unwrap();
        let mut found = Vec::new();
        walk(&tree, "", |path, entry| {
            if entry.kind != VirtualKind::Folder {
                found.push(path.to_string());
            }
            true
        })
        .unwrap();
        assert_eq!(found, ["Inbox/1", "Inbox/1/quote-v2.pdf"]);
    }

    #[test]
    fn a_new_empty_backup_is_an_empty_tree() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("New.lunamailbak");
        std::fs::write(&path, b"").unwrap();
        let tree = Container::open(&path).unwrap();
        assert!(tree.list("").unwrap().is_empty());
        let root = tree.stat("").unwrap().expect("the root exists");
        assert_eq!(root.kind, VirtualKind::Folder);
        assert_eq!(root.name, "New.lunamailbak");
    }

    #[test]
    fn duplicate_attachment_names_get_a_number() {
        let used = vec!["image.png".to_string()];
        assert_eq!(
            attachment_name("image.png", &used),
            "image (2).png".to_string()
        );
        assert_eq!(attachment_name("image.png", &[]), "image.png");
        assert_eq!(attachment_name("../x", &[]), "x");
    }

    #[test]
    fn scratch_sidecars_are_recognised() {
        for name in [
            "Fastmail.lunamailbak-journal",
            "Fastmail.lunamailbak-wal",
            "Fastmail.lunamailbak-shm",
        ] {
            assert!(is_scratch_name(name), "{name}");
        }
        assert!(!is_scratch_name("Fastmail.lunamailbak"));
        assert!(!is_scratch_name("notes-journal"));
    }

    #[test]
    fn a_wrong_path_never_leaves_the_virtual_tree() {
        let (_dir, path) = backup();
        let tree = Container::open(&path).unwrap();
        assert!(tree.list("../outside").is_err());
        assert!(tree.list("Inbox/../Inbox").is_err());
        assert!(tree.read("").is_err());
    }

    #[cfg(unix)]
    #[test]
    fn a_symlinked_backup_is_not_opened_from_a_drive() {
        let dir = tempfile::tempdir().unwrap();
        let real = dir.path().join("real.lunamailbak");
        std::fs::write(&real, b"").unwrap();
        let link = dir.path().join("link.lunamailbak");
        std::os::unix::fs::symlink(&real, &link).unwrap();

        assert!(Container::open_in_drive(dir.path(), "link.lunamailbak").is_err());
        assert!(Container::open_in_drive(dir.path(), "real.lunamailbak").is_ok());
    }
}
