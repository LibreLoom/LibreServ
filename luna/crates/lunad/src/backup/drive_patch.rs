//! Reverse patches for drive backup versions.
//!
//! When a big file changes, `current/` is updated in place (only the blocks
//! that differ are written) and the old bytes of those blocks go into a patch
//! file under `versions/<time>/<rel>`. Applying the patch to the new content
//! gives the old content back, so a version costs only what changed.
//!
//! A patch entry names the entry it applies to (`base_t`): another version
//! time, or [`CURRENT`] for the file in `current/`. The pointer is explicit so
//! retention can fold or drop an entry without ever leaving an older patch
//! pointing at something that is gone.
//!
//! Layout, all little-endian:
//!
//! ```text
//! 16 bytes  magic
//!  4 bytes  format (1)
//!  4 bytes  block size (4096)
//!  8 bytes  old size: the length of the file this patch restores
//!  8 bytes  old mtime, seconds
//!  4 bytes  old mtime, nanoseconds
//!  8 bytes  base_t
//! then runs: offset u64, length u32 (never 0), then the old bytes
//! and a closing run with length 0
//! ```
//!
//! A patch without its closing run is incomplete and is never trusted.

use std::fs::{self, File};
use std::io::{self, BufReader, Read, Seek, SeekFrom, Write};
use std::path::Path;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

/// The block the diff compares.
pub const BLOCK: usize = 4096;
/// How much of each file the diff reads at a time.
const WINDOW: usize = 1024 * 1024;
const MAGIC: [u8; 16] = *b"LUNA-PATCH\0v1\xd4\x07\x5b";
const FORMAT: u32 = 1;
const HEADER_LEN: usize = 52;
const BASE_AT: u64 = 44;

/// `base_t` for a patch that applies to the file in `current/`.
pub const CURRENT: i64 = i64::MAX;

/// What a patch restores, and what it applies to.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Header {
    pub old_size: u64,
    pub old_mtime_secs: i64,
    pub old_mtime_nanos: u32,
    pub base_t: i64,
}

impl Header {
    pub fn new(old_size: u64, old_mtime: SystemTime, base_t: i64) -> Header {
        let (secs, nanos) = match old_mtime.duration_since(UNIX_EPOCH) {
            Ok(d) => (d.as_secs() as i64, d.subsec_nanos()),
            Err(_) => (0, 0),
        };
        Header {
            old_size,
            old_mtime_secs: secs,
            old_mtime_nanos: nanos,
            base_t,
        }
    }

    pub fn old_mtime(&self) -> SystemTime {
        UNIX_EPOCH
            + Duration::new(
                self.old_mtime_secs.max(0) as u64,
                self.old_mtime_nanos.min(999_999_999),
            )
    }

    fn encode(&self) -> [u8; HEADER_LEN] {
        let mut out = [0u8; HEADER_LEN];
        out[..16].copy_from_slice(&MAGIC);
        out[16..20].copy_from_slice(&FORMAT.to_le_bytes());
        out[20..24].copy_from_slice(&(BLOCK as u32).to_le_bytes());
        out[24..32].copy_from_slice(&self.old_size.to_le_bytes());
        out[32..40].copy_from_slice(&self.old_mtime_secs.to_le_bytes());
        out[40..44].copy_from_slice(&self.old_mtime_nanos.to_le_bytes());
        out[44..52].copy_from_slice(&self.base_t.to_le_bytes());
        out
    }

    /// `None` when `buf` does not start with the magic (a plain file).
    fn decode(buf: &[u8; HEADER_LEN]) -> io::Result<Option<Header>> {
        if buf[..16] != MAGIC {
            return Ok(None);
        }
        let format = u32::from_le_bytes(buf[16..20].try_into().expect("4 bytes"));
        if format != FORMAT {
            return Err(invalid("This version was saved by a newer Luna."));
        }
        Ok(Some(Header {
            old_size: u64::from_le_bytes(buf[24..32].try_into().expect("8 bytes")),
            old_mtime_secs: i64::from_le_bytes(buf[32..40].try_into().expect("8 bytes")),
            old_mtime_nanos: u32::from_le_bytes(buf[40..44].try_into().expect("4 bytes")),
            base_t: i64::from_le_bytes(buf[44..52].try_into().expect("8 bytes")),
        }))
    }
}

fn invalid(message: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message)
}

/// What a file under `versions/` is.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    /// A whole copy of the file.
    Full,
    /// A patch that restores the file from the entry it names.
    Patch(Header),
}

