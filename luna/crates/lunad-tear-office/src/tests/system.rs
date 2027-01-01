//! Health, storage, network, updates and fresh-setup gates.

use lunad_tear_host::{LunaHost, Method, Request};
use serde::Serialize;
use serde_json::{Value, json};
use tear_host::{Choice, Failure, Hosts, Sent, Test, TestInfo, World};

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
    if reply["body"]["error"].as_str().unwrap_or("").is_empty() {
        return Err(Failure::assert(
            "error-body",
            format!("step {step}: refusal has no error message: {reply}"),
        ));
    }
    Ok(())
}

pub struct HealthStorage;

#[derive(Default, Serialize)]
pub struct HealthState {
    next: usize,
    current: usize,
}

impl Test for HealthStorage {
    type State = HealthState;
    type Action = Request;

    fn info(&self) -> TestInfo {
        info(
            "health-storage",
            "health/version endpoints, auth status, storage read/cleanup and health check roles",
            10,
        )
    }

    fn hosts(&self) -> Hosts {
        Hosts::new().host("luna", LunaHost::seeded())
    }

    fn state(&self) -> HealthState {
        HealthState::default()
    }

    fn choices(&self, w: &World<'_, HealthState>) -> Vec<Choice<Request>> {
        let req = match w.state.next {
            0 => Request::get("/health").as_client("anon"),
            1 => Request::get("/api/v1/health").as_client("anon"),
            2 => Request::get("/api/v1/auth/status").as_client("anon"),
            3 => Request::get("/api/v1/system/storage").as_client("member"),
            4 => Request::get("/api/v1/system/storage").as_client("admin"),
            5 => Request::new(Method::Post, "/api/v1/system/storage/cleanup").as_client("member"),
            6 => Request::new(Method::Post, "/api/v1/system/storage/cleanup").as_client("admin"),
            7 => Request::get("/api/v1/system/health/check").as_client("member"),
            8 => Request::get("/api/v1/system/health/check").as_client("admin"),
            9 => {
                Request::new(Method::Post, "/api/v1/system/health/check/refresh").as_client("admin")
            }
            _ => return Vec::new(),
        };
        vec![Choice::exact(req)]
    }

    fn act(&self, w: &mut World<'_, HealthState>, action: Request) -> Result<(), Failure> {
        w.state.current = w.state.next;
        w.state.next += 1;
        w.send("luna", action);
        Ok(())
    }

    fn reply(
        &self,
        w: &mut World<'_, HealthState>,
        _sent: &Sent,
        reply: Value,
    ) -> Result<(), Failure> {
        let step = w.state.current;
        match step {
            0 | 1 => {
                expect_status(step, &reply, 200)?;
                let body = &reply["body"];
                let version = body["api"]["version"].as_u64().unwrap_or(0);
                let oldest = body["api"]["oldest_supported"].as_u64().unwrap_or(0);
                if body["status"] != "ok"
                    || body["product"] != "Luna"
                    || version != 1
                    || oldest == 0
                    || oldest > version
                    || !body["version"].is_string()
                    || !body["uptime_seconds"].is_u64()
                {
                    return Err(Failure::assert(
                        "health-shape",
                        format!("unexpected health body: {body}"),
                    ));
                }
            }
            2 => {
                expect_status(step, &reply, 200)?;
                let body = &reply["body"];
                if body["has_admin"] != true
                    || body["setup_off_lan"] != false
                    || !body["connect_state"].is_string()
                    || body["connect_active"] != false
                {
                    return Err(Failure::assert(
                        "auth-status",
                        format!("unexpected auth status: {body}"),
                    ));
                }
            }
            3 | 5 | 7 => {
                expect_error(step, &reply, 403)?;
            }
            4 => {
                expect_status(step, &reply, 200)?;
                let body = &reply["body"];
                if !body["total_bytes"].is_u64() || !body["items"].is_array() {
                    return Err(Failure::assert(
                        "storage-shape",
                        format!("unexpected storage body: {body}"),
                    ));
                }
            }
            6 => {
                expect_status(step, &reply, 200)?;
                let body = &reply["body"];
                if !body["freed_bytes"].is_u64() || !body["cleared"].is_array() {
                    return Err(Failure::assert(
                        "cleanup-shape",
                        format!("unexpected cleanup body: {body}"),
                    ));
                }
            }
            8 | 9 => {
                let status = reply["status"].as_u64().unwrap_or(0);
                if status != 200 && status != 503 {
                    return Err(Failure::assert(
                        "health-check-status",
                        format!("step {step}: expected 200 or 503, got {status}: {reply}"),
                    ));
                }
                let body = &reply["body"];
                if !body["overall_pass"].is_boolean()
                    || !body["checks"]["database"].is_object()
                    || !body["checks"]["disk_space"].is_object()
                    || !body["summary"].is_object()
                {
                    return Err(Failure::assert(
                        "health-check-shape",
                        format!("unexpected comprehensive health body: {body}"),
                    ));
                }
            }
            _ => {}
        }
        Ok(())
    }
}

