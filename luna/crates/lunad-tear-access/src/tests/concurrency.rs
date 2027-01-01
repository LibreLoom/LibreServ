//! Concurrency: racing removals of a member grant or share link must resolve
//! to exactly one success with no duplicate rows, and two public uploads with
//! the same name must both land under distinct names.

use serde::{Deserialize, Serialize};
use serde_json::json;
use tear_host::{Choice, Failure, Hosts, Sent, Test, TestInfo, World};

use lunad_tear_host::{LunaApp, LunaHost, MEMBER_ID, Method, Request};

use super::common::{
    decode_sent_action, expect_field_str, expect_status, expect_status_in, tag_request,
};

#[derive(Clone, Debug, Serialize)]
pub struct GrantRaceState {
    grant_id: Option<String>,
    caps: String,
    removed: bool,
    step_seen: usize,
    step_remove_attempts: usize,
    step_remove_successes: usize,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub enum GrantRaceAction {
    AddGrant,
    UpdateFull,
    RemoveByAdmin,
    LeaveByMember,
}

pub struct GrantRemovalRace;

impl Test for GrantRemovalRace {
    type State = GrantRaceState;
    type Action = GrantRaceAction;

    fn info(&self) -> TestInfo {
        TestInfo {
            id: "grant-removal-race".to_owned(),
            description: Some(
                "concurrent admin removal and member leave of one grant produce exactly one success"
                    .to_owned(),
            ),
            max_steps: Some(8),
            bug: None,
            services: None,
            hosts: vec!["luna".to_owned()],
            concurrency: Some(2),
            allow_pending: None,
            processes: None,
            cover: None,
        }
    }

    fn hosts(&self) -> Hosts {
        Hosts::new().host(
            "luna",
            LunaHost::seeded_with_files(vec![
                ("shared/a.txt".to_owned(), b"a".to_vec()),
                ("outside.txt".to_owned(), b"out".to_vec()),
            ]),
        )
    }

    fn state(&self) -> GrantRaceState {
        GrantRaceState {
            grant_id: None,
            caps: String::new(),
            removed: false,
            step_seen: 0,
            step_remove_attempts: 0,
            step_remove_successes: 0,
        }
    }

    fn choices(&self, w: &World<'_, GrantRaceState>) -> Vec<Choice<GrantRaceAction>> {
        if w.state.grant_id.is_none() {
            return vec![Choice::exact(GrantRaceAction::AddGrant)];
        }
        if w.state.removed {
            return Vec::new();
        }
        if w.state.caps != "full" {
            return vec![Choice::exact(GrantRaceAction::UpdateFull)];
        }
        vec![
            Choice::exact(GrantRaceAction::RemoveByAdmin),
            Choice::exact(GrantRaceAction::LeaveByMember),
        ]
    }

    fn act(
        &self,
        w: &mut World<'_, GrantRaceState>,
        action: GrantRaceAction,
    ) -> Result<(), Failure> {
        if w.state.step_seen != w.step {
            w.state.step_seen = w.step;
            w.state.step_remove_attempts = 0;
            w.state.step_remove_successes = 0;
        }
        let id = w.state.grant_id.clone().unwrap_or_default();
        let req = match &action {
            GrantRaceAction::AddGrant => Request::post(
                "/api/v1/access/members",
                json!({
                    "kind": "path",
                    "drive_id": "photos",
                    "path": "shared",
                    "user_id": MEMBER_ID,
                    "caps": "view",
                }),
            )
            .as_client("admin"),
            GrantRaceAction::UpdateFull => Request::patch(
                format!("/api/v1/access/members/{id}"),
                json!({ "caps": "full" }),
            )
            .as_client("admin"),
            GrantRaceAction::RemoveByAdmin => {
                w.state.step_remove_attempts += 1;
                Request::delete(format!("/api/v1/access/members/{id}")).as_client("admin")
            }
            GrantRaceAction::LeaveByMember => {
                w.state.step_remove_attempts += 1;
                Request::delete(format!("/api/v1/access/members/{id}")).as_client("member")
            }
        };
        w.send("luna", tag_request(req, &action));
        Ok(())
    }

