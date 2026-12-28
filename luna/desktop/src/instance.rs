//! Single-instance guard.
//!
//! Luna Desktop keeps running when its window is closed (it lives in the
//! tray / autostart), so launching it again must wake the existing process —
//! never start a second one. Two instances would race over the same ledgers
//! and jobs.
//!
//! The guard is an exclusive file lock (`luna-desktop.lock`) in the data dir
//! plus a loopback TCP listener. The first process to take the lock is the
//! primary; it writes its listener port to `luna-desktop.port` and answers a
//! one-word "show" request by presenting its window. Later launches read the
//! port, send "show", and exit quietly. If the primary died holding nothing
//! (the OS releases the lock), the next launch simply becomes the primary.

use std::io::{ErrorKind, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::Path;
use std::sync::mpsc::Sender;
use std::time::Duration;

use crate::session;

/// Largest accepted wake-up message. A pairing URI fits many times over;
/// anything longer is refused rather than truncated.
const MAX_INSTANCE_MESSAGE: usize = 8 * 1024;
const INSTANCE_READ_TIMEOUT: Duration = Duration::from_millis(500);

/// Raised on the primary when another launch asks for the window or hands
/// over a `luna://pair` code.
pub enum InstanceEvent {
    Show,
    Pair(String),
}

pub struct Instance {
    /// Held for the process lifetime; the OS releases it on exit/crash.
    _lock: std::fs::File,
    /// `luna-desktop.port` — removed on clean exit so a later launch never
    /// reads a stale port. Crashes leave it behind; `signal_existing`
    /// already tolerates that (connect fails -> retries -> exits).
    port_path: Option<std::path::PathBuf>,
}

impl Drop for Instance {
    fn drop(&mut self) {
        if let Some(path) = self.port_path.take() {
            let _ = std::fs::remove_file(path);
        }
    }
}

/// Try to become the single running instance.
///
/// `Ok(instance)`: this process is the primary; a background thread is
/// listening and forwards `InstanceEvent` on `events`. `Err(())`: a primary
/// already exists (we told it to show its window and, when given, handed over
/// a pairing URI) or the guard could not be established; the caller should
/// exit rather than run a duplicate.
pub fn claim(events: Sender<InstanceEvent>, pairing_uri: Option<&str>) -> Result<Instance, ()> {
    let dir = session::data_dir();
    if std::fs::create_dir_all(&dir).is_err() {
        // No data dir means no ledgers either — still refuse to double-run
        // unmanaged: exit quietly.
        return Err(());
    }
    let lock_path = dir.join("luna-desktop.lock");
    let Ok(lock) = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(&lock_path)
    else {
        return Err(());
    };

    match lock.try_lock() {
        Ok(()) => {}
        Err(_) => {
            signal_existing(&dir, pairing_uri);
            return Err(());
        }
    }

    let Ok(listener) = TcpListener::bind("127.0.0.1:0") else {
        // No loopback listener — keep the lock (still single instance) and run
        // without the wake-up channel rather than doubling up.
        return Ok(Instance {
            _lock: lock,
            port_path: None,
        });
    };
    let port_path = dir.join("luna-desktop.port");
    if let Ok(addr) = listener.local_addr() {
        write_port_file(&port_path, addr.port());
    }
    std::thread::spawn(move || {
        for conn in listener.incoming().flatten() {
            let mut conn = conn;
            let Some(msg) = read_message(&mut conn) else {
                continue;
            };
            if let Some(uri) = msg.strip_prefix("pair ") {
                let _ = events.send(InstanceEvent::Pair(uri.to_string()));
            } else if msg.starts_with("show") {
                let _ = events.send(InstanceEvent::Show);
            }
        }
    });
    Ok(Instance {
        _lock: lock,
        port_path: Some(port_path),
    })
}

/// The port file tells later launches where the primary listens — no reason
/// for it to be world-readable; write it 0600 like the session file.
fn write_port_file(path: &Path, port: u16) {
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let Ok(mut file) = opts.open(path) else {
        return;
    };
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = file.set_permissions(std::fs::Permissions::from_mode(0o600));
    }
    let _ = file.write_all(port.to_string().as_bytes());
}

/// Read one wake-up message until a newline delimiter, EOF, or the short read
/// timeout. A message that grows past the bound or stalls mid-write is
/// ignored instead of acted on truncated.
fn read_message(conn: &mut TcpStream) -> Option<String> {
    let _ = conn.set_read_timeout(Some(INSTANCE_READ_TIMEOUT));
    let mut buf = Vec::with_capacity(64);
    let mut chunk = [0u8; 512];
    loop {
        match conn.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => {
                buf.extend_from_slice(&chunk[..n]);
                if buf.len() > MAX_INSTANCE_MESSAGE {
                    return None;
                }
                if buf.iter().any(|&b| b == b'\n' || b == b'\r') {
                    break;
                }
            }
            Err(e) if e.kind() == ErrorKind::Interrupted => continue,
            Err(_) => return None,
        }
    }
    if buf.is_empty() {
        return None;
    }
    let end = buf
        .iter()
        .position(|&b| b == b'\n' || b == b'\r')
        .unwrap_or(buf.len());
    let msg = std::str::from_utf8(&buf[..end]).ok()?.trim();
    if msg.is_empty() {
        None
    } else {
        Some(msg.to_string())
    }
}

