//! Fresh-host first-admin registration gate, login/logout, sessions and CSRF.

use lunad_tear_host::{LunaHost, Request};
use serde::Serialize;
use serde_json::json;
use tear_host::{Choice, Failure, Hosts, Sent, Test, TestInfo, World};

use super::{
    Act, assert_body, assert_status, decode_act, info, luna_hosts, send_act, single_choice,
};

const PASSWORD: &str = "hunter22hunter1";

#[derive(Default, Serialize)]
pub struct AuthState {
    phase: u8,
    owner_id: String,
}

pub struct AuthCsrfTest;

impl Test for AuthCsrfTest {
    type State = AuthState;
    type Action = Act;

    fn info(&self) -> TestInfo {
        info(
            "auth-first-admin-csrf",
            "first-admin registration gate, login/logout session and CSRF/origin checks",
            12,
            None,
        )
    }

    fn hosts(&self) -> Hosts {
        luna_hosts(LunaHost::fresh())
    }

    fn state(&self) -> AuthState {
        AuthState::default()
    }

    fn choices(&self, w: &World<'_, AuthState>) -> Vec<Choice<Act>> {
        let register_body = json!({
            "username": "owner",
            "display_name": "Owner",
            "password": PASSWORD,
        });
        let action = match w.state.phase {
            0 => Act::new(
                "register-rebinding-host",
                Request::post("/api/v1/auth/register", register_body.clone())
                    .header("host", "evil.example"),
            ),
            1 => Act::new(
                "register-off-lan",
                Request::post("/api/v1/auth/register", register_body.clone())
                    .header("host", "localhost")
                    .header("x-forwarded-for", "203.0.113.7"),
            ),
            2 => Act::new(
                "register-first-admin",
                Request::post("/api/v1/auth/register", register_body)
                    .header("host", "localhost")
                    .as_client("browser"),
            ),
            3 => Act::new(
                "login-wrong-password",
                Request::post(
                    "/api/v1/auth/login",
                    json!({ "username": "owner", "password": "not-the-right-one1" }),
                )
                .header("host", "localhost")
                .as_client("browser"),
            ),
            4 => Act::new(
                "login-good",
                Request::post(
                    "/api/v1/auth/login",
                    json!({ "username": "owner", "password": PASSWORD }),
                )
                .header("host", "localhost")
                .as_client("browser"),
            ),
            5 => Act::new(
                "me-after-login",
                Request::get("/api/v1/auth/me").as_client("browser"),
            ),
            6 => Act::new(
                "csrf-wrong-token",
                Request::patch("/api/v1/auth/me", json!({ "display_name": "Hacked" }))
                    .header("x-csrf-token", "wrong-token")
                    .header("host", "localhost")
                    .as_client("browser"),
            ),
            7 => Act::new(
                "csrf-bad-origin",
                Request::patch("/api/v1/auth/me", json!({ "display_name": "Hacked" }))
                    .header("host", "localhost")
                    .header("origin", "https://evil.example")
                    .as_client("browser"),
            ),
            8 => Act::new(
                "profile-update-same-origin",
                Request::patch("/api/v1/auth/me", json!({ "display_name": "Renamed" }))
                    .header("host", "localhost")
                    .header("origin", "http://localhost")
                    .as_client("browser"),
            ),
            9 => Act::new(
                "me-after-update",
                Request::get("/api/v1/auth/me").as_client("browser"),
            ),
            10 => Act::new(
                "logout",
                Request::post("/api/v1/auth/logout", json!({}))
                    .header("host", "localhost")
                    .as_client("browser"),
            ),
            11 => Act::new(
                "me-after-logout",
                Request::get("/api/v1/auth/me").as_client("browser"),
            ),
            _ => return Vec::new(),
        };
        single_choice(action)
    }

    fn act(&self, w: &mut World<'_, AuthState>, action: Act) -> Result<(), Failure> {
        send_act(w, action)
    }