    fn reply(
        &self,
        w: &mut World<'_, GrantRaceState>,
        sent: &Sent,
        reply: serde_json::Value,
    ) -> Result<(), Failure> {
        let action = decode_sent_action::<GrantRaceAction>(sent)?;
        match action {
            GrantRaceAction::AddGrant => {
                expect_status(&reply, 200, "race-add-grant")?;
                let id = reply["body"]["id"]
                    .as_str()
                    .filter(|id| !id.is_empty())
                    .ok_or_else(|| Failure::assert("race-grant-id", format!("no id: {reply}")))?;
                w.state.grant_id = Some(id.to_owned());
                w.state.caps = "view".to_owned();
            }
            GrantRaceAction::UpdateFull => {
                expect_status(&reply, 200, "race-update-grant")?;
                expect_field_str(&reply["body"], "caps", "full", "race-update-caps")?;
                w.state.caps = "full".to_owned();
            }
            GrantRaceAction::RemoveByAdmin | GrantRaceAction::LeaveByMember => {
                let status = reply["status"].as_u64().unwrap_or(0);
                if status == 200 {
                    w.state.step_remove_successes += 1;
                    w.state.removed = true;
                } else if status != 404 {
                    return Err(Failure::assert(
                        "race-remove-status",
                        format!("expected 200 or 404, got {reply}"),
                    ));
                }
            }
        }
        Ok(())
    }

    fn check(&self, w: &World<'_, GrantRaceState>) -> Result<(), Failure> {
        if w.state.step_remove_attempts > 0 && w.state.step_remove_successes != 1 {
            return Err(Failure::assert(
                "race-remove-exactly-one",
                format!(
                    "{} removal attempts succeeded {} times",
                    w.state.step_remove_attempts, w.state.step_remove_successes
                ),
            ));
        }
        let app = w.app::<LunaApp>("luna");
        let conn = app.state().db.lock().expect("db lock");
        let rows = lunad::db::list_all_access_members(&conn)
            .map_err(|e| Failure::assert("race-grant-db", format!("list members: {e}")))?;
        let matching: Vec<_> = rows
            .iter()
            .filter(|r| r.user_id == MEMBER_ID && r.drive_id == "photos" && r.path == "shared")
            .collect();
        if matching.len() > 1 {
            return Err(Failure::assert(
                "race-grant-duplicate",
                format!("duplicate grant rows: {matching:?}"),
            ));
        }
        if w.state.removed && !matching.is_empty() {
            return Err(Failure::assert(
                "race-grant-removed",
                format!("grant survived removal: {matching:?}"),
            ));
        }
        if !w.state.removed
            && let Some(id) = &w.state.grant_id
        {
            let row = lunad::db::get_access_member(&conn, id)
                .map_err(|e| Failure::assert("race-grant-db", format!("get member: {e}")))?;
            if row.is_none() {
                return Err(Failure::assert(
                    "race-grant-missing",
                    format!("grant {id} disappeared without removal"),
                ));
            }
        }
        Ok(())
    }
}

// ---------------------------------------------------------------------------
// Racing share-link deletions
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, Serialize)]
pub struct LinkRaceState {
    link_id: Option<String>,
    token: Option<String>,
    removed: bool,
    verified: bool,
    step_seen: usize,
    step_remove_attempts: usize,
    step_remove_successes: usize,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub enum LinkRaceAction {
    CreateLink,
    RemoveLinkA,
    RemoveLinkB,
    GuestListDenied,
}

pub struct LinkRemovalRace;

impl Test for LinkRemovalRace {
    type State = LinkRaceState;
    type Action = LinkRaceAction;

    fn info(&self) -> TestInfo {
        TestInfo {
            id: "link-removal-race".to_owned(),
            description: Some(
                "concurrent deletions of one share link succeed once and revoke public access"
                    .to_owned(),
            ),
            max_steps: Some(8),
            bug: None,
            services: None,
            hosts: vec!["luna".to_owned()],
            concurrency: Some(2),
            allow_pending: None,
            processes: None,
            cover: None,
        }
    }

    fn hosts(&self) -> Hosts {
        Hosts::new().host(
            "luna",
            LunaHost::seeded_with_files(vec![("shared/a.txt".to_owned(), b"alpha".to_vec())]),
        )
    }

    fn state(&self) -> LinkRaceState {
        LinkRaceState {
            link_id: None,
            token: None,
            removed: false,
            verified: false,
            step_seen: 0,
            step_remove_attempts: 0,
            step_remove_successes: 0,
        }
    }

