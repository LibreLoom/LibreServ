//! Office session creation, scoping and bundle/version routes.

use lunad_tear_host::{ADMIN_ID, LunaHost, MEMBER_ID, Request};
use serde::Serialize;
use serde_json::{Value, json};
use tear_host::{Choice, Failure, Hosts, Sent, Test, TestInfo, World};

fn office_host() -> LunaHost {
    LunaHost::seeded_with_files(vec![
        ("docs/Report.docx".to_string(), b"docx bytes".to_vec()),
        ("docs/Other.docx".to_string(), b"other docx".to_vec()),
        ("notes/plan.txt".to_string(), b"plain text".to_vec()),
    ])
}

fn info(id: &str, description: &str, max_steps: u32) -> TestInfo {
    TestInfo {
        id: id.to_owned(),
        description: Some(description.to_owned()),
        max_steps: Some(max_steps),
        bug: None,
        services: None,
        hosts: vec!["luna".to_owned()],
        concurrency: None,
        allow_pending: None,
        processes: None,
        cover: None,
    }
}

fn session_body(path: &str) -> Value {
    json!({ "drive_id": "photos", "path": path })
}

fn expect_status(step: usize, reply: &Value, want: u16) -> Result<(), Failure> {
    let got = reply["status"].as_u64().unwrap_or(0);
    if got != u64::from(want) {
        return Err(Failure::assert(
            "http-status",
            format!("step {step}: expected HTTP {want}, got {got}: {reply}"),
        ));
    }
    Ok(())
}

fn expect_error(step: usize, reply: &Value, want: u16) -> Result<(), Failure> {
    expect_status(step, reply, want)?;
    let error = reply["body"]["error"].as_str().unwrap_or("");
    if error.is_empty() {
        return Err(Failure::assert(
            "error-body",
            format!("step {step}: refusal has no error message: {reply}"),
        ));
    }
    Ok(())
}

pub struct OfficeSessionAccess;

#[derive(Default, Serialize)]
pub struct AccessState {
    next: usize,
    current: usize,
    key: String,
    token: String,
    bundle_url: String,
    link_token: String,
    guest_token: String,
    guest_key: String,
}

impl Test for OfficeSessionAccess {
    type State = AccessState;
    type Action = Request;

    fn info(&self) -> TestInfo {
        info(
            "office-session-access",
            "office session access, guest links, token scoping and invalid opens",
            10,
        )
    }

    fn hosts(&self) -> Hosts {
        Hosts::new().host("luna", office_host())
    }

    fn state(&self) -> AccessState {
        AccessState::default()
    }

    fn choices(&self, w: &World<'_, AccessState>) -> Vec<Choice<Request>> {
        let s = &*w.state;
        let req = match s.next {
            0 => Request::post("/api/v1/office/session", session_body("docs/Report.docx"))
                .as_client("admin"),
            1 => Request::post(
                "/api/v1/access/links",
                json!({
                    "kind": "path",
                    "drive_id": "photos",
                    "path": "docs/Report.docx",
                    "caps": "view"
                }),
            )
            .as_client("admin"),
            2 => Request::post(format!("/s/{}/office/session", s.link_token), json!({}))
                .as_client("guest"),
            3 => Request::get(format!("{}/Editor.bin", s.bundle_url))
                .header("x-office-token", s.guest_token.clone())
                .as_client("guest"),
            4 => Request::post(
                "/api/v1/access/members",
                json!({
                    "kind": "path",
                    "drive_id": "photos",
                    "path": "docs/Report.docx",
                    "user_id": MEMBER_ID,
                    "caps": "view"
                }),
            )
            .as_client("admin"),
            5 => Request::post("/api/v1/office/session", session_body("docs/Report.docx"))
                .as_client("member"),
            6 => Request::post("/api/v1/office/session", session_body("docs/Other.docx"))
                .as_client("member"),
            7 => Request::post("/api/v1/office/session", session_body("notes/plan.txt"))
                .as_client("admin"),
            8 => Request::post("/api/v1/office/session", session_body("docs/Missing.docx"))
                .as_client("admin"),
            9 => Request::post("/api/v1/office/session", session_body("docs/Report.docx"))
                .as_client("anon"),
            _ => return Vec::new(),
        };
        vec![Choice::exact(req)]
    }

