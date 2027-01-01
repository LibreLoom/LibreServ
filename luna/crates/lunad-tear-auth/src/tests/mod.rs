use lunad_tear_host::{LunaHost, Request};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tear_host::{Choice, Failure, Hosts, Sent, TestInfo, World};

mod auth_csrf;
mod device_tokens;
mod invite_lifecycle;
mod role_matrix;

pub use auth_csrf::AuthCsrfTest;
pub use device_tokens::DeviceTokenLifecycleTest;
pub use invite_lifecycle::InviteLifecycleTest;
pub use role_matrix::RoleMatrixTest;

/// One model action: a tagged real HTTP request.
///
/// The request fields are flattened at the top level so the host decodes the
/// action directly as a `lunad_tear_host::Request` (which ignores the tag)
/// while the test can still decode its own `kind` from the recorded send.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Act {
    pub kind: String,
    #[serde(flatten)]
    pub request: Request,
}

impl Act {
    pub fn new(kind: impl Into<String>, request: Request) -> Self {
        Self {
            kind: kind.into(),
            request,
        }
    }
}

pub fn assert_status(name: &str, reply: &Value, expected: u16) -> Result<(), Failure> {
    let status = reply["status"].as_u64().unwrap_or(0);
    if status != u64::from(expected) {
        return Err(Failure::assert(
            name,
            format!("expected HTTP {expected}, got {status}: {reply}"),
        ));
    }
    Ok(())
}

pub fn assert_body(name: &str, condition: bool, message: impl Into<String>) -> Result<(), Failure> {
    if condition {
        Ok(())
    } else {
        Err(Failure::assert(name, message))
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

pub fn luna_hosts(host: LunaHost) -> Hosts {
    Hosts::new().host("luna", host)
}

pub fn decode_act(sent: &Sent) -> Result<Act, Failure> {
    sent.decode::<Act>()
}

pub fn send_act(w: &mut World<'_, impl serde::Serialize>, action: Act) -> Result<(), Failure> {
    w.send("luna", action);
    Ok(())
}

pub fn single_choice(action: Act) -> Vec<Choice<Act>> {
    vec![Choice::exact(action)]
}
