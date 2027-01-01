//! The face detector and embedder worker behind People in Photos.
//!
//! lunad is a static binary and can't load ONNX Runtime, so face detection and
//! embedding run in the `luna-face` worker (`os/face/`), sandboxed as `nobody`
//! with a memory cap and spoken to over pipes. lunad decodes and resizes the
//! photo in Rust and sends an oriented RGB8 image; the worker answers with
//! normalised face boxes, confidence scores and embeddings.
//!
//! The worker and both models ship in the Luna OS image and models pack. When
//! either is missing, [`installed`] is false and people scanning stays off.

#[cfg(not(unix))]
use std::io::Write;
use std::io::{self, Read};
use std::path::PathBuf;
use std::process::{Child, ChildStderr, Stdio};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use crate::photos::faces::{DetectedFace, MIN_FACE_PX};
use crate::sandbox::{self, SandboxIo};

/// Model folder under `<pack root>/models/`.
pub const MODEL_DIR: &str = "face";
const DETECTOR_MODEL: &str = "detector.onnx";
const EMBEDDER_MODEL: &str = "embedder.onnx";

/// Hard cap on faces accepted from one worker response.
const MAX_WORKER_FACES: u32 = 64;
/// Embedding dimensions accepted from the worker.
const MIN_EMBEDDING_DIM: u32 = 1;
const MAX_EMBEDDING_DIM: u32 = 2048;

/// Memory cap for one worker (address space; ONNX Runtime reserves its
/// library and stacks on top of the models' resident size). Sized to fit a
/// 1 GB box.
const WORKER_MEMORY: u64 = 768 * 1024 * 1024;
/// Free memory needed before starting the worker on a 1 GB box. 512 MB boxes
/// defer scanning at `memory_supports_scan()` before reaching this check.
const START_FREE_BYTES: u64 = 256 * 1024 * 1024;
const START_TIMEOUT: Duration = Duration::from_secs(60);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
/// After this many failures in a row, people scanning rests for a while.
const MAX_FAILURES: u32 = 3;
const REST: Duration = Duration::from_secs(30 * 60);
/// How long an idle worker stays up.
const IDLE: Duration = Duration::from_secs(60);
/// Keep the tail of a worker's stderr so a failed start or request carries the
/// actual reason instead of collapsing every failure to "the worker failed".
const STDERR_TAIL_BYTES: usize = 4096;

pub fn model_dir() -> PathBuf {
    crate::packs::models_dir().join(MODEL_DIR)
}

/// The worker program: `LUNA_FACE_BIN`, else `/usr/local/bin/luna-face`,
/// else `luna-face` on PATH.
fn worker_bin() -> Option<PathBuf> {
    if let Some(p) = std::env::var_os("LUNA_FACE_BIN") {
        let p = PathBuf::from(p);
        return p.is_file().then_some(p);
    }
    let fixed = PathBuf::from("/usr/local/bin/luna-face");
    if fixed.is_file() {
        return Some(fixed);
    }
    sandbox::which("luna-face")
}

/// Is everything people scanning needs installed: the worker program and both
/// model files (`detector.onnx`, `embedder.onnx`)?
pub fn installed() -> bool {
    let dir = model_dir();
    worker_bin().is_some()
        && dir.join(DETECTOR_MODEL).is_file()
        && dir.join(EMBEDDER_MODEL).is_file()
}

/// Why a face-detection request did not produce a result.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Unavailable {
    /// The worker binary or one of the model files is missing.
    NotInstalled,
    /// The box is short on free memory for the worker.
    LowMemory,
    /// Repeated worker failures paused scanning for a while.
    Resting,
    /// The caller passed something other than a valid RGB8 image.
    InvalidInput(String),
    /// The worker failed to start, crashed, timed out or misbehaved.
    Failed(String),
}

impl std::fmt::Display for Unavailable {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::NotInstalled => write!(f, "the face worker is not installed"),
            Self::LowMemory => write!(f, "not enough free memory for the face worker"),
            Self::Resting => write!(f, "the face worker is resting after repeated failures"),
            Self::InvalidInput(msg) => write!(f, "invalid face input: {msg}"),
            Self::Failed(msg) => write!(f, "the face worker failed: {msg}"),
        }
    }
}

impl std::error::Error for Unavailable {}