/// Tells a patch from a whole copy by reading the file's first bytes.
pub fn kind(path: &Path) -> io::Result<Kind> {
    kind_open(&mut File::open(path)?)
}

/// [`kind`] for a file that is already open.
pub fn kind_open(file: &mut File) -> io::Result<Kind> {
    file.seek(SeekFrom::Start(0))?;
    let mut buf = [0u8; HEADER_LEN];
    match file.read_exact(&mut buf) {
        Ok(()) => {}
        Err(e) if e.kind() == io::ErrorKind::UnexpectedEof => return Ok(Kind::Full),
        Err(e) => return Err(e),
    }
    Ok(match Header::decode(&buf)? {
        Some(header) => Kind::Patch(header),
        None => Kind::Full,
    })
}

/// Points the patch at another entry. One 8-byte write, then a sync.
pub fn set_base(path: &Path, base_t: i64) -> io::Result<()> {
    let mut file = fs::OpenOptions::new().write(true).open(path)?;
    file.seek(SeekFrom::Start(BASE_AT))?;
    file.write_all(&base_t.to_le_bytes())?;
    file.sync_all()
}

/// Where one run's bytes sit in a patch file.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Run {
    pub offset: u64,
    pub len: u32,
    pub data_pos: u64,
}

/// A patch's header and where its runs are, without their bytes.
#[derive(Debug, Clone)]
pub struct Patch {
    pub header: Header,
    pub runs: Vec<Run>,
}

/// Reads a patch's index. A patch that is cut short or out of order is an error.
pub fn read_patch(path: &Path) -> io::Result<Patch> {
    read_patch_open(&File::open(path)?)
}

/// [`read_patch`] for a file that is already open, so the index and the bytes
/// it points at always come from the same file even if the name is replaced.
pub fn read_patch_open(file: &File) -> io::Result<Patch> {
    let mut file = BufReader::new(file);
    file.seek(SeekFrom::Start(0))?;
    let mut buf = [0u8; HEADER_LEN];
    file.read_exact(&mut buf)
        .map_err(|_| invalid("This version is incomplete."))?;
    let header = Header::decode(&buf)?.ok_or_else(|| invalid("This is not a version patch."))?;
    let mut pos = HEADER_LEN as u64;
    let mut runs: Vec<Run> = Vec::new();
    loop {
        let mut head = [0u8; 12];
        file.read_exact(&mut head)
            .map_err(|_| invalid("This version is incomplete."))?;
        let offset = u64::from_le_bytes(head[..8].try_into().expect("8 bytes"));
        let len = u32::from_le_bytes(head[8..].try_into().expect("4 bytes"));
        if len == 0 {
            break;
        }
        if let Some(last) = runs.last()
            && last
                .offset
                .checked_add(u64::from(last.len))
                .is_none_or(|end| end > offset)
        {
            return Err(invalid("This version is damaged."));
        }
        if offset
            .checked_add(u64::from(len))
            .is_none_or(|end| end > header.old_size)
        {
            return Err(invalid("This version is damaged."));
        }
        runs.push(Run {
            offset,
            len,
            data_pos: pos + 12,
        });
        file.seek_relative(i64::from(len))?;
        pos += 12 + u64::from(len);
    }
    Ok(Patch { header, runs })
}

fn write_header(out: &mut impl Write, header: &Header) -> io::Result<()> {
    out.write_all(&header.encode())
}

fn write_run(out: &mut impl Write, offset: u64, data: &[u8]) -> io::Result<()> {
    let len = u32::try_from(data.len()).map_err(|_| invalid("A run is too long."))?;
    out.write_all(&offset.to_le_bytes())?;
    out.write_all(&len.to_le_bytes())?;
    out.write_all(data)
}

fn write_end(out: &mut impl Write) -> io::Result<()> {
    out.write_all(&[0u8; 12])
}

/// Reads until `buf` is full or the file ends. Returns how many bytes it got.
fn read_full(file: &mut impl Read, buf: &mut [u8]) -> io::Result<usize> {
    let mut got = 0;
    while got < buf.len() {
        match file.read(&mut buf[got..]) {
            Ok(0) => break,
            Ok(n) => got += n,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => {}
            Err(e) => return Err(e),
        }
    }
    Ok(got)
}

