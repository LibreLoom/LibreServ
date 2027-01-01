//! Concurrent WebDAV PUT/DELETE rounds over the same drive path: a surviving
//! file must be one complete request body, never a mixture or partial write,
//! and no temporary entries may be left in the target folder.

use lunad_tear_host::{LunaHost, Method, Request};
use serde_json::Value;
use tear_host::{Choice, Failure, Hosts, Sent, Test, TestInfo, World};

use super::common::{DRIVE, HOST, expect_body_str, expect_status_in};

const TARGET: &str = "race/target.bin";
const OTHER: &str = "race/other.bin";
const BASE: &str = "race/base.txt";

fn body_a() -> Vec<u8> {
    vec![b'A'; 2048]
}
fn body_b() -> Vec<u8> {
    vec![b'B'; 1500]
}
fn body_c() -> Vec<u8> {
    vec![b'C'; 1024]
}

fn put(path: &str, bytes: Vec<u8>) -> Request {
    Request::new(Method::Put, format!("/dav/{DRIVE}/{path}"))
        .as_client("admin")
        .bytes(bytes)
}

fn get(path: &str) -> Request {
    Request::get(format!("/dav/{DRIVE}/{path}")).as_client("admin")
}

fn delete(path: &str) -> Request {
    Request::delete(format!("/dav/{DRIVE}/{path}")).as_client("admin")
}

pub struct DavConcurrencyTest;

impl Test for DavConcurrencyTest {
    type State = ();
    type Action = Request;

    fn info(&self) -> TestInfo {
        TestInfo {
            id: "dav-concurrent-writes".to_owned(),
            description: Some(
                "Concurrent WebDAV PUT and DELETE rounds on one path never leave a partial or mixed file"
                    .to_owned(),
            ),
            max_steps: Some(12),
            bug: None,
            services: None,
            hosts: vec![HOST.to_owned()],
            concurrency: Some(2),
            allow_pending: None,
            processes: None,
            cover: None,
        }
    }

    fn hosts(&self) -> Hosts {
        Hosts::new().host(
            HOST,
            LunaHost::seeded_with_files(vec![(BASE.to_owned(), b"base".to_vec())]),
        )
    }

    fn state(&self) {}

    fn choices(&self, _w: &World<'_, ()>) -> Vec<Choice<Request>> {
        vec![
            Choice::exact(put(TARGET, body_a())),
            Choice::exact(put(TARGET, body_b())),
            Choice::exact(delete(TARGET)),
            Choice::exact(put(OTHER, body_c())),
            Choice::exact(get(BASE)),
        ]
    }

    fn act(&self, w: &mut World<'_, ()>, action: Request) -> Result<(), Failure> {
        w.send(HOST, action);
        Ok(())
    }

    fn reply(&self, _w: &mut World<'_, ()>, sent: &Sent, reply: Value) -> Result<(), Failure> {
        let request = sent.decode::<Request>()?;
        let path = request.path.clone();
        match request.method {
            Method::Put if path.ends_with(TARGET) || path.ends_with(OTHER) => {
                // A concurrent create can lose the create_new race with 409 or 412.
                expect_status_in(&reply, &[201, 204, 409, 412], "concurrent-put-status")?;
            }
            Method::Delete if path.ends_with(TARGET) => {
                expect_status_in(&reply, &[204, 404], "concurrent-delete-status")?;
            }
            Method::Get if path.ends_with(BASE) => {
                expect_status_in(&reply, &[200], "concurrent-get-status")?;
                expect_body_str(&reply, "base", "concurrent-get-body")?;
            }
            _ => {
                return Err(Failure::assert(
                    "concurrent-unexpected",
                    format!("unexpected action {request:?}"),
                ));
            }
        }
        Ok(())
    }

    fn check(&self, w: &World<'_, ()>) -> Result<(), Failure> {
        let app = w.app::<lunad_tear_host::LunaApp>(HOST);
        let files = &w.snapshot(HOST).unwrap()["files"];

        let base = app
            .read_file(BASE)
            .map_err(|e| Failure::assert("base-readable", format!("{e}")))?;
        if base != b"base" {
            return Err(Failure::assert(
                "base-unchanged",
                format!("race/base.txt changed: {base:?}"),
            ));
        }

        let read_optional = |rel: &str| -> Result<Option<Vec<u8>>, Failure> {
            match app.read_file(rel) {
                Ok(bytes) => Ok(Some(bytes)),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
                Err(e) => Err(Failure::assert("race-read", format!("{rel}: {e}"))),
            }
        };

        let target = read_optional(TARGET)?;
        let other = read_optional(OTHER)?;

        if let Some(bytes) = &target {
            let a = body_a();
            let b = body_b();
            if bytes != &a && bytes != &b {
                return Err(Failure::assert(
                    "target-complete-body",
                    format!(
                        "race/target.bin is {} bytes, not one complete PUT body ({} or {})",
                        bytes.len(),
                        a.len(),
                        b.len()
                    ),
                ));
            }
        }
        if let Some(bytes) = &other {
            if bytes != &body_c() {
                return Err(Failure::assert(
                    "other-complete-body",
                    format!(
                        "race/other.bin is {} bytes, not the complete body",
                        bytes.len()
                    ),
                ));
            }
        }

        // Snapshot metadata agrees with the live bytes.
        for (rel, bytes) in [(TARGET, target.as_ref()), (OTHER, other.as_ref())] {
            let entry = files.get(rel);
            match (entry, bytes) {
                (Some(entry), Some(bytes)) => {
                    let size = entry["size"].as_u64().unwrap_or(u64::MAX) as usize;
                    let hash = entry["blake3"].as_str().unwrap_or("");
                    if size != bytes.len() || hash != blake3::hash(bytes).to_hex().as_str() {
                        return Err(Failure::assert(
                            "snapshot-matches-live",
                            format!("{rel}: snapshot {entry} does not match live bytes"),
                        ));
                    }
                }
                (None, None) => {}
                _ => {
                    return Err(Failure::assert(
                        "snapshot-presence",
                        format!("{rel}: snapshot presence {entry:?} disagrees with live file"),
                    ));
                }
            }
        }

        // Only the seeded base and the two target paths may exist under race/.
        if let Some(map) = files.as_object() {
            for key in map.keys() {
                if key == "race" || key.starts_with("race/") {
                    let allowed = key == "race" || key == BASE || key == TARGET || key == OTHER;
                    if !allowed {
                        return Err(Failure::assert(
                            "no-temp-files",
                            format!("unexpected entry under race/: {key}"),
                        ));
                    }
                }
            }
        }
        Ok(())
    }
}