/// Keep the tail of a worker's stderr for diagnostics.
struct StderrCapture {
    tail: Arc<Mutex<Vec<u8>>>,
    reader: Option<JoinHandle<()>>,
}

impl StderrCapture {
    fn spawn(stderr: ChildStderr) -> Self {
        let tail = Arc::new(Mutex::new(Vec::new()));
        let read_tail = tail.clone();
        let reader = std::thread::Builder::new()
            .name("luna-face-stderr".into())
            .spawn(move || {
                let mut stderr = stderr;
                let mut chunk = [0u8; 512];
                loop {
                    match stderr.read(&mut chunk) {
                        Ok(0) | Err(_) => break,
                        Ok(n) => {
                            let mut guard = read_tail.lock().unwrap_or_else(|e| e.into_inner());
                            guard.extend_from_slice(&chunk[..n]);
                            if guard.len() > STDERR_TAIL_BYTES {
                                let cut = guard.len() - STDERR_TAIL_BYTES;
                                guard.drain(..cut);
                            }
                        }
                    }
                }
            })
            .ok();
        Self { tail, reader }
    }

    fn text(&self) -> String {
        String::from_utf8_lossy(&self.tail.lock().unwrap_or_else(|e| e.into_inner()))
            .trim()
            .to_string()
    }

    fn finish(&mut self) -> String {
        if let Some(reader) = self.reader.take() {
            let _ = reader.join();
        }
        self.text()
    }
}

struct Running {
    child: Child,
    // Keeps the sandbox's file descriptor open for the child's lifetime.
    _io: SandboxIo,
    stderr: StderrCapture,
    last_used: Instant,
}

fn worker_error(base: impl Into<String>, stderr: String) -> Unavailable {
    let base = base.into();
    if stderr.is_empty() {
        Unavailable::Failed(base)
    } else {
        Unavailable::Failed(format!("{base}: {stderr}"))
    }
}

#[derive(Default)]
struct State {
    running: Option<Running>,
    failures: u32,
    resting_until: Option<Instant>,
    last_error: Option<String>,
}

struct Worker {
    state: Mutex<State>,
}

/// The reaper thread, unparked when a worker starts.
static REAPER: OnceLock<std::thread::Thread> = OnceLock::new();

fn workers() -> &'static Worker {
    static WORKER: OnceLock<Worker> = OnceLock::new();
    WORKER.get_or_init(|| {
        let reaper = std::thread::Builder::new()
            .name("luna-face-reaper".into())
            .spawn(|| {
                loop {
                    let w = workers();
                    // No worker to stop: sleep until one starts.
                    if !w.is_running() {
                        std::thread::park();
                        continue;
                    }
                    std::thread::sleep(Duration::from_secs(15));
                    w.reap();
                }
            });
        if let Ok(handle) = reaper {
            let _ = REAPER.set(handle.thread().clone());
        }
        Worker {
            state: Mutex::new(State::default()),
        }
    })
}

impl Worker {
    fn request(&self, payload: &[u8]) -> Result<Vec<DetectedFace>, Unavailable> {
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(until) = st.resting_until {
            if Instant::now() < until {
                return Err(Unavailable::Resting);
            }
            st.resting_until = None;
            st.failures = 0;
        }
        if st.running.is_none() {
            match start() {
                Ok(r) => {
                    st.running = Some(r);
                    // The reaper sleeps while no worker runs.
                    if let Some(reaper) = REAPER.get() {
                        reaper.unpark();
                    }
                }
                Err(e) => return Err(self.failed(&mut st, e)),
            }
        }
        let Some(run) = st.running.as_mut() else {
            return Err(Unavailable::Failed("the face worker did not start".into()));
        };
        run.last_used = Instant::now();
        match exchange(&mut run.child, payload) {
            Ok(faces) => {
                st.failures = 0;
                st.last_error = None;
                Ok(faces)
            }
            Err(e) => {
                let base = e.to_string();
                if let Some(mut r) = st.running.take() {
                    let _ = r.child.kill();
                    let _ = r.child.wait();
                    let tail = r.stderr.finish();
                    return Err(self.failed(&mut st, worker_error(base, tail)));
                }
                Err(self.failed(&mut st, worker_error(base, String::new())))
            }
        }
    }