    fn choices(&self, w: &World<'_, LinkRaceState>) -> Vec<Choice<LinkRaceAction>> {
        if w.state.link_id.is_none() {
            return vec![Choice::exact(LinkRaceAction::CreateLink)];
        }
        if !w.state.removed {
            return vec![
                Choice::exact(LinkRaceAction::RemoveLinkA),
                Choice::exact(LinkRaceAction::RemoveLinkB),
            ];
        }
        if !w.state.verified {
            return vec![Choice::exact(LinkRaceAction::GuestListDenied)];
        }
        Vec::new()
    }

    fn act(&self, w: &mut World<'_, LinkRaceState>, action: LinkRaceAction) -> Result<(), Failure> {
        if w.state.step_seen != w.step {
            w.state.step_seen = w.step;
            w.state.step_remove_attempts = 0;
            w.state.step_remove_successes = 0;
        }
        let id = w.state.link_id.clone().unwrap_or_default();
        let token = w.state.token.clone().unwrap_or_default();
        let req = match &action {
            LinkRaceAction::CreateLink => Request::post(
                "/api/v1/access/links",
                json!({
                    "kind": "path",
                    "drive_id": "photos",
                    "path": "shared",
                    "caps": "view",
                }),
            )
            .as_client("admin"),
            LinkRaceAction::RemoveLinkA | LinkRaceAction::RemoveLinkB => {
                w.state.step_remove_attempts += 1;
                Request::delete(format!("/api/v1/access/links/{id}")).as_client("admin")
            }
            LinkRaceAction::GuestListDenied => {
                Request::get(format!("/s/{token}/list")).as_client("guest")
            }
        };
        w.send("luna", tag_request(req, &action));
        Ok(())
    }

    fn reply(
        &self,
        w: &mut World<'_, LinkRaceState>,
        sent: &Sent,
        reply: serde_json::Value,
    ) -> Result<(), Failure> {
        let action = decode_sent_action::<LinkRaceAction>(sent)?;
        match action {
            LinkRaceAction::CreateLink => {
                expect_status(&reply, 200, "race-create-link")?;
                let id = reply["body"]["id"]
                    .as_str()
                    .filter(|id| !id.is_empty())
                    .ok_or_else(|| Failure::assert("race-link-id", format!("no id: {reply}")))?;
                let token = reply["body"]["token"]
                    .as_str()
                    .filter(|t| !t.is_empty())
                    .ok_or_else(|| {
                        Failure::assert("race-link-token", format!("no token: {reply}"))
                    })?;
                w.state.link_id = Some(id.to_owned());
                w.state.token = Some(token.to_owned());
            }
            LinkRaceAction::RemoveLinkA | LinkRaceAction::RemoveLinkB => {
                let status = reply["status"].as_u64().unwrap_or(0);
                if status == 200 {
                    w.state.step_remove_successes += 1;
                    w.state.removed = true;
                } else if status != 404 {
                    return Err(Failure::assert(
                        "race-link-remove-status",
                        format!("expected 200 or 404, got {reply}"),
                    ));
                }
            }
            LinkRaceAction::GuestListDenied => {
                expect_status(&reply, 404, "race-revoked-list")?;
                w.state.verified = true;
            }
        }
        Ok(())
    }

    fn check(&self, w: &World<'_, LinkRaceState>) -> Result<(), Failure> {
        if w.state.step_remove_attempts > 0 && w.state.step_remove_successes != 1 {
            return Err(Failure::assert(
                "race-link-exactly-one",
                format!(
                    "{} link deletions succeeded {} times",
                    w.state.step_remove_attempts, w.state.step_remove_successes
                ),
            ));
        }
        if w.state.removed && w.state.link_id.is_some() {
            let app = w.app::<LunaApp>("luna");
            let conn = app.state().db.lock().expect("db lock");
            let links = lunad::db::list_access_links(&conn)
                .map_err(|e| Failure::assert("race-link-db", format!("list links: {e}")))?;
            let token = w.state.token.as_deref().unwrap_or("");
            let hash = blake3::hash(token.as_bytes()).to_hex().to_string();
            if links.iter().any(|l| l.token_hash == hash) {
                return Err(Failure::assert(
                    "race-link-removed",
                    format!("deleted link row survived: {links:?}"),
                ));
            }
        }
        Ok(())
    }
}

// ---------------------------------------------------------------------------
// Racing public uploads with the same name
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, Serialize)]
pub struct UploadRaceState {
    token: Option<String>,
    upload_a: Option<String>,
    upload_b: Option<String>,
    chunk_a: bool,
    chunk_b: bool,
    done_a: bool,
    done_b: bool,
    completed_names: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub enum UploadRaceAction {
    CreateLink,
    CreateA,
    CreateB,
    ChunkA,
    ChunkB,
    CompleteA,
    CompleteB,
}

pub struct PublicUploadRace;

impl Test for PublicUploadRace {
    type State = UploadRaceState;
    type Action = UploadRaceAction;