/// Compares `old` (what `current/` holds) with `new` (the source) block by
/// block. Writes a patch of the old bytes of every changed block to `patch`
/// and returns the byte ranges of `new` that differ, as (offset, length).
///
/// Returns `None`, leaving `patch` unfinished, when more than half of the
/// bytes changed: past that, a whole new copy is the cheaper update.
pub fn build(
    old: &mut File,
    old_len: u64,
    new: &mut File,
    new_len: u64,
    header: &Header,
    patch: &mut impl Write,
) -> io::Result<Option<Vec<(u64, u64)>>> {
    write_header(patch, header)?;
    old.seek(SeekFrom::Start(0))?;
    new.seek(SeekFrom::Start(0))?;
    let total = old_len.max(new_len);
    let limit = total / 2;
    let mut changed = 0u64;
    let mut ranges: Vec<(u64, u64)> = Vec::new();
    let mut a = vec![0u8; WINDOW];
    let mut b = vec![0u8; WINDOW];
    let mut pos = 0u64;
    while pos < total {
        let want_a = (old_len.saturating_sub(pos)).min(WINDOW as u64) as usize;
        let want_b = (new_len.saturating_sub(pos)).min(WINDOW as u64) as usize;
        let na = read_full(old, &mut a[..want_a])?;
        let nb = read_full(new, &mut b[..want_b])?;
        // Old bytes of this window's changed blocks, merged when they touch.
        let mut pending: Option<(u64, Vec<u8>)> = None;
        let mut start = 0usize;
        while start < na.max(nb) {
            let end = (start + BLOCK).min(na.max(nb));
            let old_block = &a[start.min(na)..end.min(na)];
            let new_block = &b[start.min(nb)..end.min(nb)];
            if old_block != new_block {
                changed += (end - start) as u64;
                if changed > limit {
                    return Ok(None);
                }
                if !old_block.is_empty() {
                    let at = pos + start as u64;
                    match &mut pending {
                        Some((offset, bytes)) if *offset + bytes.len() as u64 == at => {
                            bytes.extend_from_slice(old_block);
                        }
                        _ => {
                            if let Some((offset, bytes)) = pending.take() {
                                write_run(patch, offset, &bytes)?;
                            }
                            pending = Some((at, old_block.to_vec()));
                        }
                    }
                }
                if !new_block.is_empty() {
                    let at = pos + start as u64;
                    let len = new_block.len() as u64;
                    match ranges.last_mut() {
                        Some((offset, run)) if *offset + *run == at => *run += len,
                        _ => ranges.push((at, len)),
                    }
                }
            }
            start = end;
        }
        if let Some((offset, bytes)) = pending.take() {
            write_run(patch, offset, &bytes)?;
        }
        pos += WINDOW as u64;
    }
    write_end(patch)?;
    Ok(Some(ranges))
}

/// Turns `target` back into the file the patch was made from: its length, the
/// bytes of its runs, and its modification time. Running it twice does no harm.
pub fn apply(patch_path: &Path, target: &mut File, durable: bool) -> io::Result<()> {
    apply_open(&mut File::open(patch_path)?, target, durable)
}

/// [`apply`] for a patch that is already open.
pub fn apply_open(src: &mut File, target: &mut File, durable: bool) -> io::Result<()> {
    let patch = read_patch_open(src)?;
    target.set_len(patch.header.old_size)?;
    let mut buf = vec![0u8; WINDOW];
    for run in &patch.runs {
        src.seek(SeekFrom::Start(run.data_pos))?;
        target.seek(SeekFrom::Start(run.offset))?;
        let mut left = run.len as usize;
        while left > 0 {
            let take = left.min(buf.len());
            src.read_exact(&mut buf[..take])?;
            target.write_all(&buf[..take])?;
            left -= take;
        }
    }
    if durable {
        target.sync_all()?;
    }
    target.set_modified(patch.header.old_mtime())?;
    if durable {
        target.sync_all()?;
    }
    Ok(())
}

/// One piece of a composed patch: where its bytes come from.
struct Piece {
    offset: u64,
    len: u64,
    from_older: bool,
    data_pos: u64,
}

/// Joins two patches into one. `older` restores version A from version B, and
/// `newer` restores B from C; the result restores A from C and applies to
/// whatever `newer` applied to.
pub fn compose(older: &Path, newer: &Path, out: &mut impl Write) -> io::Result<()> {
    compose_open(&mut File::open(older)?, &mut File::open(newer)?, out)
}