    fn failed(&self, st: &mut State, why: Unavailable) -> Unavailable {
        if let Unavailable::Failed(msg) = &why {
            st.failures = st.failures.saturating_add(1);
            st.last_error = Some(msg.clone());
            tracing::warn!(error = %msg, "face worker failed");
            if st.failures >= MAX_FAILURES {
                st.resting_until = Some(Instant::now() + REST);
            }
        }
        why
    }

    fn is_running(&self) -> bool {
        self.state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .running
            .is_some()
    }

    /// Stop the worker if it has been idle long enough, or as soon as people
    /// scanning is turned off.
    fn reap(&self) {
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let disabled = !crate::photos::faces::runtime_enabled();
        let idle = st
            .running
            .as_ref()
            .is_some_and(|r| r.last_used.elapsed() >= IDLE);
        if (disabled || idle)
            && let Some(mut r) = st.running.take()
        {
            drop(r.child.stdin.take());
            let _ = r.child.wait();
            let _ = r.stderr.finish();
        }
    }

    /// The last failure, for diagnostics.
    fn status(&self) -> (bool, Option<String>) {
        let st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let resting = st.resting_until.is_some_and(|u| Instant::now() < u);
        (resting, st.last_error.clone())
    }
}

fn start() -> Result<Running, Unavailable> {
    let bin = worker_bin().ok_or(Unavailable::NotInstalled)?;
    start_with(bin, model_dir())
}

fn start_with(bin: PathBuf, dir: PathBuf) -> Result<Running, Unavailable> {
    if !dir.join(DETECTOR_MODEL).is_file() || !dir.join(EMBEDDER_MODEL).is_file() {
        return Err(Unavailable::NotInstalled);
    }
    if crate::budget::meminfo().available_bytes < START_FREE_BYTES {
        return Err(Unavailable::LowMemory);
    }
    let fail = |e: io::Error| Unavailable::Failed(e.to_string());
    let mut io = SandboxIo::new().map_err(fail)?;
    io.limit_memory(crate::budget::child_memory_limit(WORKER_MEMORY));
    let mut cmd = std::process::Command::new(bin);
    cmd.arg(&dir).stderr(Stdio::piped());
    let mut child = sandbox::spawn_piped(&mut cmd, &io).map_err(fail)?;
    let mut stderr = child
        .stderr
        .take()
        .map(StderrCapture::spawn)
        .unwrap_or_else(|| StderrCapture {
            tail: Arc::new(Mutex::new(Vec::new())),
            reader: None,
        });
    let mut ready = [0u8; 1];
    let deadline = Instant::now() + START_TIMEOUT;
    let ok = read_exact_deadline(&mut child, &mut ready, deadline).is_ok() && ready[0] == b'R';
    if !ok {
        let _ = child.kill();
        let _ = child.wait();
        let tail = stderr.finish();
        return Err(worker_error("the worker did not start", tail));
    }
    Ok(Running {
        child,
        _io: io,
        stderr,
        last_used: Instant::now(),
    })
}

/// Detect and embed faces in one oriented RGB8 image. The caller has already
/// decoded and resized it (longest side at most `FACE_INPUT_MAX`).
pub fn detect_and_embed(
    rgb: &[u8],
    width: u32,
    height: u32,
) -> Result<Vec<DetectedFace>, Unavailable> {
    if width == 0 || height == 0 {
        return Err(Unavailable::InvalidInput("image has no pixels".into()));
    }
    let expected = (width as u64)
        .checked_mul(height as u64)
        .and_then(|n| n.checked_mul(3))
        .ok_or_else(|| Unavailable::InvalidInput("image is too large".into()))?;
    if expected != rgb.len() as u64 {
        return Err(Unavailable::InvalidInput(format!(
            "expected {expected} RGB bytes for {width}x{height}, got {}",
            rgb.len()
        )));
    }
    let mut payload = Vec::with_capacity(8 + rgb.len());
    payload.extend_from_slice(&width.to_le_bytes());
    payload.extend_from_slice(&height.to_le_bytes());
    payload.extend_from_slice(rgb);
    let faces = workers().request(&payload)?;
    let min_w = MIN_FACE_PX / width as f32;
    let min_h = MIN_FACE_PX / height as f32;
    Ok(faces
        .into_iter()
        .filter(|face| face.x2 - face.x1 >= min_w && face.y2 - face.y1 >= min_h)
        .collect())
}

