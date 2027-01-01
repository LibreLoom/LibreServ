//! Shared helpers for the jobs Tear suite: a thin host wrapper that adds
//! composite actions (create-then-cancel, concurrent requests) while still
//! driving `LunaHost`'s real HTTP router and snapshot.

use lunad_tear_host::{LunaApp, LunaHost, Reply, Request};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tear_host::{Failure, Host, HostCtx, Hosts, TestInfo, World};

/// One action offered by a jobs test.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum JobAction {
    /// One ordinary HTTP request.
    Http(Request),
    /// Create a job, then immediately cancel the returned id before the host
    /// settles, so cancellation can race the worker.
    CreateThenCancel(Request),
    /// Send several requests at the same time.
    Concurrent { requests: Vec<Request> },
}

/// A host identical to `LunaHost`, with the extra composite actions above.
pub struct JobsHost {
    inner: LunaHost,
}

impl JobsHost {
    pub fn seeded_with_files(files: Vec<(String, Vec<u8>)>) -> Self {
        Self {
            inner: LunaHost::seeded_with_files(files),
        }
    }
}

fn reply_value(reply: Reply) -> Result<Value, Failure> {
    serde_json::to_value(reply)
        .map_err(|e| Failure::assert("reply", format!("reply does not serialize: {e}")))
}

impl JobsHost {
    fn act_shared(&self, app: &LunaApp, action: JobAction) -> Result<Value, Failure> {
        match action {
            JobAction::Http(request) => reply_value(app.send(request)?),
            JobAction::CreateThenCancel(request) => {
                let client = request.client.clone();
                let created = app.send(request)?;
                let mut value = reply_value(created.clone())?;
                if (200..300).contains(&created.status)
                    && let Some(id) = created.body.get("id").and_then(Value::as_str)
                {
                    let mut cancel = Request::delete(format!("/api/v1/jobs/{id}"));
                    cancel.client = client;
                    let cancelled = app.send(cancel)?;
                    value["created_id"] = Value::String(id.to_string());
                    value["cancel"] = reply_value(cancelled)?;
                }
                Ok(value)
            }
            JobAction::Concurrent { requests } => {
                let replies = std::thread::scope(|scope| {
                    let handles: Vec<_> = requests
                        .into_iter()
                        .map(|request| scope.spawn(move || app.send(request)))
                        .collect();
                    handles
                        .into_iter()
                        .map(|handle| {
                            handle.join().map_err(|_| {
                                Failure::assert("concurrent-panic", "a concurrent request panicked")
                            })?
                        })
                        .collect::<Result<Vec<_>, Failure>>()
                })?;
                let values = replies
                    .into_iter()
                    .map(reply_value)
                    .collect::<Result<Vec<_>, _>>()?;
                Ok(json!({ "replies": values }))
            }
        }
    }
}

impl Host for JobsHost {
    type App = LunaApp;
    type Action = JobAction;
    type Reply = Value;
    type Snap = Value;

    fn open(&self, ctx: &HostCtx) -> Result<LunaApp, Failure> {
        Host::open(&self.inner, ctx)
    }

    fn act(&self, app: &mut LunaApp, action: JobAction, _ctx: &HostCtx) -> Result<Value, Failure> {
        self.act_shared(app, action)
    }

    fn round(
        &self,
        app: &mut LunaApp,
        actions: Vec<JobAction>,
        _ctx: &HostCtx,
    ) -> Result<Vec<Value>, Failure> {
        tear_host::parallel_round(app, actions, |app: &LunaApp, action| {
            self.act_shared(app, action)
        })
    }

    fn settle(&self, app: &mut LunaApp, ctx: &HostCtx) -> Result<(), String> {
        Host::settle(&self.inner, app, ctx)
    }

    fn observe(&self, app: &LunaApp, ctx: &HostCtx) -> Option<Value> {
        Host::observe(&self.inner, app, ctx)
    }

    fn close(&self, app: LunaApp, ctx: &HostCtx) {
        Host::close(&self.inner, app, ctx)
    }
}

pub fn info(id: &str, description: &str, max_steps: u32, concurrency: Option<u32>) -> TestInfo {
    TestInfo {
        id: id.to_owned(),
        description: Some(description.to_owned()),
        max_steps: Some(max_steps),
        bug: None,
        services: None,
        hosts: vec!["luna".to_owned()],
        concurrency,
        allow_pending: None,
        processes: None,
        cover: None,
    }
}

pub fn hosts(files: Vec<(String, Vec<u8>)>) -> Hosts {
    Hosts::new().host("luna", JobsHost::seeded_with_files(files))
}

pub fn assert_ok(cond: bool, name: &str, message: impl Into<String>) -> Result<(), Failure> {
    if cond {
        Ok(())
    } else {
        Err(Failure::assert(name, message))
    }
}

pub fn status(reply: &Value) -> u64 {
    reply["status"].as_u64().unwrap_or(u64::MAX)
}

pub fn body<'a>(reply: &'a Value) -> &'a Value {
    &reply["body"]
}

pub fn expect_status(reply: &Value, expected: u64, what: &str) -> Result<(), Failure> {
    let got = status(reply);
    assert_ok(
        got == expected,
        &format!("{what}-status"),
        format!("{what}: expected HTTP {expected}, got {got}: {reply}"),
    )
}

