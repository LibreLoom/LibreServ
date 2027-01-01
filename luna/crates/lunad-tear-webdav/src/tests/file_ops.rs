//! WebDAV file operations that the Tear host's HTTP method set can reach:
//! GET/HEAD/Range, PUT create/overwrite, DELETE, download hardening, wrong
//! drive, missing parent and path traversal.

use lunad_tear_host::{LunaHost, Method, Request};
use serde::Serialize;
use serde_json::{Value, json};
use tear_host::{Choice, Failure, Hosts, Sent, Test, TestInfo, World};

use super::common::{
    DRIVE, HOST, anonymous, bearer, expect_body_str, expect_error_contains, expect_status, header,
    mint_token,
};

#[derive(Default, Serialize)]
pub struct FileOpsState {
    phase: u32,
    token: String,
}

impl FileOpsState {
    fn next_request(&self) -> Option<Request> {
        let auth = Some(bearer(&self.token));
        Some(match self.phase {
            0 => mint_token("File ops app", true, json!({})),
            1 => anonymous(
                Request::get(format!("/dav/{DRIVE}/docs/hello.txt"))
                    .header("authorization", auth.unwrap()),
            ),
            2 => anonymous(
                Request::new(Method::Head, format!("/dav/{DRIVE}/docs/hello.txt"))
                    .header("authorization", auth.unwrap()),
            ),
            3 => anonymous(
                Request::get(format!("/dav/{DRIVE}/docs/hello.txt"))
                    .header("authorization", auth.unwrap())
                    .header("range", "bytes=0-4"),
            ),
            4 => anonymous(
                Request::get(format!("/dav/{DRIVE}/docs/nope.txt"))
                    .header("authorization", auth.unwrap()),
            ),
            5 => anonymous(
                Request::new(Method::Put, format!("/dav/{DRIVE}/docs/new.txt"))
                    .header("authorization", auth.unwrap())
                    .bytes(b"uploaded-bytes".to_vec()),
            ),
            6 => anonymous(
                Request::get(format!("/dav/{DRIVE}/docs/new.txt"))
                    .header("authorization", auth.unwrap()),
            ),
            7 => anonymous(
                Request::new(Method::Put, format!("/dav/{DRIVE}/docs/hello.txt"))
                    .header("authorization", auth.unwrap())
                    .bytes(b"replaced content".to_vec()),
            ),
            8 => anonymous(
                Request::get(format!("/dav/{DRIVE}/docs/hello.txt"))
                    .header("authorization", auth.unwrap()),
            ),
            9 => anonymous(
                Request::new(Method::Put, format!("/dav/{DRIVE}/docs/page.html"))
                    .header("authorization", auth.unwrap())
                    .bytes(b"<script>alert(1)</script>".to_vec()),
            ),
            10 => anonymous(
                Request::get(format!("/dav/{DRIVE}/docs/page.html"))
                    .header("authorization", auth.unwrap()),
            ),
            11 => anonymous(
                Request::new(Method::Put, format!("/dav/{DRIVE}/missing/child.txt"))
                    .header("authorization", auth.unwrap())
                    .bytes(b"nope".to_vec()),
            ),
            12 => anonymous(
                Request::get(format!("/dav/{DRIVE}/docs/..%5c..%5csecret.txt"))
                    .header("authorization", auth.unwrap()),
            ),
            13 => anonymous(
                Request::get(format!("/dav/other-drive/docs/hello.txt"))
                    .header("authorization", auth.unwrap()),
            ),
            14 => anonymous(
                Request::delete(format!("/dav/{DRIVE}/docs/new.txt"))
                    .header("authorization", auth.unwrap()),
            ),
            15 => anonymous(
                Request::delete(format!("/dav/{DRIVE}/docs/nope.txt"))
                    .header("authorization", auth.unwrap()),
            ),
            16 => anonymous(
                Request::delete(format!("/dav/{DRIVE}/docs/page.html"))
                    .header("authorization", auth.unwrap()),
            ),
            17 => anonymous(
                Request::delete(format!("/dav/{DRIVE}/docs"))
                    .header("authorization", auth.unwrap()),
            ),
            _ => return None,
        })
    }
}