fn exchange(child: &mut Child, payload: &[u8]) -> io::Result<Vec<DetectedFace>> {
    let deadline = Instant::now() + REQUEST_TIMEOUT;
    write_all_deadline(child, payload, deadline)?;
    let mut count_raw = [0u8; 4];
    read_exact_deadline(child, &mut count_raw, deadline)?;
    let count = u32::from_le_bytes(count_raw);
    if count > MAX_WORKER_FACES {
        return Err(invalid_response(format!(
            "worker reported {count} faces (max {MAX_WORKER_FACES})"
        )));
    }
    let mut faces = Vec::with_capacity(count as usize);
    for _ in 0..count {
        let mut box_raw = [0u8; 20];
        read_exact_deadline(child, &mut box_raw, deadline)?;
        let x1 = le_f32(&box_raw[0..4]);
        let y1 = le_f32(&box_raw[4..8]);
        let x2 = le_f32(&box_raw[8..12]);
        let y2 = le_f32(&box_raw[12..16]);
        let score = le_f32(&box_raw[16..20]);
        if ![x1, y1, x2, y2, score].iter().all(|v| v.is_finite()) {
            return Err(invalid_response(
                "worker returned a non-finite face box or score",
            ));
        }
        if x1 < 0.0 || y1 < 0.0 || x2 > 1.0 || y2 > 1.0 || x2 <= x1 || y2 <= y1 {
            return Err(invalid_response(
                "worker returned a face box outside the image",
            ));
        }
        if !(0.0..=1.0).contains(&score) {
            return Err(invalid_response(
                "worker returned a face score outside 0..=1",
            ));
        }
        let mut dim_raw = [0u8; 4];
        read_exact_deadline(child, &mut dim_raw, deadline)?;
        let dim = u32::from_le_bytes(dim_raw);
        if !(MIN_EMBEDDING_DIM..=MAX_EMBEDDING_DIM).contains(&dim) {
            return Err(invalid_response(format!(
                "worker reported embedding size {dim} (allowed 1..={MAX_EMBEDDING_DIM})"
            )));
        }
        let mut emb_raw = vec![0u8; dim as usize * 4];
        read_exact_deadline(child, &mut emb_raw, deadline)?;
        let embedding: Vec<f32> = emb_raw.chunks_exact(4).map(le_f32).collect();
        if !embedding.iter().all(|v| v.is_finite()) {
            return Err(invalid_response(
                "worker returned a non-finite embedding value",
            ));
        }
        faces.push(DetectedFace {
            x1,
            y1,
            x2,
            y2,
            score,
            embedding,
        });
    }
    Ok(faces)
}

fn le_f32(bytes: &[u8]) -> f32 {
    f32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]])
}

fn timeout_error() -> io::Error {
    io::Error::new(io::ErrorKind::TimedOut, "face worker timed out")
}

fn invalid_response(msg: impl Into<String>) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, msg.into())
}

/// Write all of `data` to the worker's stdin, failing at `deadline` if the
/// worker stops reading. Chunks stay within one page so a stuck child cannot
/// hold a blocking write past the deadline.
fn write_all_deadline(child: &mut Child, mut data: &[u8], deadline: Instant) -> io::Result<()> {
    let stdin = child
        .stdin
        .as_mut()
        .ok_or_else(|| io::Error::other("no stdin"))?;
    #[cfg(unix)]
    {
        use std::os::fd::AsRawFd;
        let fd = stdin.as_raw_fd();
        while !data.is_empty() {
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return Err(timeout_error());
            }
            let mut pfd = libc::pollfd {
                fd,
                events: libc::POLLOUT,
                revents: 0,
            };
            let ms = left.as_millis().min(i32::MAX as u128) as i32;
            let r = unsafe { libc::poll(&mut pfd, 1, ms) };
            if r < 0 {
                let e = io::Error::last_os_error();
                if e.kind() == io::ErrorKind::Interrupted {
                    continue;
                }
                return Err(e);
            }
            if r == 0 {
                return Err(timeout_error());
            }
            let n = data.len().min(4096);
            let written = unsafe { libc::write(fd, data.as_ptr().cast(), n) };
            if written < 0 {
                let e = io::Error::last_os_error();
                if e.kind() == io::ErrorKind::Interrupted || e.kind() == io::ErrorKind::WouldBlock {
                    continue;
                }
                return Err(e);
            }
            if written == 0 {
                return Err(io::Error::new(
                    io::ErrorKind::WriteZero,
                    "worker stopped reading input",
                ));
            }
            data = &data[written as usize..];
        }
        Ok(())
    }
    #[cfg(not(unix))]
    {
        let _ = deadline;
        stdin.write_all(data)?;
        stdin.flush()
    }
}

