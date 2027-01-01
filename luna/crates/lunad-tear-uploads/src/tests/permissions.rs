//! Upload permissions and session ownership: a member needs an upload grant,
//! cannot drive an Admin's session, and an upload-only member cannot overwrite
//! an existing file.

use lunad_tear_host::{LunaApp, LunaHost, MEMBER_ID, Method, Request};
use serde::Serialize;
use serde_json::{Value, json};
use tear_host::{Choice, Failure, Hosts, Sent, Test, TestInfo, World};

use crate::common::{
    assert_status, cancel, chunk, complete, create, grant_path, snapshot_files, snapshot_uploads,
    upload_part_keys,
};

#[derive(Clone, Debug, Serialize)]
pub struct PermissionState {
    stage: u32,
    member_id: Option<String>,
    admin_id: Option<String>,
    protected_id: Option<String>,
}

pub struct UploadPermissions;

impl Test for UploadPermissions {
    type State = PermissionState;
    type Action = Request;

    fn info(&self) -> TestInfo {
        TestInfo {
            id: "upload-permissions".to_owned(),
            description: Some(
                "members need an upload grant, cannot write or cancel another principal's upload session, and cannot overwrite an existing file with upload-only access"
                    .to_owned(),
            ),
            max_steps: Some(24),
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
        Hosts::new().host(
            "luna",
            LunaHost::seeded_with_files(vec![("protected.txt".into(), b"old!".to_vec())]),
        )
    }

    fn state(&self) -> PermissionState {
        PermissionState {
            stage: 0,
            member_id: None,
            admin_id: None,
            protected_id: None,
        }
    }

    fn choices(&self, w: &World<'_, PermissionState>) -> Vec<Choice<Request>> {
        let st = &*w.state;
        match st.stage {
            0 => vec![Choice::exact(create(
                "member",
                json!({"drive_id":"photos","name":"m.bin","size":3}),
            ))],
            1 => vec![Choice::exact(grant_path("admin", MEMBER_ID, "", "upload"))],
            2 => vec![Choice::exact(create(
                "member",
                json!({"drive_id":"photos","name":"m.bin","size":3}),
            ))],
            3 => {
                let Some(id) = st.member_id.as_deref() else {
                    return Vec::new();
                };
                vec![Choice::exact(chunk("member", id, "bytes 0-2/3", b"MEM"))]
            }
            4 => vec![Choice::exact(create(
                "admin",
                json!({"drive_id":"photos","name":"admin.bin","size":3}),
            ))],
            5 => {
                let Some(id) = st.admin_id.as_deref() else {
                    return Vec::new();
                };
                vec![Choice::exact(chunk("member", id, "bytes 0-2/3", b"HAC"))]
            }
            6 => {
                let Some(id) = st.admin_id.as_deref() else {
                    return Vec::new();
                };
                vec![Choice::exact(complete("member", id, ""))]
            }
            7 => {
                let Some(id) = st.admin_id.as_deref() else {
                    return Vec::new();
                };
                vec![Choice::exact(cancel("member", id))]
            }
            8 => {
                let Some(id) = st.admin_id.as_deref() else {
                    return Vec::new();
                };
                vec![Choice::exact(chunk("admin", id, "bytes 0-2/3", b"HAC"))]
            }
            9 => {
                let Some(id) = st.admin_id.as_deref() else {
                    return Vec::new();
                };
                vec![Choice::exact(complete("admin", id, ""))]
            }
            10 => {
                let Some(id) = st.member_id.as_deref() else {
                    return Vec::new();
                };
                vec![Choice::exact(complete("member", id, ""))]
            }
            11 => vec![Choice::exact(chunk(
                "member",
                "00000000-0000-0000-0000-000000000000",
                "bytes 0-2/3",
                b"BAD",
            ))],
            12 => vec![Choice::exact(create(
                "member",
                json!({
                    "drive_id":"photos",
                    "name":"protected.txt",
                    "size":4,
                    "on_conflict":"overwrite"
                }),
            ))],
            13 => {
                let Some(id) = st.protected_id.as_deref() else {
                    return Vec::new();
                };
                vec![Choice::exact(chunk("member", id, "bytes 0-3/4", b"new!"))]
            }
            14 => {
                let Some(id) = st.protected_id.as_deref() else {
                    return Vec::new();
                };
                vec![Choice::exact(complete("member", id, "?overwrite=1"))]
            }
            15 => {
                let Some(id) = st.protected_id.as_deref() else {
                    return Vec::new();
                };
                vec![Choice::exact(cancel("member", id))]
            }
            _ => Vec::new(),
        }
    }

    fn act(&self, w: &mut World<'_, PermissionState>, action: Request) -> Result<(), Failure> {
        w.send("luna", action);
        Ok(())
    }

    fn reply(
        &self,
        w: &mut World<'_, PermissionState>,
        sent: &Sent,
        reply: Value,
    ) -> Result<(), Failure> {
        let req = sent.decode::<Request>()?;
        let st = &mut *w.state;
        match (req.method, req.path.as_str()) {
            (Method::Post, "/api/v1/uploads") => match st.stage {
                0 => {
                    assert_status("member-denied-create", &reply, 403)?;
                    st.stage = 1;
                }
                2 => {
                    assert_status("member-create", &reply, 200)?;
                    let id = reply["body"]["upload_id"]
                        .as_str()
                        .ok_or_else(|| {
                            Failure::assert(
                                "member-create-id",
                                format!("no upload_id: {}", reply["body"]),
                            )
                        })?
                        .to_string();
                    st.member_id = Some(id);
                    st.stage = 3;
                }
                4 => {
                    assert_status("admin-create", &reply, 200)?;
                    let id = reply["body"]["upload_id"]
                        .as_str()
                        .ok_or_else(|| {
                            Failure::assert(
                                "admin-create-id",
                                format!("no upload_id: {}", reply["body"]),
                            )
                        })?
                        .to_string();
                    st.admin_id = Some(id);
                    st.stage = 5;
                }
                12 => {
                    assert_status("protected-create", &reply, 200)?;
                    let id = reply["body"]["upload_id"]
                        .as_str()
                        .ok_or_else(|| {
                            Failure::assert(
                                "protected-create-id",
                                format!("no upload_id: {}", reply["body"]),
                            )
                        })?
                        .to_string();
                    st.protected_id = Some(id);
                    st.stage = 13;
                }
                other => {
                    return Err(Failure::assert(
                        "create-stage",
                        format!("unexpected create at stage {other}"),
                    ));
                }
            },
            (Method::Post, "/api/v1/access/members") => {
                assert_status("grant-status", &reply, 200)?;
                st.stage = 2;
            }
            (Method::Put, _) => match st.stage {
                3 => {
                    assert_status("member-chunk", &reply, 200)?;
                    if reply["body"]["received"] != 3 {
                        return Err(Failure::assert(
                            "member-received",
                            format!("expected received 3: {}", reply["body"]),
                        ));
                    }
                    st.stage = 4;
                }
                5 => {
                    assert_status("foreign-chunk", &reply, 403)?;
                    st.stage = 6;
                }
                8 => {
                    assert_status("admin-chunk", &reply, 200)?;
                    if reply["body"]["received"] != 3 {
                        return Err(Failure::assert(
                            "admin-received",
                            format!("expected received 3: {}", reply["body"]),
                        ));
                    }
                    st.stage = 9;
                }
                11 => {
                    assert_status("missing-upload-chunk", &reply, 404)?;
                    st.stage = 12;
                }
                13 => {
                    assert_status("protected-chunk", &reply, 200)?;
                    if reply["body"]["received"] != 4 {
                        return Err(Failure::assert(
                            "protected-received",
                            format!("expected received 4: {}", reply["body"]),
                        ));
                    }
                    st.stage = 14;
                }
                other => {
                    return Err(Failure::assert(
                        "chunk-stage",
                        format!("unexpected chunk at stage {other}"),
                    ));
                }
            },
            (Method::Post, path)
                if path
                    .split('?')
                    .next()
                    .unwrap_or(path)
                    .ends_with("/complete") =>
            {
                match st.stage {
                    6 => {
                        assert_status("foreign-complete", &reply, 403)?;
                        st.stage = 7;
                    }
                    9 => {
                        assert_status("admin-complete", &reply, 200)?;
                        if reply["body"]["name"] != "admin.bin" || reply["body"]["size"] != 3 {
                            return Err(Failure::assert(
                                "admin-complete-shape",
                                format!("unexpected complete body: {}", reply["body"]),
                            ));
                        }
                        st.admin_id = None;
                        st.stage = 10;
                    }
                    10 => {
                        assert_status("member-complete", &reply, 200)?;
                        if reply["body"]["name"] != "m.bin" || reply["body"]["size"] != 3 {
                            return Err(Failure::assert(
                                "member-complete-shape",
                                format!("unexpected complete body: {}", reply["body"]),
                            ));
                        }
                        st.member_id = None;
                        st.stage = 11;
                    }
                    14 => {
                        assert_status("overwrite-forbidden", &reply, 403)?;
                        st.stage = 15;
                    }
                    other => {
                        return Err(Failure::assert(
                            "complete-stage",
                            format!("unexpected complete at stage {other}"),
                        ));
                    }
                }
            }
            (Method::Delete, _) => match st.stage {
                7 => {
                    assert_status("foreign-cancel", &reply, 403)?;
                    st.stage = 8;
                }
                15 => {
                    assert_status("protected-cancel", &reply, 200)?;
                    st.protected_id = None;
                    st.stage = 16;
                }
                other => {
                    return Err(Failure::assert(
                        "cancel-stage",
                        format!("unexpected cancel at stage {other}"),
                    ));
                }
            },
            _ => {
                return Err(Failure::assert(
                    "unexpected-request",
                    format!("unexpected action {} {}", req.path, reply["status"]),
                ));
            }
        }
        Ok(())
    }

    fn check(&self, w: &World<'_, PermissionState>) -> Result<(), Failure> {
        let st = &*w.state;
        let app = w.app::<LunaApp>("luna");
        let files = snapshot_files(w);
        let uploads = snapshot_uploads(w);

        if st.stage == 0 {
            if app.read_file("m.bin").is_ok() {
                return Err(Failure::assert(
                    "ungranted-no-file",
                    "member without a grant installed m.bin",
                ));
            }
        }
        if st.stage >= 10 {
            let admin = app
                .read_file("admin.bin")
                .map_err(|e| Failure::assert("admin-file", format!("admin.bin missing: {e}")))?;
            if admin != b"HAC" {
                return Err(Failure::assert(
                    "admin-bytes",
                    format!("admin.bin holds {admin:?}"),
                ));
            }
        }
        if st.stage >= 11 {
            let member = app
                .read_file("m.bin")
                .map_err(|e| Failure::assert("member-file", format!("m.bin missing: {e}")))?;
            if member != b"MEM" {
                return Err(Failure::assert(
                    "member-bytes",
                    format!("m.bin holds {member:?}"),
                ));
            }
        } else if app.read_file("m.bin").is_ok() {
            return Err(Failure::assert(
                "member-not-yet",
                "m.bin installed before member completion",
            ));
        }
        let protected = app.read_file("protected.txt").map_err(|e| {
            Failure::assert("protected-file", format!("protected.txt missing: {e}"))
        })?;
        if protected != b"old!" {
            return Err(Failure::assert(
                "protected-kept",
                format!("protected.txt changed to {protected:?}"),
            ));
        }
        if st.stage == 16 {
            let parts = upload_part_keys(&files);
            if !parts.is_empty() {
                return Err(Failure::assert(
                    "no-parts",
                    format!("upload temp files survived: {parts:?}"),
                ));
            }
            if !uploads.is_empty() {
                return Err(Failure::assert(
                    "uploads-empty",
                    format!("upload rows remain: {uploads:?}"),
                ));
            }
        }
        Ok(())
    }
}