    fn act(&self, w: &mut World<'_, AccessState>, action: Request) -> Result<(), Failure> {
        w.state.current = w.state.next;
        w.state.next += 1;
        w.send("luna", action);
        Ok(())
    }

    fn reply(
        &self,
        w: &mut World<'_, AccessState>,
        _sent: &Sent,
        reply: Value,
    ) -> Result<(), Failure> {
        let step = w.state.current;
        match step {
            0 => {
                expect_status(step, &reply, 200)?;
                let body = &reply["body"];
                if body["title"] != "Report.docx"
                    || body["file_type"] != "docx"
                    || body["document_type"] != "word"
                    || body["can_write"] != true
                    || body["user"]["id"] != ADMIN_ID
                {
                    return Err(Failure::assert(
                        "session-shape",
                        format!("unexpected admin session body: {body}"),
                    ));
                }
                let key = body["key"].as_str().unwrap_or("").to_string();
                let token = body["token"].as_str().unwrap_or("").to_string();
                let bundle_url = body["bundle_url"].as_str().unwrap_or("").to_string();
                if key.is_empty() || token.is_empty() || !bundle_url.contains(&key) {
                    return Err(Failure::assert(
                        "session-fields",
                        format!("missing key/token/bundle_url: {body}"),
                    ));
                }
                w.state.key = key;
                w.state.token = token;
                w.state.bundle_url = bundle_url;
            }
            1 => {
                expect_status(step, &reply, 200)?;
                let token = reply["body"]["token"].as_str().unwrap_or("").to_string();
                if token.is_empty() {
                    return Err(Failure::assert(
                        "link-token",
                        format!("link response has no token: {}", reply["body"]),
                    ));
                }
                w.state.link_token = token;
            }
            2 => {
                expect_status(step, &reply, 200)?;
                let body = &reply["body"];
                let user_id = body["user"]["id"].as_str().unwrap_or("");
                let key = body["key"].as_str().unwrap_or("").to_string();
                let token = body["token"].as_str().unwrap_or("").to_string();
                if body["can_write"] != false
                    || !user_id.starts_with("guest:")
                    || body["user"]["name"] != "Guest"
                    || key == w.state.key
                    || !key.contains("-view-")
                    || token.is_empty()
                    || body["document_url"] != format!("/s/{}/file", w.state.link_token)
                {
                    return Err(Failure::assert(
                        "guest-session",
                        format!("unexpected guest session: {body}"),
                    ));
                }
                w.state.guest_token = token;
                w.state.guest_key = key;
            }
            3 => {
                expect_error(step, &reply, 403)?;
            }
            4 => {
                expect_status(step, &reply, 200)?;
            }
            5 => {
                expect_status(step, &reply, 200)?;
                let body = &reply["body"];
                let key = body["key"].as_str().unwrap_or("");
                if body["can_write"] != false
                    || body["user"]["id"] != MEMBER_ID
                    || !key.contains("-view-")
                    || key == w.state.key
                {
                    return Err(Failure::assert(
                        "member-view-session",
                        format!("unexpected member session: {body}"),
                    ));
                }
            }
            6 => {
                expect_error(step, &reply, 403)?;
            }
            7 => {
                expect_error(step, &reply, 400)?;
            }
            8 => {
                expect_error(step, &reply, 404)?;
            }
            9 => {
                expect_error(step, &reply, 401)?;
            }
            _ => {}
        }
        Ok(())
    }
}

pub struct OfficeBundleHistory;

#[derive(Default, Serialize)]
pub struct BundleState {
    next: usize,
    current: usize,
    key: String,
    token: String,
    bundle_url: String,
}

impl Test for OfficeBundleHistory {
    type State = BundleState;
    type Action = Request;

    fn info(&self) -> TestInfo {
        info(
            "office-bundle-history",
            "office bundle write/read, history listing, empty upload refusal and header auth",
            8,
        )
    }

    fn hosts(&self) -> Hosts {
        Hosts::new().host("luna", office_host())
    }

    fn state(&self) -> BundleState {
        BundleState::default()
    }