    fn reply(
        &self,
        w: &mut World<'_, AuthState>,
        sent: &Sent,
        reply: serde_json::Value,
    ) -> Result<(), Failure> {
        let act = decode_act(sent)?;
        let status_name = format!("{}-status", act.kind);
        let expected = match act.kind.as_str() {
            "register-rebinding-host"
            | "register-off-lan"
            | "csrf-wrong-token"
            | "csrf-bad-origin" => 403,
            "register-first-admin" | "login-good" | "profile-update-same-origin" | "logout" => 200,
            "login-wrong-password" => 401,
            "me-after-login" | "me-after-update" | "me-after-logout" => 200,
            other => {
                return Err(Failure::assert(
                    "unknown-action",
                    format!("unexpected action kind in reply: {other}"),
                ));
            }
        };
        assert_status(&status_name, &reply, expected)?;

        match act.kind.as_str() {
            "register-rebinding-host" => {
                assert_body(
                    "register-rebinding-host-refused",
                    reply["body"]["error"]
                        .as_str()
                        .is_some_and(|m| m.contains("Open Luna at its own address")),
                    format!("unexpected rebinding refusal: {reply}"),
                )?;
            }
            "register-off-lan" => {
                assert_body(
                    "register-off-lan-device-token",
                    reply["body"]["error"]
                        .as_str()
                        .is_some_and(|m| m.contains("device token")),
                    format!("unexpected off-LAN refusal: {reply}"),
                )?;
            }
            "register-first-admin" => {
                w.state.owner_id = reply["body"]["id"].as_str().unwrap_or_default().to_string();
                assert_body(
                    "register-first-admin-shape",
                    !w.state.owner_id.is_empty()
                        && reply["body"]["username"] == "owner"
                        && reply["body"]["role"] == "admin",
                    format!("unexpected first-admin response: {reply}"),
                )?;
            }
            "login-wrong-password" => {
                assert_body(
                    "login-wrong-password-refused",
                    reply["body"]["error"] == "That username or password is wrong.",
                    format!("unexpected bad-login response: {reply}"),
                )?;
            }
            "login-good" => {
                assert_body(
                    "login-good-shape",
                    reply["body"]["ok"] == true
                        && reply["body"]["username"] == "owner"
                        && reply["body"]["role"] == "admin",
                    format!("unexpected login response: {reply}"),
                )?;
                let cookies = reply["headers"]["set-cookie"]
                    .as_array()
                    .cloned()
                    .unwrap_or_default();
                assert_body(
                    "login-sets-session-and-csrf",
                    cookies
                        .iter()
                        .any(|c| c.as_str().is_some_and(|s| s.starts_with("luna_session=")))
                        && cookies
                            .iter()
                            .any(|c| c.as_str().is_some_and(|s| s.starts_with("luna_csrf="))),
                    format!("login cookies missing: {reply}"),
                )?;
            }
            "me-after-login" => {
                assert_body(
                    "me-after-login-shape",
                    reply["body"]["id"] == w.state.owner_id.as_str()
                        && reply["body"]["username"] == "owner"
                        && reply["body"]["display_name"] == "Owner"
                        && reply["body"]["role"] == "admin"
                        && reply["body"]["phrase_set"] == false,
                    format!("unexpected /auth/me response: {reply}"),
                )?;
            }
            "csrf-wrong-token" => {
                assert_body(
                    "csrf-wrong-token-refused",
                    reply["body"]["error"] == "This page expired. Refresh Luna and try again.",
                    format!("unexpected CSRF refusal: {reply}"),
                )?;
            }
            "csrf-bad-origin" => {
                assert_body(
                    "csrf-bad-origin-refused",
                    reply["body"]["error"]
                        == "Luna blocked this request because it came from another website.",
                    format!("unexpected Origin refusal: {reply}"),
                )?;
            }
            "profile-update-same-origin" => {
                assert_body(
                    "profile-update-shape",
                    reply["body"]["ok"] == true
                        && reply["body"]["display_name"] == "Renamed"
                        && reply["body"]["signed_out"] == false,
                    format!("unexpected profile update response: {reply}"),
                )?;
            }
            "me-after-update" => {
                assert_body(
                    "me-after-update-display-name",
                    reply["body"]["display_name"] == "Renamed",
                    format!("profile update did not persist: {reply}"),
                )?;
            }
            "logout" => {
                assert_body(
                    "logout-shape",
                    reply["body"]["ok"] == true,
                    format!("unexpected logout response: {reply}"),
                )?;
            }
            "me-after-logout" => {
                assert_body(
                    "me-after-logout-null",
                    reply["body"].is_null(),
                    format!("session survived logout: {reply}"),
                )?;
            }
            _ => {}
        }
        w.state.phase += 1;
        Ok(())
    }

    fn check(&self, w: &World<'_, AuthState>) -> Result<(), Failure> {
        let users = w
            .snapshot("luna")
            .and_then(|snap| snap["users"].as_array())
            .cloned()
            .unwrap_or_default();
        let expected = if w.state.phase >= 3 { 1 } else { 0 };
        assert_body(
            "first-admin-only-user-count",
            users.len() == expected,
            format!(
                "expected {expected} users at phase {}, found {}",
                w.state.phase,
                users.len()
            ),
        )
    }
}
