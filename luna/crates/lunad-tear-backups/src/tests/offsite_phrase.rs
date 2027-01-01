//! Offsite recovery phrase API: status, validation, set, challenge/check,
//! replay refusal, scopes and member isolation, with no network involved.

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use lunad::backup::offsite::identity;
use lunad::db;
use lunad_tear_host::{ADMIN_ID, LunaApp, MEMBER_ID, Request};
use serde::Serialize;
use serde_json::{Value, json};
use tear_host::{Choice, Failure, Hosts, Sent, Test, TestInfo, World};

use super::common::{
    admin, assert_no_secrets, fail, member, phrase_keys, phrase_set_body, phrase_signer,
    request_status, seeded_host_with_docs, sign_challenge,
};

#[derive(Default, Serialize)]
pub struct PhraseState {
    phase: u8,
    luna_id: Option<String>,
    signature: Option<String>,
}

pub struct OffsitePhraseTest;

const PHRASE_PATH: &str = "/api/v1/offsite/phrase";

impl Test for OffsitePhraseTest {
    type State = PhraseState;
    type Action = Request;

    fn info(&self) -> TestInfo {
        TestInfo {
            id: "offsite-phrase".to_owned(),
            description: Some(
                "offsite recovery phrase status, validation, challenge/check and scopes".to_owned(),
            ),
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
        Hosts::new().host("luna", seeded_host_with_docs())
    }

    fn state(&self) -> PhraseState {
        PhraseState::default()
    }

    fn choices(&self, w: &World<'_, PhraseState>) -> Vec<Choice<Request>> {
        match w.state.phase {
            0 => vec![Choice::exact(Request::get(PHRASE_PATH).as_client(admin()))],
            1 => {
                let mut body = phrase_set_body(Some(12));
                body["words"] = json!(12);
                vec![Choice::exact(
                    Request::put(PHRASE_PATH, body).as_client(admin()),
                )]
            }
            2 => vec![Choice::exact(
                Request::put(PHRASE_PATH, phrase_set_body(Some(24))).as_client(admin()),
            )],
            3 => vec![Choice::exact(Request::get(PHRASE_PATH).as_client(admin()))],
            4 => vec![Choice::exact(
                Request::post("/api/v1/offsite/phrase/challenge", json!({})).as_client(admin()),
            )],
            5 => vec![Choice::exact(
                Request::post(
                    "/api/v1/offsite/phrase/check",
                    json!({ "signature": STANDARD.encode([0u8; 64]) }),
                )
                .as_client(admin()),
            )],
            6 => vec![Choice::exact(
                Request::post("/api/v1/offsite/phrase/challenge", json!({})).as_client(admin()),
            )],
            7 => {
                let signature = w.state.signature.clone().unwrap_or_default();
                vec![Choice::exact(
                    Request::post(
                        "/api/v1/offsite/phrase/check",
                        json!({ "signature": signature }),
                    )
                    .as_client(admin()),
                )]
            }
            8 => {
                let signature = w.state.signature.clone().unwrap_or_default();
                vec![Choice::exact(
                    Request::post(
                        "/api/v1/offsite/phrase/check",
                        json!({ "signature": signature }),
                    )
                    .as_client(admin()),
                )]
            }
            9 => vec![Choice::exact(
                Request::get("/api/v1/offsite/phrase/scopes").as_client(admin()),
            )],
            10 => vec![Choice::exact(
                Request::get("/api/v1/offsite/phrase/kept-scopes").as_client(admin()),
            )],
            11 => vec![Choice::exact(Request::get(PHRASE_PATH).as_client(member()))],
            _ => Vec::new(),
        }
    }

    fn act(&self, w: &mut World<'_, PhraseState>, action: Request) -> Result<(), Failure> {
        w.send("luna", action);
        Ok(())
    }

    fn reply(
        &self,
        w: &mut World<'_, PhraseState>,
        _sent: &Sent,
        reply: Value,
    ) -> Result<(), Failure> {
        assert_no_secrets(&reply)?;
        let body = &reply["body"];
        match w.state.phase {
            0 => {
                request_status(&reply, 200, "status-before")?;
                if body["set"] != false || !body["set_at"].is_null() {
                    return Err(fail("status-before", format!("phrase already set: {body}")));
                }
                if !body["luna_id"].is_null() || !body["signing_public"].is_null() {
                    return Err(fail(
                        "status-before",
                        format!("reading status minted an identity: {body}"),
                    ));
                }
                if body["last_checked_at"] != 0
                    || body["phrase_words"] != 0
                    || body["resealing"] != false
                    || body["old_phrase_copies"]["count"] != 0
                {
                    return Err(fail("status-before", format!("unexpected fields: {body}")));
                }
                w.state.phase = 1;
            }
            1 => {
                request_status(&reply, 400, "bad-words")?;
                if !body["error"].as_str().unwrap_or("").contains("24 words") {
                    return Err(fail("bad-words", format!("unexpected error: {body}")));
                }
                w.state.phase = 2;
            }
            2 => {
                request_status(&reply, 200, "set-phrase")?;
                if body["set"] != true || body["set_at"].as_i64().unwrap_or(0) <= 0 {
                    return Err(fail("set-phrase", format!("unexpected reply: {body}")));
                }
                if body["rescope_failed"] != 0 || body["resealing"] != false {
                    return Err(fail("set-phrase", format!("unexpected reply: {body}")));
                }
                w.state.phase = 3;
            }
            3 => {
                request_status(&reply, 200, "status-after")?;
                if body["set"] != true || body["phrase_words"] != 24 {
                    return Err(fail("status-after", format!("unexpected status: {body}")));
                }
                if body["last_checked_at"] != 0 || body["check_due"] != false {
                    return Err(fail(
                        "status-after",
                        format!("unexpected check fields: {body}"),
                    ));
                }
                let luna_id = body["luna_id"]
                    .as_str()
                    .filter(|s| s.starts_with("luna-"))
                    .ok_or_else(|| fail("status-after", format!("no luna_id: {body}")))?;
                let signing = body["signing_public"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| fail("status-after", format!("no signing_public: {body}")))?;
                if STANDARD.decode(signing).ok().map(|b| b.len()) != Some(1984) {
                    return Err(fail(
                        "status-after",
                        format!("unexpected signing key length: {signing}"),
                    ));
                }
                w.state.luna_id = Some(luna_id.to_string());
                w.state.phase = 4;
            }
            4 => {
                request_status(&reply, 200, "challenge")?;
                let challenge = body["challenge"]
                    .as_str()
                    .ok_or_else(|| fail("challenge", format!("no challenge: {body}")))?;
                let bytes = STANDARD
                    .decode(challenge)
                    .map_err(|e| fail("challenge", format!("bad base64: {e}")))?;
                if bytes.len() != 32 {
                    return Err(fail(
                        "challenge",
                        format!("challenge is {} bytes", bytes.len()),
                    ));
                }
                w.state.phase = 5;
            }
            5 => {
                request_status(&reply, 403, "wrong-signature")?;
                if !body["error"]
                    .as_str()
                    .unwrap_or("")
                    .contains("doesn't match")
                {
                    return Err(fail("wrong-signature", format!("unexpected error: {body}")));
                }
                w.state.phase = 6;
            }
            6 => {
                request_status(&reply, 200, "challenge-2")?;
                let challenge = body["challenge"]
                    .as_str()
                    .ok_or_else(|| fail("challenge-2", format!("no challenge: {body}")))?;
                let signer = phrase_signer();
                let signature = sign_challenge(&signer, challenge)?;
                w.state.signature = Some(signature);
                w.state.phase = 7;
            }
            7 => {
                request_status(&reply, 200, "check-correct")?;
                if body["ok"] != true {
                    return Err(fail("check-correct", format!("unexpected reply: {body}")));
                }
                w.state.phase = 8;
            }
            8 => {
                request_status(&reply, 400, "replay")?;
                if !body["error"]
                    .as_str()
                    .unwrap_or("")
                    .contains("took too long")
                {
                    return Err(fail("replay", format!("unexpected error: {body}")));
                }
                w.state.phase = 9;
            }
            9 => {
                request_status(&reply, 200, "scopes")?;
                let scopes = body["scopes"]
                    .as_array()
                    .ok_or_else(|| fail("scopes", format!("no scopes array: {body}")))?;
                if !scopes.is_empty() {
                    return Err(fail("scopes", format!("unexpected scopes: {body}")));
                }
                w.state.phase = 10;
            }
            10 => {
                request_status(&reply, 200, "kept-scopes")?;
                let kept = body["kept"]
                    .as_array()
                    .ok_or_else(|| fail("kept-scopes", format!("no kept array: {body}")))?;
                if !kept.is_empty() {
                    return Err(fail(
                        "kept-scopes",
                        format!("unexpected kept scopes: {body}"),
                    ));
                }
                w.state.phase = 11;
            }
            11 => {
                request_status(&reply, 200, "member-status")?;
                if body["set"] != false || !body["set_at"].is_null() {
                    return Err(fail(
                        "member-status",
                        format!("member inherited someone's phrase: {body}"),
                    ));
                }
                let expected = w
                    .state
                    .luna_id
                    .as_deref()
                    .ok_or_else(|| fail("member-status", "no luna_id recorded"))?;
                if body["luna_id"] != expected {
                    return Err(fail(
                        "member-status",
                        format!("luna_id changed for member: {body}"),
                    ));
                }
                w.state.phase = 12;
            }
            _ => return Err(fail("reply", "unexpected phase")),
        }
        Ok(())
    }

    fn check(&self, w: &World<'_, PhraseState>) -> Result<(), Failure> {
        let app = w.app::<LunaApp>("luna");
        let state = app.state();
        let conn = state.db.lock().unwrap_or_else(|p| p.into_inner());
        let keys = db::get_user_keys(&conn, ADMIN_ID)
            .map_err(|e| fail("check", format!("could not read admin keys: {e}")))?;
        let identity = identity::load(&conn)
            .map_err(|e| fail("check", format!("could not load identity: {e}")))?;
        let member_keys = db::get_user_keys(&conn, MEMBER_ID)
            .map_err(|e| fail("check", format!("could not read member keys: {e}")))?;

        if w.state.phase < 3 {
            if keys.is_some() {
                return Err(fail(
                    "check",
                    "phrase was stored before a valid set request",
                ));
            }
            if identity.is_some() {
                return Err(fail(
                    "check",
                    "identity was minted before a valid set request",
                ));
            }
        } else {
            let keys = keys.ok_or_else(|| fail("check", "admin phrase keys are missing"))?;
            let expected = phrase_keys();
            if keys.seal_public != expected.seal_public || keys.auth_public != expected.auth_public
            {
                return Err(fail("check", "stored phrase keys differ from what was set"));
            }
            if keys.phrase_words != 24 {
                return Err(fail(
                    "check",
                    format!("phrase_words is {}", keys.phrase_words),
                ));
            }
            let identity = identity.ok_or_else(|| fail("check", "offsite identity is missing"))?;
            if let Some(luna_id) = w.state.luna_id.as_deref() {
                if identity.luna_id() != luna_id {
                    return Err(fail("check", "offsite identity changed during the trial"));
                }
            }
            if w.state.phase >= 8 {
                if keys.last_checked_at <= 0 {
                    return Err(fail(
                        "check",
                        "correct phrase check did not record last_checked_at",
                    ));
                }
            } else if keys.last_checked_at != 0 {
                return Err(fail(
                    "check",
                    "a failed phrase check changed last_checked_at",
                ));
            }
        }
        if member_keys.is_some() {
            return Err(fail("check", "member has phrase keys it never set"));
        }
        drop(conn);
        Ok(())
    }
}
