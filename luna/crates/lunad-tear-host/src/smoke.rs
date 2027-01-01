//! A tiny guard test that the seeded Tear host and its real HTTP router work.

use lunad_tear_host::{ADMIN_ID, LunaHost, MEMBER_ID, Request};
use serde_json::Value;
use tear_host::{Choice, Failure, Hosts, Sent, Test, TestInfo, World};

pub struct HostSmokeTest;

impl Test for HostSmokeTest {
    type State = ();
    type Action = Request;

    fn info(&self) -> TestInfo {
        TestInfo {
            id: "host-smoke".to_owned(),
            description: Some("seeded Admin and Member sessions reach lunad's API".to_owned()),
            max_steps: Some(2),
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
        vec![
            Choice::exact(Request::get("/api/v1/auth/me").as_client("admin")),
            Choice::exact(Request::get("/api/v1/auth/me").as_client("member")),
        ]
    }

    fn act(&self, w: &mut World<'_, ()>, action: Request) -> Result<(), Failure> {
        w.send("luna", action);
        Ok(())
    }

    fn reply(&self, _w: &mut World<'_, ()>, sent: &Sent, reply: Value) -> Result<(), Failure> {
        let client = sent.decode::<Request>()?.client.unwrap_or_default();
        let expected = if client == "admin" {
            ADMIN_ID
        } else {
            MEMBER_ID
        };
        if reply["status"] != 200 {
            return Err(Failure::assert(
                "me-status",
                format!("{client} got HTTP {}: {reply}", reply["status"]),
            ));
        }
        let body = &reply["body"];
        if body["id"] != expected {
            return Err(Failure::assert(
                "me-id",
                format!("{client} resolved to {} instead of {expected}", body["id"]),
            ));
        }
        Ok(())
    }
}
