# lunad-tear-host

Dev-only [Tear](https://github.com/anomalyco/tear) host for `lunad`. It lets a
Tear test drive the real daemon in-process through its HTTP API, with a fresh
temp database and mock drive per trial.

Nothing in `lunad` depends on this crate, and it is not shipped in a release.

The domain suites live in sibling crates (`lunad-tear-auth`,
`lunad-tear-files`, `lunad-tear-uploads`, `lunad-tear-access`,
`lunad-tear-forms`, `lunad-tear-photos`, `lunad-tear-jobs`,
`lunad-tear-webdav`, `lunad-tear-office`, `lunad-tear-backups` and
`lunad-tear-core`). Each crate is its own Tear host binary, so a suite builds
and runs independently.

## Prerequisites

The `tear` CLI must be on `PATH`:

```sh
git clone https://github.com/anomalyco/tear
cd tear
sh install.sh
```

Check the checkout with `tear doctor`. The host pins Tear to a commit in
`Cargo.toml`, so Cargo fetches the matching `tear-host` and `tear-protocol`
crates without a local checkout.

## What one trial does

`LunaApp::open` creates a temp root containing:

- `data/` with a fresh `luna.db`, the JWT secret and any other runtime files.
- `drive/` as an empty mock drive registered as `photos` (`as_is`, `ext4`).

It boots `lunad::AppState` with the mock mounter and mounts `lunad::api::router`
behind `auth::guard` and the public-link rate limiter, plus the WebDAV router
behind `pre_setup_gate`. Each `Request` is a real HTTP call through the router
(`tower::ServiceExt::oneshot`). A named client keeps its own cookie jar and CSRF
token, so sign-in requests work the way a browser's do; separate clients do not
share a session. Parallel rounds send requests on scoped threads.

`LunaHost::settle` waits for background copy/move jobs and a drive catalog scan
before Tear observes and checks. `LunaHost::observe` returns a read-only JSON
snapshot with drives, files (size and BLAKE3), upload rows, users and jobs.

The router uses `api::router()` with the same auth and public-limit middleware
as `main.rs`; the static web app, EuroOffice and draw.io pack routes are not
mounted.

## Writing a test

Each suite crate implements `tear_host::Test` with `LunaHost` as its host and
registers its tests in its own `tests()`. Put tests in `src/tests/<name>.rs`
inside the suite crate:

Start a trial with one of the host constructors:

- `LunaHost::fresh()`: factory-reset Luna, setup open, no accounts, empty drive.
- `LunaHost::seeded()`: setup complete, Admin (`ADMIN_ID`) signed in on client
  `"admin"` and Member (`MEMBER_ID`) signed in on client `"member"`, empty
  drive.
- `LunaHost::seeded_with_files(vec![(path, bytes)])`: same accounts, with files
  placed in the `photos` drive before boot.

```rust
use lunad_tear_host::{LunaHost, Reply, Request};
use tear_host::{Choice, Failure, Hosts, Test, TestInfo, World};

pub struct UploadTest;

impl Test for UploadTest {
    type State = ();
    type Action = Request;

    fn info(&self) -> TestInfo {
        TestInfo {
            id: "uploads".to_owned(),
            description: Some("resumable uploads over the lunad HTTP API".to_owned()),
            max_steps: Some(12),
            bug: None,
            services: None,
            hosts: vec!["luna".to_owned()],
            concurrency: None,
            allow_pending: None,
            processes: None,
            cover: None,
        }
    }

    fn hosts(&self) -> Hosts {
        Hosts::new().host("luna", LunaHost::seeded())
    }

    fn state(&self) {}

    fn choices(&self, _w: &World<'_, ()>) -> Vec<Choice<Request>> {
        // Read the live app with w.app::<LunaApp>("luna") and offer actions.
        Vec::new()
    }

    fn act(&self, w: &mut World<'_, ()>, action: Request) -> Result<(), Failure> {
        w.send("luna", action);
        Ok(())
    }
}
```

Useful pieces:

- `Request::get/post/put/patch/delete`, `.json(...)`, `.bytes(...)`,
  `.header(name, value)`, `.as_client("admin")`. The default client `"default"`
  is signed out; clients other than `"admin"`/`"member"` start signed out.
- `Reply { status, headers, body }`; `body` is parsed JSON, UTF-8 text, or
  `{"base64": "..."}` for binary bodies.
- `w.app::<LunaApp>("luna")` exposes `state()`, `data_dir()`, `drive_root()`,
  `drive_path(rel)`, `read_file(rel)` and `snapshot()`.
- `w.snapshot("luna")` is the same snapshot at quiet.

Run a suite from the repository root with the Tear CLI:

```sh
tear test luna/crates/lunad-tear-uploads/Cargo.toml --runs 50
tear test luna/crates/lunad-tear-host/Cargo.toml --runs 50   # host smoke test
```

`cargo test -p lunad-tear-host` does not run Tear tests; the host binary is what
`tear test` builds and drives.

## Current limits

- Tear's `StepScheduler` is not wired into Tokio or `lunad`'s worker threads, so
  request order and data replay exactly, but background task interleavings are
  not scheduled by Tear.
- There is no planted-bug switch yet (`ctx.bug` is ignored). To prove a check
  catches a failure, use a temporary revert or add a host/test-only bug branch.
- The app initializes its process-global caches (search/photo indexer, upload
  hints) like any in-process `lunad` test. Trials get fresh temp directories and
  databases, not a fresh process.
- Only the `photos` mock drive is set up.