pub fn snapshot<'a, S>(w: &'a World<'_, S>) -> Result<&'a Value, Failure> {
    w.snapshot("luna")
        .ok_or_else(|| Failure::assert("snapshot", "luna snapshot is missing"))
}

pub fn hash_hex(bytes: &[u8]) -> String {
    blake3::hash(bytes).to_hex().to_string()
}

pub fn expect_file(snap: &Value, path: &str, bytes: &[u8]) -> Result<(), Failure> {
    let entry = snap["files"].get(path).ok_or_else(|| {
        Failure::assert(
            "file-present",
            format!("expected file {path} is missing; files={}", snap["files"]),
        )
    })?;
    let kind = entry["kind"].as_str().unwrap_or("");
    let size = entry["size"].as_u64().unwrap_or(u64::MAX);
    let hash = entry["blake3"].as_str().unwrap_or("");
    assert_ok(
        kind == "file",
        "file-kind",
        format!("{path} is {kind}, not a file"),
    )?;
    assert_ok(
        size == bytes.len() as u64,
        "file-size",
        format!("{path} has size {size}, expected {}", bytes.len()),
    )?;
    assert_ok(
        hash == hash_hex(bytes),
        "file-blake3",
        format!("{path} has blake3 {hash}, expected {}", hash_hex(bytes)),
    )
}

pub fn expect_missing(snap: &Value, path: &str) -> Result<(), Failure> {
    let present = snap["files"].get(path).is_some();
    assert_ok(
        !present,
        "file-absent",
        format!("expected {path} to be absent, but it is in the snapshot"),
    )
}

pub fn jobs(snap: &Value) -> Result<&Vec<Value>, Failure> {
    snap["jobs"].as_array().ok_or_else(|| {
        Failure::assert(
            "jobs-shape",
            format!("jobs is not an array: {}", snap["jobs"]),
        )
    })
}

/// Every test's invariants at quiet: no partial copy temp files, no running
/// job left behind, sensible job progress/error state, and the seeded drive.
pub fn check_common<S>(w: &World<'_, S>) -> Result<(), Failure> {
    let snap = snapshot(w)?;
    let files = snap["files"].as_object().ok_or_else(|| {
        Failure::assert(
            "files-shape",
            format!("files is not an object: {}", snap["files"]),
        )
    })?;
    for path in files.keys() {
        let temp_segment = path.split('/').any(|seg| seg.contains("-upload."));
        let part_suffix = path.ends_with(".part");
        if temp_segment || part_suffix {
            return Err(Failure::assert(
                "no-copy-temp",
                format!("a copy left a temporary file behind: {path}"),
            ));
        }
    }
    for job in jobs(snap)? {
        let id = job["id"].as_str().unwrap_or("?");
        let state = job["state"].as_str().unwrap_or("");
        let progress = job["progress"].as_u64().unwrap_or(0);
        let total = job["total"].as_u64().unwrap_or(0);
        if state == "running" {
            return Err(Failure::assert(
                "no-running-job",
                format!("job {id} is still running after settle"),
            ));
        }
        if progress > total {
            return Err(Failure::assert(
                "job-progress-bound",
                format!("job {id} progress {progress} exceeds total {total}"),
            ));
        }
        if state == "done" {
            if progress != total {
                return Err(Failure::assert(
                    "done-job-progress",
                    format!("done job {id} reports {progress}/{total}"),
                ));
            }
            if !job["error"].as_str().unwrap_or("").is_empty() {
                return Err(Failure::assert(
                    "done-job-error",
                    format!("done job {id} carries an error: {}", job["error"]),
                ));
            }
        }
        if state == "error" && job["error"].as_str().unwrap_or("").is_empty() {
            return Err(Failure::assert(
                "error-job-message",
                format!("failed job {id} has no error message"),
            ));
        }
    }
    let drives = snap["drives"]
        .as_array()
        .ok_or_else(|| Failure::assert("drives-shape", "drives snapshot is not an array"))?;
    let photos = drives
        .iter()
        .find(|d| d["id"] == "photos")
        .ok_or_else(|| Failure::assert("photos-drive", "photos drive disappeared from snapshot"))?;
    if photos["state"] != "as_is" {
        return Err(Failure::assert(
            "photos-state",
            format!("photos drive state changed to {}", photos["state"]),
        ));
    }
    Ok(())
}

pub fn copy_request(from: &str, to_path: &str, extra: Value) -> Request {
    let mut body = json!({
        "kind": "copy",
        "from_drive": "photos",
        "from_path": from,
        "to_drive": "photos",
        "to_path": to_path,
    });
    if let (Some(dst), Some(src)) = (body.as_object_mut(), extra.as_object()) {
        for (k, v) in src {
            dst.insert(k.clone(), v.clone());
        }
    }
    Request::post("/api/v1/jobs", body).as_client("admin")
}

pub fn move_request(from: &str, to_path: &str) -> Request {
    Request::post(
        "/api/v1/jobs",
        json!({
            "kind": "move",
            "from_drive": "photos",
            "from_path": from,
            "to_drive": "photos",
            "to_path": to_path,
        }),
    )
    .as_client("admin")
}

pub fn get_job_request(id: &str, client: &str) -> Request {
    Request::get(format!("/api/v1/jobs/{id}")).as_client(client)
}