/// [`compose`] for patches that are already open.
pub fn compose_open(
    older_file: &mut File,
    newer_file: &mut File,
    out: &mut impl Write,
) -> io::Result<()> {
    let a = read_patch_open(older_file)?;
    let b = read_patch_open(newer_file)?;
    let mut pieces: Vec<Piece> = a
        .runs
        .iter()
        .map(|run| Piece {
            offset: run.offset,
            len: u64::from(run.len),
            from_older: true,
            data_pos: run.data_pos,
        })
        .collect();
    // The newer patch fills in what the older one leaves alone, up to the
    // length A needs.
    for run in &b.runs {
        let mut cur = run.offset;
        let end = (run.offset + u64::from(run.len)).min(a.header.old_size);
        let mut idx = a
            .runs
            .partition_point(|r| r.offset + u64::from(r.len) <= cur);
        while cur < end {
            let (stop, next) = match a.runs.get(idx) {
                Some(r) if r.offset < end => (r.offset.max(cur), r.offset + u64::from(r.len)),
                _ => (end, end),
            };
            if stop > cur {
                pieces.push(Piece {
                    offset: cur,
                    len: stop - cur,
                    from_older: false,
                    data_pos: run.data_pos + (cur - run.offset),
                });
            }
            cur = next.max(stop);
            idx += 1;
        }
    }
    pieces.sort_by_key(|p| p.offset);

    let header = Header {
        base_t: b.header.base_t,
        ..a.header
    };
    write_header(out, &header)?;
    let mut buf = Vec::new();
    for piece in &pieces {
        let file = if piece.from_older {
            &mut *older_file
        } else {
            &mut *newer_file
        };
        buf.resize(piece.len as usize, 0);
        file.seek(SeekFrom::Start(piece.data_pos))?;
        file.read_exact(&mut buf)?;
        write_run(out, piece.offset, &buf)?;
    }
    write_end(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bytes(len: usize, seed: u8) -> Vec<u8> {
        (0..len)
            .map(|i| (i as u8).wrapping_mul(31).wrapping_add(seed))
            .collect()
    }

    fn file_with(dir: &Path, name: &str, body: &[u8]) -> File {
        let path = dir.join(name);
        fs::write(&path, body).unwrap();
        fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(path)
            .unwrap()
    }

    /// Makes a patch that turns `new` back into `old`, with `base_t`, and returns its path.
    fn patch_for(
        dir: &Path,
        name: &str,
        old: &[u8],
        new: &[u8],
        base_t: i64,
    ) -> std::path::PathBuf {
        let mut old_file = file_with(dir, &format!("{name}.old"), old);
        let mut new_file = file_with(dir, &format!("{name}.new"), new);
        let mut out = Vec::new();
        let header = Header::new(
            old.len() as u64,
            UNIX_EPOCH + Duration::from_secs(1000),
            base_t,
        );
        let ranges = build(
            &mut old_file,
            old.len() as u64,
            &mut new_file,
            new.len() as u64,
            &header,
            &mut out,
        )
        .unwrap();
        assert!(ranges.is_some());
        let path = dir.join(name);
        fs::write(&path, out).unwrap();
        path
    }

    fn restore(dir: &Path, patch: &Path, from: &[u8]) -> Vec<u8> {
        let mut target = file_with(dir, "target", from);
        apply(patch, &mut target, false).unwrap();
        fs::read(dir.join("target")).unwrap()
    }

    #[test]
    fn a_patch_turns_the_new_file_back_into_the_old_one() {
        let dir = tempfile::tempdir().unwrap();
        let old = bytes(300_000, 1);
        let mut new = old.clone();
        new[5000] ^= 0xff;
        new[200_000] ^= 0xff;
        let patch = patch_for(dir.path(), "p", &old, &new, CURRENT);
        assert_eq!(restore(dir.path(), &patch, &new), old);
        // Only two blocks changed, so the patch is a few KiB, not the file.
        assert!(fs::metadata(&patch).unwrap().len() < 20_000);
    }

    #[test]
    fn a_grown_and_a_shrunk_file_both_come_back() {
        let dir = tempfile::tempdir().unwrap();
        let small = bytes(100_000, 2);
        let mut big = small.clone();
        big.extend(bytes(60_000, 9));
        big[10] ^= 1;
        // The file grew: the patch truncates.
        let grew = patch_for(dir.path(), "grew", &small, &big, CURRENT);
        assert_eq!(restore(dir.path(), &grew, &big), small);
        // The file shrank: the patch restores the tail.
        let mut shrunk = big.clone();
        shrunk.truncate(120_000);
        shrunk[5] ^= 1;
        let shrank = patch_for(dir.path(), "shrank", &big, &shrunk, CURRENT);
        assert_eq!(restore(dir.path(), &shrank, &shrunk), big);
    }

    #[test]
    fn a_mostly_changed_file_is_not_patched() {
        let dir = tempfile::tempdir().unwrap();
        let old = bytes(200_000, 3);
        let new = bytes(200_000, 4);
        let mut a = file_with(dir.path(), "a", &old);
        let mut b = file_with(dir.path(), "b", &new);
        let header = Header::new(200_000, UNIX_EPOCH, CURRENT);
        let got = build(&mut a, 200_000, &mut b, 200_000, &header, &mut Vec::new()).unwrap();
        assert!(got.is_none());
    }

    #[test]
    fn the_diff_reports_only_the_changed_ranges() {
        let dir = tempfile::tempdir().unwrap();
        let old = bytes(100_000, 5);
        let mut new = old.clone();
        new[4096] ^= 1;
        new[4096 + BLOCK] ^= 1;
        let mut a = file_with(dir.path(), "a", &old);
        let mut b = file_with(dir.path(), "b", &new);
        let header = Header::new(100_000, UNIX_EPOCH, CURRENT);
        let ranges = build(&mut a, 100_000, &mut b, 100_000, &header, &mut Vec::new())
            .unwrap()
            .unwrap();
        assert_eq!(ranges, vec![(4096, 2 * BLOCK as u64)]);
    }

    #[test]
    fn kind_tells_a_patch_from_a_plain_file() {
        let dir = tempfile::tempdir().unwrap();
        let old = bytes(50_000, 6);
        let mut new = old.clone();
        new[1] ^= 1;
        let patch = patch_for(dir.path(), "p", &old, &new, 77);
        match kind(&patch).unwrap() {
            Kind::Patch(h) => {
                assert_eq!(h.base_t, 77);
                assert_eq!(h.old_size, 50_000);
            }
            Kind::Full => panic!("a patch is not a full copy"),
        }
        fs::write(dir.path().join("plain"), b"hello").unwrap();
        assert_eq!(kind(&dir.path().join("plain")).unwrap(), Kind::Full);
        set_base(&patch, CURRENT).unwrap();
        assert!(matches!(kind(&patch).unwrap(), Kind::Patch(h) if h.base_t == CURRENT));
    }

    #[test]
    fn a_patch_cut_short_is_refused() {
        let dir = tempfile::tempdir().unwrap();
        let old = bytes(50_000, 6);
        let mut new = old.clone();
        new[1] ^= 1;
        let patch = patch_for(dir.path(), "p", &old, &new, CURRENT);
        let whole = fs::read(&patch).unwrap();
        fs::write(&patch, &whole[..whole.len() - 12]).unwrap();
        assert!(read_patch(&patch).is_err());
    }

    #[test]
    fn composing_two_patches_walks_two_versions_back() {
        let dir = tempfile::tempdir().unwrap();
        let v1 = bytes(120_000, 7);
        let mut v2 = v1.clone();
        v2[1000] ^= 1; // block 0
        v2[50_000] ^= 1;
        let mut v3 = v2.clone();
        v3[50_000] ^= 2; // block 12 again
        v3[90_000] ^= 1;
        v3.extend(bytes(9_000, 8));
        let older = patch_for(dir.path(), "v1-from-v2", &v1, &v2, 200);
        let newer = patch_for(dir.path(), "v2-from-v3", &v2, &v3, CURRENT);
        let mut out = Vec::new();
        compose(&older, &newer, &mut out).unwrap();
        let both = dir.path().join("v1-from-v3");
        fs::write(&both, &out).unwrap();
        assert!(matches!(kind(&both).unwrap(), Kind::Patch(h) if h.base_t == CURRENT));
        assert_eq!(restore(dir.path(), &both, &v3), v1);
    }

    #[test]
    fn a_patch_with_an_overflowing_run_offset_is_refused_not_panicked() {
        let dir = tempfile::tempdir().unwrap();
        let mut body = Vec::new();
        write_header(&mut body, &Header::new(10, UNIX_EPOCH, CURRENT)).unwrap();
        body.extend_from_slice(&u64::MAX.to_le_bytes());
        body.extend_from_slice(&16u32.to_le_bytes());
        body.extend_from_slice(&[0u8; 16]);
        write_end(&mut body).unwrap();
        let path = dir.path().join("bad");
        fs::write(&path, &body).unwrap();
        assert!(read_patch(&path).is_err());
    }
}