    fn info(&self) -> TestInfo {
        TestInfo {
            id: "public-upload-race".to_owned(),
            description: Some(
                "two concurrent public uploads with the same name land as distinct files"
                    .to_owned(),
            ),
            max_steps: Some(12),
            bug: None,
            services: None,
            hosts: vec!["luna".to_owned()],
            concurrency: Some(2),
            allow_pending: None,
            processes: None,
            cover: None,
        }
    }

    fn hosts(&self) -> Hosts {
        Hosts::new().host(
            "luna",
            LunaHost::seeded_with_files(vec![("drop/keep.txt".to_owned(), b"existing".to_vec())]),
        )
    }

    fn state(&self) -> UploadRaceState {
        UploadRaceState {
            token: None,
            upload_a: None,
            upload_b: None,
            chunk_a: false,
            chunk_b: false,
            done_a: false,
            done_b: false,
            completed_names: Vec::new(),
        }
    }

    fn choices(&self, w: &World<'_, UploadRaceState>) -> Vec<Choice<UploadRaceAction>> {
        if w.state.token.is_none() {
            return vec![Choice::exact(UploadRaceAction::CreateLink)];
        }
        if w.state.upload_a.is_none() {
            return vec![Choice::exact(UploadRaceAction::CreateA)];
        }
        if w.state.upload_b.is_none() {
            return vec![Choice::exact(UploadRaceAction::CreateB)];
        }
        if !w.state.chunk_a {
            return vec![Choice::exact(UploadRaceAction::ChunkA)];
        }
        if !w.state.chunk_b {
            return vec![Choice::exact(UploadRaceAction::ChunkB)];
        }
        let mut choices = Vec::new();
        if !w.state.done_a {
            choices.push(Choice::exact(UploadRaceAction::CompleteA));
        }
        if !w.state.done_b {
            choices.push(Choice::exact(UploadRaceAction::CompleteB));
        }
        choices
    }

    fn act(
        &self,
        w: &mut World<'_, UploadRaceState>,
        action: UploadRaceAction,
    ) -> Result<(), Failure> {
        let token = w.state.token.clone().unwrap_or_default();
        let up_a = w.state.upload_a.clone().unwrap_or_default();
        let up_b = w.state.upload_b.clone().unwrap_or_default();
        let req = match &action {
            UploadRaceAction::CreateLink => Request::post(
                "/api/v1/access/links",
                json!({
                    "kind": "path",
                    "drive_id": "photos",
                    "path": "drop",
                    "caps": "upload",
                }),
            )
            .as_client("admin"),
            UploadRaceAction::CreateA | UploadRaceAction::CreateB => Request::post(
                format!("/s/{token}/upload"),
                json!({ "name": "up.txt", "size": 5 }),
            )
            .as_client("guest"),
            UploadRaceAction::ChunkA => {
                Request::new(Method::Put, format!("/s/{token}/upload/{up_a}"))
                    .header("content-range", "bytes 0-4/5")
                    .bytes(b"hello".to_vec())
                    .as_client("guest")
            }
            UploadRaceAction::ChunkB => {
                Request::new(Method::Put, format!("/s/{token}/upload/{up_b}"))
                    .header("content-range", "bytes 0-4/5")
                    .bytes(b"hello".to_vec())
                    .as_client("guest")
            }
            UploadRaceAction::CompleteA => {
                Request::new(Method::Post, format!("/s/{token}/upload/{up_a}/complete"))
                    .as_client("guest")
            }
            UploadRaceAction::CompleteB => {
                Request::new(Method::Post, format!("/s/{token}/upload/{up_b}/complete"))
                    .as_client("guest")
            }
        };
        w.send("luna", tag_request(req, &action));
        Ok(())
    }

