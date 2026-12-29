//! Standalone test-fleet launcher for scripts/groups-bench/cross-device-bots-check.mjs.
//! Copied into mousse-net's crates/mousse-helper/tests/bench_fleet.rs on the CI runner only.
//!
//! Starts the real PlusStandIn, TestIssuerStandIn, and one hosted mousse-relay (Fleet::start(1)).
//! Protocol (newline-delimited JSON on stdin/stdout):
//!   1. stdin:  {"origin":"http://127.0.0.1:<proxyPort>"}
//!      stdout: {"standinUrl":"http://127.0.0.1:<standinPort>","relayCount":1}
//!   2. stdin:  {"approve":"<code>"}
//!      stdout: {"approved":true|false}
//!   3. stdin:  {"stop":true} (or EOF)
//!      exits cleanly.

#[path = "common/hosted.rs"]
mod hosted;
#[path = "../../mousse-relay-plus/tests/support/test_issuer_standin.rs"]
mod test_issuer_standin;
mod common;

use std::io::{self, BufRead, Write};

use common::plus_standin::ReturnLinks;
use hosted::Fleet;
use serde_json::{json, Value};

fn emit(value: Value) {
    let mut out = io::stdout().lock();
    let _ = writeln!(out, "{value}");
    let _ = out.flush();
}

#[test]
#[ignore]
fn run_bench_fleet() {
    let fleet = Fleet::start(1);
    // Match scripts/groups-bench/plus.mjs: typed-code sign-in flow.
    fleet.plus.set_return_links(ReturnLinks::NoBrowserUrl);

    let stdin = io::stdin();
    let mut lines = stdin.lock().lines();

    let Some(Ok(first)) = lines.next() else {
        return;
    };
    let config: Value = serde_json::from_str(&first).expect("first line must be JSON");
    if let Some(origin) = config["origin"].as_str() {
        fleet.plus.set_origin(origin.to_owned());
    }

    emit(json!({
        "standinUrl": fleet.plus.url(),
        "relayCount": fleet.relays.len()
    }));

    for line in lines {
        let Ok(raw) = line else { break };
        if raw.trim().is_empty() {
            continue;
        }
        let Ok(cmd) = serde_json::from_str::<Value>(&raw) else {
            emit(json!({ "error": "invalid_json" }));
            continue;
        };
        if cmd["stop"] == json!(true) {
            break;
        }
        if let Some(code) = cmd["approve"].as_str() {
            let approved = fleet.plus.approve(code).is_some();
            emit(json!({ "approved": approved }));
            continue;
        }
        emit(json!({ "error": "unknown_command" }));
    }
}