pub struct NetworkUpdates;

#[derive(Default, Serialize)]
pub struct NetworkState {
    next: usize,
    current: usize,
}

impl Test for NetworkUpdates {
    type State = NetworkState;
    type Action = Request;

    fn info(&self) -> TestInfo {
        info(
            "network-updates",
            "network status/addresses role shapes and offline-safe update preferences",
            12,
        )
    }

    fn hosts(&self) -> Hosts {
        Hosts::new().host("luna", LunaHost::seeded())
    }

    fn state(&self) -> NetworkState {
        NetworkState::default()
    }

    fn choices(&self, w: &World<'_, NetworkState>) -> Vec<Choice<Request>> {
        let req = match w.state.next {
            0 => Request::get("/api/v1/network/status").as_client("anon"),
            1 => Request::get("/api/v1/network/status").as_client("member"),
            2 => Request::get("/api/v1/network/status").as_client("admin"),
            3 => Request::get("/api/v1/network/addresses").as_client("admin"),
            4 => Request::get("/api/v1/system/updates/source").as_client("member"),
            5 => Request::get("/api/v1/system/updates/source").as_client("admin"),
            6 => Request::put(
                "/api/v1/system/updates/automatic",
                json!({ "enabled": false }),
            )
            .as_client("member"),
            7 => Request::put(
                "/api/v1/system/updates/automatic",
                json!({ "enabled": false }),
            )
            .as_client("admin"),
            8 => Request::put(
                "/api/v1/system/updates/source",
                json!({ "channel": "nightly" }),
            )
            .as_client("admin"),
            9 => Request::new(Method::Post, "/api/v1/system/updates/delay").as_client("admin"),
            10 => Request::new(Method::Post, "/api/v1/system/updates/skip").as_client("admin"),
            11 => Request::get("/api/v1/network/addresses").as_client("member"),
            _ => return Vec::new(),
        };
        vec![Choice::exact(req)]
    }

    fn act(&self, w: &mut World<'_, NetworkState>, action: Request) -> Result<(), Failure> {
        w.state.current = w.state.next;
        w.state.next += 1;
        w.send("luna", action);
        Ok(())
    }

    fn reply(
        &self,
        w: &mut World<'_, NetworkState>,
        _sent: &Sent,
        reply: Value,
    ) -> Result<(), Failure> {
        let step = w.state.current;
        match step {
            0 => {
                expect_error(step, &reply, 401)?;
            }
            1 => {
                expect_status(step, &reply, 200)?;
                let body = &reply["body"];
                if body.get("interfaces").is_some()
                    || body.get("ipv4").is_some()
                    || !body["ethernet_connected"].is_boolean()
                    || !body["has_default_route"].is_boolean()
                {
                    return Err(Failure::assert(
                        "member-network-shape",
                        format!("member saw interface details or missed summary: {body}"),
                    ));
                }
            }
            2 => {
                expect_status(step, &reply, 200)?;
                let body = &reply["body"];
                if !body["interfaces"].is_array() || !body["ipv4"].is_array() {
                    return Err(Failure::assert(
                        "admin-network-shape",
                        format!("admin network status missing interface details: {body}"),
                    ));
                }
            }
            3 => {
                expect_status(step, &reply, 200)?;
                let body = &reply["body"];
                if !body["lan_blocked"].is_boolean()
                    || !body["local"].is_array()
                    || !body["remote"].is_null()
                {
                    return Err(Failure::assert(
                        "addresses-shape",
                        format!("unexpected addresses body: {body}"),
                    ));
                }
            }
            4 => {
                expect_error(step, &reply, 403)?;
            }
            5 => {
                expect_status(step, &reply, 200)?;
                let body = &reply["body"];
                if !body["feed_url"].is_string()
                    || !body["channel"].is_string()
                    || !body["effective_keys"].is_array()
                    || !body["default_keys"].is_boolean()
                {
                    return Err(Failure::assert(
                        "update-source-shape",
                        format!("unexpected update source: {body}"),
                    ));
                }
            }
            6 => {
                expect_error(step, &reply, 403)?;
            }
            7 => {
                expect_status(step, &reply, 200)?;
                let body = &reply["body"];
                if body["ok"] != true
                    || body["automatic"] != false
                    || !body["quiet_hours"].is_object()
                {
                    return Err(Failure::assert(
                        "automatic-offline",
                        format!("unexpected automatic-offline response: {body}"),
                    ));
                }
            }
            8 => {
                expect_error(step, &reply, 400)?;
            }
            9 => {
                expect_status(step, &reply, 200)?;
                let body = &reply["body"];
                if body["ok"] != true || body["automatic"] != false {
                    return Err(Failure::assert(
                        "delay-offline",
                        format!("unexpected delay response: {body}"),
                    ));
                }
            }
            10 => {
                expect_error(step, &reply, 400)?;
            }
            11 => {
                expect_status(step, &reply, 200)?;
                let local = reply["body"]["local"]
                    .as_array()
                    .cloned()
                    .unwrap_or_default();
                if local.is_empty() || local.iter().any(|entry| entry["host"] != "luna.local") {
                    return Err(Failure::assert(
                        "member-addresses",
                        format!("member addresses leaked interface names: {}", reply["body"]),
                    ));
                }
            }
            _ => {}
        }
        Ok(())
    }
}