/// Ask the existing primary to show its window (and hand over a pairing URI
/// when this launch carried one). Best-effort: the port file may be stale or
/// briefly unwritten during startup, so retry a few times.
fn signal_existing(dir: &Path, pairing_uri: Option<&str>) {
    let port_path = dir.join("luna-desktop.port");
    let message = match pairing_uri {
        Some(uri) => format!("pair {uri}\n"),
        None => "show\n".to_string(),
    };
    for _ in 0..10 {
        let Ok(text) = std::fs::read_to_string(&port_path) else {
            std::thread::sleep(Duration::from_millis(100));
            continue;
        };
        let Ok(port) = text.trim().parse::<u16>() else {
            return;
        };
        if let Ok(mut conn) = TcpStream::connect(("127.0.0.1", port))
            && conn.write_all(message.as_bytes()).is_ok()
        {
            return;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc::channel;

    #[test]
    fn second_claim_signals_primary_and_exits() {
        let _g = crate::session::test_env::lock();
        let dir = tempfile::tempdir().unwrap();
        unsafe { std::env::set_var("LUNA_DESKTOP_DATA", dir.path()) };

        let (tx, rx) = channel();
        let primary = claim(tx, None).expect("first claim is primary");
        assert!(dir.path().join("luna-desktop.port").exists());

        // A second claim must fail and wake the primary.
        assert!(claim(channel().0, None).is_err());
        let ev = rx
            .recv_timeout(Duration::from_secs(5))
            .expect("primary got the show request");
        assert!(matches!(ev, InstanceEvent::Show));

        // A pairing launch hands its URI to the primary.
        assert!(claim(channel().0, Some("luna://pair?url=http://x&token=c")).is_err());
        let ev = rx
            .recv_timeout(Duration::from_secs(5))
            .expect("primary got the pairing URI");
        match ev {
            InstanceEvent::Pair(uri) => {
                assert_eq!(uri, "luna://pair?url=http://x&token=c");
            }
            InstanceEvent::Show => panic!("expected a pairing URI"),
        }

        // After the primary exits the lock is free again.
        drop(primary);
        let (tx2, _rx2) = channel();
        assert!(claim(tx2, None).is_ok());
        unsafe { std::env::remove_var("LUNA_DESKTOP_DATA") };
    }

    #[test]
    fn pairing_uri_written_in_two_chunks_is_delivered_whole() {
        let _g = crate::session::test_env::lock();
        let dir = tempfile::tempdir().unwrap();
        unsafe { std::env::set_var("LUNA_DESKTOP_DATA", dir.path()) };

        let (tx, rx) = channel();
        let primary = claim(tx, None).expect("first claim is primary");
        let port: u16 = std::fs::read_to_string(dir.path().join("luna-desktop.port"))
            .unwrap()
            .trim()
            .parse()
            .unwrap();
        let mut conn = TcpStream::connect(("127.0.0.1", port)).unwrap();
        conn.write_all(b"pair luna://pair?url=http://x").unwrap();
        conn.flush().unwrap();
        std::thread::sleep(Duration::from_millis(50));
        conn.write_all(b"&token=two-part\n").unwrap();
        conn.flush().unwrap();
        drop(conn);

        let ev = rx
            .recv_timeout(Duration::from_secs(5))
            .expect("primary got the split pairing URI");
        match ev {
            InstanceEvent::Pair(uri) => {
                assert_eq!(uri, "luna://pair?url=http://x&token=two-part");
            }
            InstanceEvent::Show => panic!("expected a pairing URI"),
        }

        drop(primary);
        unsafe { std::env::remove_var("LUNA_DESKTOP_DATA") };
    }

    #[test]
    fn oversize_message_is_rejected_and_the_primary_keeps_listening() {
        let _g = crate::session::test_env::lock();
        let dir = tempfile::tempdir().unwrap();
        unsafe { std::env::set_var("LUNA_DESKTOP_DATA", dir.path()) };

        let (tx, rx) = channel();
        let primary = claim(tx, None).expect("first claim is primary");
        let port: u16 = std::fs::read_to_string(dir.path().join("luna-desktop.port"))
            .unwrap()
            .trim()
            .parse()
            .unwrap();

        let mut huge = TcpStream::connect(("127.0.0.1", port)).unwrap();
        huge.write_all(&vec![b'x'; MAX_INSTANCE_MESSAGE + 1])
            .unwrap();
        huge.flush().unwrap();
        drop(huge);
        assert!(rx.recv_timeout(Duration::from_millis(300)).is_err());

        let mut show = TcpStream::connect(("127.0.0.1", port)).unwrap();
        show.write_all(b"show\n").unwrap();
        show.flush().unwrap();
        let ev = rx
            .recv_timeout(Duration::from_secs(5))
            .expect("primary still answers after an oversize message");
        assert!(matches!(ev, InstanceEvent::Show));

        drop(primary);
        unsafe { std::env::remove_var("LUNA_DESKTOP_DATA") };
    }
}