    fn choices(&self, w: &World<'_, BundleState>) -> Vec<Choice<Request>> {
        let s = &*w.state;
        let req = match s.next {
            0 => Request::post("/api/v1/office/session", session_body("docs/Report.docx"))
                .as_client("admin"),
            1 => Request::new(
                lunad_tear_host::Method::Put,
                format!("{}/Editor.bin", s.bundle_url),
            )
            .bytes(b"Editor-v1".to_vec())
            .header("x-office-token", s.token.clone())
            .as_client("admin"),
            2 => Request::get(format!("{}/Editor.bin", s.bundle_url))
                .header("x-office-token", s.token.clone())
                .as_client("admin"),
            3 => Request::get(format!("{}/__history", s.bundle_url))
                .header("x-office-token", s.token.clone())
                .as_client("admin"),
            4 => Request::new(
                lunad_tear_host::Method::Put,
                format!("{}/Editor.bin", s.bundle_url),
            )
            .bytes(Vec::new())
            .header("x-office-token", s.token.clone())
            .as_client("admin"),
            5 => Request::get(format!("{}/Editor.bin", s.bundle_url))
                .header("x-office-token", s.token.clone())
                .as_client("admin"),
            6 => Request::new(
                lunad_tear_host::Method::Put,
                format!("{}/Editor.bin", s.bundle_url),
            )
            .bytes(b"evil".to_vec())
            .as_client("admin"),
            7 => Request::get(format!("{}/Editor.bin", s.bundle_url))
                .header("x-office-token", s.token.clone())
                .as_client("admin"),
            _ => return Vec::new(),
        };
        vec![Choice::exact(req)]
    }

    fn act(&self, w: &mut World<'_, BundleState>, action: Request) -> Result<(), Failure> {
        w.state.current = w.state.next;
        w.state.next += 1;
        w.send("luna", action);
        Ok(())
    }

    fn reply(
        &self,
        w: &mut World<'_, BundleState>,
        _sent: &Sent,
        reply: Value,
    ) -> Result<(), Failure> {
        let step = w.state.current;
        match step {
            0 => {
                expect_status(step, &reply, 200)?;
                let body = &reply["body"];
                let key = body["key"].as_str().unwrap_or("").to_string();
                let token = body["token"].as_str().unwrap_or("").to_string();
                let bundle_url = body["bundle_url"].as_str().unwrap_or("").to_string();
                if key.is_empty() || token.is_empty() || bundle_url.is_empty() {
                    return Err(Failure::assert(
                        "session-fields",
                        format!("missing session fields: {body}"),
                    ));
                }
                w.state.key = key;
                w.state.token = token;
                w.state.bundle_url = bundle_url;
            }
            1 => {
                expect_status(step, &reply, 200)?;
                if reply["body"]["ok"] != true {
                    return Err(Failure::assert(
                        "put-ok",
                        format!("bundle write did not answer ok: {}", reply["body"]),
                    ));
                }
            }
            2 | 5 | 7 => {
                expect_status(step, &reply, 200)?;
                if reply["body"] != "Editor-v1" {
                    return Err(Failure::assert(
                        "bundle-content",
                        format!("step {step}: expected Editor-v1, got {}", reply["body"]),
                    ));
                }
                let headers = &reply["headers"];
                let csp = headers["content-security-policy"]
                    .as_array()
                    .and_then(|v| v.first())
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let cache = headers["cache-control"]
                    .as_array()
                    .and_then(|v| v.first())
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let referrer = headers["referrer-policy"]
                    .as_array()
                    .and_then(|v| v.first())
                    .and_then(Value::as_str)
                    .unwrap_or("");
                if csp != "sandbox; default-src 'none'"
                    || cache != "no-store"
                    || referrer != "no-referrer"
                {
                    return Err(Failure::assert(
                        "bundle-headers",
                        format!("missing security headers: {headers}"),
                    ));
                }
            }
            3 => {
                expect_status(step, &reply, 200)?;
                let body = &reply["body"];
                let current = body["currentVersion"].as_u64().unwrap_or(0);
                let history = body["history"].as_array();
                let last = history.and_then(|rows| rows.last());
                if current < 1
                    || last.is_none()
                    || last.unwrap()["key"] != w.state.key.as_str()
                    || last.unwrap()["fileType"] != "docx"
                {
                    return Err(Failure::assert(
                        "history-shape",
                        format!("unexpected history: {body}"),
                    ));
                }
            }
            4 => {
                expect_error(step, &reply, 400)?;
            }
            6 => {
                expect_error(step, &reply, 403)?;
            }
            _ => {}
        }
        Ok(())
    }
}