pub struct DavFileOpsTest;

impl Test for DavFileOpsTest {
    type State = FileOpsState;
    type Action = Request;

    fn info(&self) -> TestInfo {
        TestInfo {
            id: "dav-file-ops".to_owned(),
            description: Some(
                "WebDAV GET/HEAD/Range, PUT create and overwrite, DELETE, download hardening, traversal and wrong-drive refusals"
                    .to_owned(),
            ),
            max_steps: Some(22),
            bug: None,
            services: None,
            hosts: vec![HOST.to_owned()],
            concurrency: None,
            allow_pending: None,
            processes: None,
            cover: None,
        }
    }

    fn hosts(&self) -> Hosts {
        Hosts::new().host(
            HOST,
            LunaHost::seeded_with_files(vec![(
                "docs/hello.txt".to_owned(),
                b"hello world".to_vec(),
            )]),
        )
    }

    fn state(&self) -> FileOpsState {
        FileOpsState::default()
    }

    fn choices(&self, w: &World<'_, FileOpsState>) -> Vec<Choice<Request>> {
        w.state
            .next_request()
            .map(Choice::exact)
            .into_iter()
            .collect()
    }

    fn act(&self, w: &mut World<'_, FileOpsState>, action: Request) -> Result<(), Failure> {
        w.state.phase += 1;
        w.send(HOST, action);
        Ok(())
    }

    fn reply(
        &self,
        w: &mut World<'_, FileOpsState>,
        _sent: &Sent,
        reply: Value,
    ) -> Result<(), Failure> {
        let step = w.state.phase - 1;
        match step {
            0 => {
                expect_status(&reply, 200, "mint-status")?;
                let token = reply["body"]["token"]
                    .as_str()
                    .ok_or_else(|| Failure::assert("mint-token", format!("{reply}")))?;
                w.state.token = token.to_owned();
            }
            1 => {
                expect_status(&reply, 200, "get-status")?;
                expect_body_str(&reply, "hello world", "get-body")?;
            }
            2 => {
                expect_status(&reply, 200, "head-status")?;
                if reply["body"] != Value::Null {
                    return Err(Failure::assert(
                        "head-empty-body",
                        format!("HEAD returned a body: {reply}"),
                    ));
                }
                if header(&reply, "content-length") != Some("11") {
                    return Err(Failure::assert(
                        "head-content-length",
                        format!("expected content-length 11: {reply}"),
                    ));
                }
            }
            3 => {
                expect_status(&reply, 206, "range-status")?;
                expect_body_str(&reply, "hello", "range-body")?;
                let content_range = header(&reply, "content-range").unwrap_or("");
                if !content_range.starts_with("bytes 0-4/11") {
                    return Err(Failure::assert(
                        "range-content-range",
                        format!("expected bytes 0-4/11, got {content_range:?}"),
                    ));
                }
            }
            4 => {
                expect_status(&reply, 404, "missing-get-status")?;
            }
            5 => {
                expect_status(&reply, 201, "put-new-status")?;
            }
            6 => {
                expect_status(&reply, 200, "put-new-read-status")?;
                expect_body_str(&reply, "uploaded-bytes", "put-new-read-body")?;
            }
            7 => {
                expect_status(&reply, 204, "put-overwrite-status")?;
            }
            8 => {
                expect_status(&reply, 200, "overwrite-read-status")?;
                expect_body_str(&reply, "replaced content", "overwrite-read-body")?;
            }
            9 => {
                expect_status(&reply, 201, "put-html-status")?;
            }
            10 => {
                expect_status(&reply, 200, "get-html-status")?;
                expect_body_str(&reply, "<script>alert(1)</script>", "get-html-body")?;
                let disposition = header(&reply, "content-disposition").unwrap_or("");
                if !disposition.starts_with("attachment;") || !disposition.contains("page.html") {
                    return Err(Failure::assert(
                        "html-download-disposition",
                        format!("expected attachment for page.html, got {disposition:?}"),
                    ));
                }
                if header(&reply, "x-content-type-options") != Some("nosniff") {
                    return Err(Failure::assert(
                        "html-nosniff",
                        format!("expected nosniff: {reply}"),
                    ));
                }
                if header(&reply, "content-security-policy") != Some("sandbox") {
                    return Err(Failure::assert(
                        "html-csp-sandbox",
                        format!("expected sandbox CSP: {reply}"),
                    ));
                }
            }
            11 => {
                expect_status(&reply, 409, "put-missing-parent-status")?;
            }
            12 => {
                expect_status(&reply, 403, "traversal-status")?;
            }
            13 => {
                expect_status(&reply, 404, "wrong-drive-status")?;
                expect_error_contains(&reply, "can't find this drive", "wrong-drive-error")?;
            }
            14 => {
                expect_status(&reply, 204, "delete-new-status")?;
            }
            15 => {
                expect_status(&reply, 404, "delete-missing-status")?;
            }
            16 => {
                expect_status(&reply, 204, "delete-html-status")?;
            }
            17 => {
                expect_status(&reply, 204, "delete-tree-status")?;
            }
            _ => {
                return Err(Failure::assert(
                    "unexpected-step",
                    format!("reply for unknown step {step}: {reply}"),
                ));
            }
        }
        Ok(())
    }