    fn reply(
        &self,
        w: &mut World<'_, UploadRaceState>,
        sent: &Sent,
        reply: serde_json::Value,
    ) -> Result<(), Failure> {
        let action = decode_sent_action::<UploadRaceAction>(sent)?;
        match action {
            UploadRaceAction::CreateLink => {
                expect_status(&reply, 200, "race-upload-link")?;
                expect_field_str(&reply["body"], "caps", "upload", "race-upload-link-caps")?;
                let token = reply["body"]["token"]
                    .as_str()
                    .filter(|t| !t.is_empty())
                    .ok_or_else(|| {
                        Failure::assert("race-upload-token", format!("no token: {reply}"))
                    })?;
                w.state.token = Some(token.to_owned());
            }
            UploadRaceAction::CreateA | UploadRaceAction::CreateB => {
                expect_status(&reply, 200, "race-upload-create")?;
                let id = reply["body"]["upload_id"]
                    .as_str()
                    .filter(|id| !id.is_empty())
                    .ok_or_else(|| {
                        Failure::assert("race-upload-id", format!("no upload_id: {reply}"))
                    })?;
                if action == UploadRaceAction::CreateA {
                    w.state.upload_a = Some(id.to_owned());
                } else {
                    w.state.upload_b = Some(id.to_owned());
                }
            }
            UploadRaceAction::ChunkA | UploadRaceAction::ChunkB => {
                expect_status(&reply, 200, "race-upload-chunk")?;
                if action == UploadRaceAction::ChunkA {
                    w.state.chunk_a = true;
                } else {
                    w.state.chunk_b = true;
                }
            }
            UploadRaceAction::CompleteA | UploadRaceAction::CompleteB => {
                expect_status_in(&reply, &[200, 409], "race-upload-complete")?;
                if reply["status"] == 200 {
                    let name = reply["body"]["name"]
                        .as_str()
                        .filter(|n| !n.is_empty())
                        .ok_or_else(|| {
                            Failure::assert("race-upload-name", format!("no name: {reply}"))
                        })?
                        .to_owned();
                    if w.state.completed_names.contains(&name) {
                        return Err(Failure::assert(
                            "race-upload-duplicate",
                            format!("same name completed twice: {name}"),
                        ));
                    }
                    w.state.completed_names.push(name);
                    if action == UploadRaceAction::CompleteA {
                        w.state.done_a = true;
                    } else {
                        w.state.done_b = true;
                    }
                }
            }
        }
        Ok(())
    }

    fn check(&self, w: &World<'_, UploadRaceState>) -> Result<(), Failure> {
        let app = w.app::<LunaApp>("luna");
        for name in &w.state.completed_names {
            let rel = format!("drop/{name}");
            let bytes = app.read_file(&rel).map_err(|e| {
                Failure::assert("race-upload-file", format!("{rel} should exist: {e}"))
            })?;
            if bytes != b"hello" {
                return Err(Failure::assert(
                    "race-upload-bytes",
                    format!("{rel} has unexpected bytes"),
                ));
            }
        }
        if w.state.done_a && w.state.done_b {
            let mut sorted = w.state.completed_names.clone();
            sorted.sort();
            let mut expected = vec!["up (1).txt".to_owned(), "up.txt".to_owned()];
            expected.sort();
            if sorted != expected {
                return Err(Failure::assert(
                    "race-upload-names",
                    format!("expected {expected:?}, got {sorted:?}"),
                ));
            }
            let empty = serde_json::Map::new();
            let files = w
                .snapshot("luna")
                .and_then(|s| s.get("files"))
                .and_then(|f| f.as_object())
                .unwrap_or(&empty);
            let user_files: Vec<&str> = files
                .iter()
                .filter(|(rel, meta)| {
                    rel.starts_with("drop/")
                        && meta["kind"] == "file"
                        && !rel
                            .rsplit('/')
                            .next()
                            .is_some_and(|name| name.starts_with('.'))
                })
                .map(|(rel, _)| rel.as_str())
                .collect();
            if user_files.len() != 3 {
                return Err(Failure::assert(
                    "race-upload-file-count",
                    format!("expected keep.txt plus two uploads, got {user_files:?}"),
                ));
            }
        }
        Ok(())
    }
}