/// Fill `buf` from the worker's stdout, giving up at `deadline`.
fn read_exact_deadline(child: &mut Child, buf: &mut [u8], deadline: Instant) -> io::Result<()> {
    let out = child
        .stdout
        .as_mut()
        .ok_or_else(|| io::Error::other("no stdout"))?;
    #[cfg(not(unix))]
    let _ = deadline;
    let mut got = 0;
    while got < buf.len() {
        #[cfg(unix)]
        {
            use std::os::fd::AsRawFd;
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return Err(timeout_error());
            }
            let mut pfd = libc::pollfd {
                fd: out.as_raw_fd(),
                events: libc::POLLIN,
                revents: 0,
            };
            let ms = left.as_millis().min(i32::MAX as u128) as i32;
            let r = unsafe { libc::poll(&mut pfd, 1, ms) };
            if r < 0 {
                let e = io::Error::last_os_error();
                if e.kind() == io::ErrorKind::Interrupted {
                    continue;
                }
                return Err(e);
            }
            if r == 0 {
                return Err(timeout_error());
            }
        }
        let n = out.read(&mut buf[got..])?;
        if n == 0 {
            return Err(io::Error::new(
                io::ErrorKind::UnexpectedEof,
                "worker stopped",
            ));
        }
        got += n;
    }
    Ok(())
}

/// Why people scanning is off right now, or `None` when it can run.
pub fn off_reason() -> Option<&'static str> {
    if !crate::photos::faces::memory_supports_scan() {
        return Some("low_memory");
    }
    if !installed() {
        return Some("not_installed");
    }
    if workers().status().0 {
        return Some("failing");
    }
    None
}