    fn check(&self, w: &World<'_, FileOpsState>) -> Result<(), Failure> {
        let phase = w.state.phase;
        let app = w.app::<lunad_tear_host::LunaApp>(HOST);
        let files = &w.snapshot(HOST).unwrap()["files"];

        let read = |rel: &str| -> Result<Option<Vec<u8>>, Failure> {
            match app.read_file(rel) {
                Ok(bytes) => Ok(Some(bytes)),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
                Err(e) => Err(Failure::assert("drive-read", format!("{rel}: {e}"))),
            }
        };

        let hello = read("docs/hello.txt")?;
        let expected_hello: Option<&[u8]> = if phase >= 18 {
            None
        } else if phase >= 8 {
            Some(b"replaced content")
        } else {
            Some(b"hello world")
        };
        if hello.as_deref() != expected_hello {
            return Err(Failure::assert(
                "hello-content",
                format!("phase {phase}: expected {expected_hello:?}, got {hello:?}"),
            ));
        }

        let new_file = read("docs/new.txt")?;
        let expected_new: Option<&[u8]> = if (6..15).contains(&phase) {
            Some(b"uploaded-bytes")
        } else {
            None
        };
        if new_file.as_deref() != expected_new {
            return Err(Failure::assert(
                "new-content",
                format!("phase {phase}: expected {expected_new:?}, got {new_file:?}"),
            ));
        }

        let page = read("docs/page.html")?;
        let expected_page: Option<&[u8]> = if (10..17).contains(&phase) {
            Some(b"<script>alert(1)</script>")
        } else {
            None
        };
        if page.as_deref() != expected_page {
            return Err(Failure::assert(
                "page-content",
                format!("phase {phase}: expected {expected_page:?}, got {page:?}"),
            ));
        }

        if read("missing/child.txt")?.is_some() {
            return Err(Failure::assert(
                "missing-parent-no-file",
                "PUT under a missing parent created a file",
            ));
        }
        if phase >= 18 {
            if files.get("docs").is_some() {
                return Err(Failure::assert(
                    "docs-tree-removed",
                    format!("docs still in snapshot: {files}"),
                ));
            }
            // The deleted tree lands in trash as one entry for the folder.
            let mut docs_trash = 0usize;
            if let Some(map) = files.as_object() {
                for key in map.keys() {
                    if key.contains("-trash/") && key.ends_with("-docs") {
                        docs_trash += 1;
                    }
                }
            }
            if docs_trash != 1 {
                return Err(Failure::assert(
                    "docs-one-trash-entry",
                    format!("expected one trash entry for docs, found {docs_trash}: {files}"),
                ));
            }
        }
        Ok(())
    }
}