pub struct FreshSetupGates;

#[derive(Default, Serialize)]
pub struct FreshState {
    next: usize,
    current: usize,
}

impl Test for FreshSetupGates {
    type State = FreshState;
    type Action = Request;

    fn info(&self) -> TestInfo {
        info(
            "fresh-setup-gates",
            "fresh Luna exposes setup/network/health publicly and keeps data routes closed",
            6,
        )
    }

    fn hosts(&self) -> Hosts {
        Hosts::new().host("luna", LunaHost::fresh())
    }

    fn state(&self) -> FreshState {
        FreshState::default()
    }

    fn choices(&self, w: &World<'_, FreshState>) -> Vec<Choice<Request>> {
        let req = match w.state.next {
            0 => Request::get("/api/v1/auth/status").as_client("anon"),
            1 => Request::get("/api/v1/network/status").as_client("anon"),
            2 => Request::get("/api/v1/network/addresses").as_client("anon"),
            3 => Request::get("/api/v1/me/notices").as_client("anon"),
            4 => Request::get("/health").as_client("anon"),
            5 => Request::get("/api/v1/system/storage").as_client("anon"),
            _ => return Vec::new(),
        };
        vec![Choice::exact(req)]
    }

    fn act(&self, w: &mut World<'_, FreshState>, action: Request) -> Result<(), Failure> {
        w.state.current = w.state.next;
        w.state.next += 1;
        w.send("luna", action);
        Ok(())
    }

    fn reply(
        &self,
        w: &mut World<'_, FreshState>,
        _sent: &Sent,
        reply: Value,
    ) -> Result<(), Failure> {
        let step = w.state.current;
        match step {
            0 => {
                expect_status(step, &reply, 200)?;
                let body = &reply["body"];
                if body["has_admin"] != false || body["setup_off_lan"] != false {
                    return Err(Failure::assert(
                        "fresh-status",
                        format!("unexpected fresh auth status: {body}"),
                    ));
                }
            }
            1 => {
                expect_status(step, &reply, 200)?;
                if !reply["body"]["ethernet_connected"].is_boolean()
                    || !reply["body"]["has_default_route"].is_boolean()
                    || reply["body"].get("interfaces").is_some()
                {
                    return Err(Failure::assert(
                        "fresh-network",
                        format!("unexpected fresh network status: {}", reply["body"]),
                    ));
                }
            }
            2 => {
                expect_status(step, &reply, 200)?;
                if !reply["body"]["local"].is_array() {
                    return Err(Failure::assert(
                        "fresh-addresses",
                        format!("unexpected fresh addresses: {}", reply["body"]),
                    ));
                }
            }
            3 | 5 => {
                expect_error(step, &reply, 401)?;
            }
            4 => {
                expect_status(step, &reply, 200)?;
                if reply["body"]["status"] != "ok" {
                    return Err(Failure::assert(
                        "fresh-health",
                        format!("unexpected fresh health: {}", reply["body"]),
                    ));
                }
            }
            _ => {}
        }
        Ok(())
    }
}