/// The last worker failure, for diagnostics.
pub fn last_error() -> Option<String> {
    workers().status().1
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::{Command, Stdio};

    fn response_bytes(faces: &[(f32, f32, f32, f32, f32, &[f32])]) -> Vec<u8> {
        let mut out = Vec::new();
        out.extend_from_slice(&(faces.len() as u32).to_le_bytes());
        for (x1, y1, x2, y2, score, embedding) in faces {
            for v in [x1, y1, x2, y2, score] {
                out.extend_from_slice(&v.to_le_bytes());
            }
            out.extend_from_slice(&(embedding.len() as u32).to_le_bytes());
            for v in *embedding {
                out.extend_from_slice(&v.to_le_bytes());
            }
        }
        out
    }

    fn response_child(bytes: &[u8]) -> (tempfile::TempDir, Child) {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("response.bin");
        std::fs::write(&path, bytes).unwrap();
        let child = Command::new("/bin/sh")
            .args(["-c", "exec cat \"$1\"", "sh"])
            .arg(&path)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        (dir, child)
    }

    #[test]
    fn worker_error_carries_the_captured_stderr() {
        assert_eq!(
            worker_error("worker did not start", "model missing".into()),
            Unavailable::Failed("worker did not start: model missing".into())
        );
        assert_eq!(
            worker_error("worker did not start", String::new()),
            Unavailable::Failed("worker did not start".into())
        );
    }

    #[test]
    fn exchange_reads_faces_and_embeddings_in_order() {
        let (_dir, mut child) = response_child(&response_bytes(&[
            (0.1, 0.2, 0.3, 0.4, 0.5, &[0.25, -0.5, 1.0]),
            (0.0, 0.0, 1.0, 1.0, 0.9, &[1.0; 4]),
        ]));
        let faces = exchange(&mut child, &[]).unwrap();
        assert_eq!(faces.len(), 2);
        assert_eq!(
            (
                faces[0].x1,
                faces[0].y1,
                faces[0].x2,
                faces[0].y2,
                faces[0].score
            ),
            (0.1, 0.2, 0.3, 0.4, 0.5)
        );
        assert_eq!(faces[0].embedding, vec![0.25, -0.5, 1.0]);
        assert_eq!(faces[1].embedding, vec![1.0; 4]);
        let _ = child.wait();
    }

    #[test]
    fn exchange_rejects_malformed_worker_answers() {
        for (label, bytes) in [
            (
                "too many faces",
                (MAX_WORKER_FACES + 1).to_le_bytes().to_vec(),
            ),
            (
                "non-finite box",
                response_bytes(&[(f32::NAN, 0.1, 0.2, 0.3, 0.9, &[1.0])]),
            ),
            (
                "box outside image",
                response_bytes(&[(-0.1, 0.1, 0.2, 0.3, 0.9, &[1.0])]),
            ),
            (
                "score outside range",
                response_bytes(&[(0.1, 0.1, 0.2, 0.2, 1.5, &[1.0])]),
            ),
            (
                "dimension zero",
                response_bytes(&[(0.1, 0.1, 0.2, 0.2, 0.9, &[])]),
            ),
            (
                "dimension too large",
                response_bytes(&[(0.1, 0.1, 0.2, 0.2, 0.9, &vec![0.0; 2049])]),
            ),
            (
                "non-finite embedding",
                response_bytes(&[(0.1, 0.1, 0.2, 0.2, 0.9, &[f32::INFINITY])]),
            ),
            (
                "truncated answer",
                response_bytes(&[(0.1, 0.1, 0.2, 0.2, 0.9, &[1.0, 2.0])])
                    .into_iter()
                    .take(24)
                    .collect(),
            ),
        ] {
            let (_dir, mut child) = response_child(&bytes);
            let err = exchange(&mut child, &[]).unwrap_err();
            assert!(
                matches!(
                    err.kind(),
                    io::ErrorKind::InvalidData | io::ErrorKind::UnexpectedEof
                ),
                "{label}: {err}"
            );
            let _ = child.kill();
            let _ = child.wait();
        }
    }

    #[test]
    fn detect_and_embed_validates_its_input_before_starting_a_worker() {
        assert!(matches!(
            detect_and_embed(&[], 0, 0),
            Err(Unavailable::InvalidInput(_))
        ));
        assert!(matches!(
            detect_and_embed(&[0u8; 4], 2, 2),
            Err(Unavailable::InvalidInput(_))
        ));
    }

    #[test]
    fn start_with_waits_for_ready_and_exchanges_one_request() {
        let dir = tempfile::tempdir().unwrap();
        let models = dir.path().join("models").join("face");
        std::fs::create_dir_all(&models).unwrap();
        std::fs::write(models.join("detector.onnx"), b"x").unwrap();
        std::fs::write(models.join("embedder.onnx"), b"x").unwrap();
        let response = dir.path().join("response.bin");
        std::fs::write(
            &response,
            response_bytes(&[(0.1, 0.1, 0.5, 0.5, 0.9, &[0.5, 0.25])]),
        )
        .unwrap();
        let script = dir.path().join("stub-luna-face.sh");
        // One 64x64 RGB request is 8 + 64*64*3 = 12296 bytes.
        std::fs::write(
            &script,
            format!(
                "#!/bin/sh\nprintf R\nhead -c 12296 >/dev/null\ncat '{}'\n",
                response.display()
            ),
        )
        .unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        let mut running = start_with(script, models).unwrap();
        let mut payload = Vec::new();
        payload.extend_from_slice(&64u32.to_le_bytes());
        payload.extend_from_slice(&64u32.to_le_bytes());
        payload.extend_from_slice(&vec![0u8; 64 * 64 * 3]);
        let faces = exchange(&mut running.child, &payload).unwrap();
        let _ = running.child.kill();
        let _ = running.child.wait();
        assert_eq!(faces.len(), 1);
        assert_eq!(faces[0].embedding, vec![0.5, 0.25]);
        assert!((faces[0].x2 - 0.5).abs() < f32::EPSILON);
    }

    #[test]
    fn start_with_reports_a_missing_ready_byte() {
        let dir = tempfile::tempdir().unwrap();
        let models = dir.path().join("models").join("face");
        std::fs::create_dir_all(&models).unwrap();
        std::fs::write(models.join("detector.onnx"), b"x").unwrap();
        std::fs::write(models.join("embedder.onnx"), b"x").unwrap();
        let script = dir.path().join("bad-luna-face.sh");
        std::fs::write(&script, "#!/bin/sh\necho bad >&2\nexit 1\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        let err = match start_with(script, models) {
            Ok(_) => panic!("worker without a ready byte must fail to start"),
            Err(err) => err,
        };
        assert!(
            matches!(err, Unavailable::Failed(_)) && err.to_string().contains("bad"),
            "{err}"
        );
    }
}
