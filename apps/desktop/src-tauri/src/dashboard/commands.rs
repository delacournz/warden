//! The dashboard's commands. Each refuses any window but `dashboard`, and runs the CLI off the
//! runtime workers. Errors are `{code, message}`; a CLI failure carries the CLI's own code.

use super::cli::{valid_lease_id, view_failure, Cli};
use super::Dashboard;
use crate::commands::{ApiError, CmdResult};
use crate::host::DASHBOARD_LABEL;
use serde::Serialize;
use serde_json::Value;
use std::io::BufRead;
use std::process::Stdio;
use std::sync::Arc;
use tauri::ipc::Channel;
use tauri::{AppHandle, Emitter, Manager, State};

type DashboardState<'a> = State<'a, Arc<Dashboard>>;

fn only_dashboard(window: &tauri::WebviewWindow) -> CmdResult<()> {
    if window.label() == DASHBOARD_LABEL {
        Ok(())
    } else {
        Err(ApiError::new(
            "NOT_DASHBOARD",
            "only the dashboard window can do this",
        ))
    }
}

fn cli_of(state: &Dashboard) -> CmdResult<Cli> {
    state.cli().ok_or_else(|| {
        ApiError::new(
            "CLI_MISSING",
            "warden isn't installed for this user: install it, then run warden desktop once",
        )
    })
}

/// Run `f` off the runtime workers. A CLI that could not be started is forgotten, so the next call
/// looks it up again (a reinstall or a fresh `warden desktop` fixes it without restarting the app).
async fn blocking<T: Send + 'static>(
    state: &Arc<Dashboard>,
    f: impl FnOnce() -> CmdResult<T> + Send + 'static,
) -> CmdResult<T> {
    let result = tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|e| ApiError::new("INTERNAL", e.to_string()))?;
    if matches!(&result, Err(e) if e.code == "CLI_MISSING") {
        state.forget_cli();
    }
    result
}

/// Start `warden view <id> [--release]` and reap it on its own thread: it runs as long as its window. One that
/// fails (no video path to the device) opens nothing, so the dashboard is told why (`dashboard:view-failed`).
fn spawn_view(
    app: &AppHandle,
    state: &Dashboard,
    cli: &Cli,
    lease_id: &str,
    release: bool,
) -> CmdResult<()> {
    let mut args = vec!["view", lease_id];
    if release {
        args.push("--release");
    }
    let child = cli
        .command(&args, state.viewer.as_deref())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| ApiError::new("CLI_MISSING", format!("could not run warden view: {e}")))?;
    let app = app.clone();
    std::thread::spawn(move || {
        let Ok(out) = child.wait_with_output() else {
            return;
        };
        if let Some(why) = view_failure(out.status.code(), &out.stderr) {
            let _ = app.emit_to(DASHBOARD_LABEL, "dashboard:view-failed", why);
        }
    });
    Ok(())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    /// a `warden` was found to drive
    found: bool,
    /// this app's pid: a lease the dashboard took is owned by `{kind:"user", pid}` with it
    pid: u32,
}

#[tauri::command]
pub async fn dashboard_status(
    window: tauri::WebviewWindow,
    state: DashboardState<'_>,
) -> CmdResult<Status> {
    only_dashboard(&window)?;
    let state = state.inner().clone();
    blocking(&state.clone(), move || {
        Ok(Status {
            found: state.cli().is_some(),
            pid: std::process::id(),
        })
    })
    .await
}

/// `warden ls --json`.
#[tauri::command]
pub async fn dashboard_leases(
    window: tauri::WebviewWindow,
    state: DashboardState<'_>,
) -> CmdResult<Value> {
    only_dashboard(&window)?;
    let state = state.inner().clone();
    blocking(&state.clone(), move || {
        cli_of(&state)?.poll_json(&["ls", "--json"])
    })
    .await
}

/// `warden events --follow --json`: each event on `on_event`, then `{"watch":"ended"}` if it stops.
/// One watcher at a time; subscribing again replaces it.
#[tauri::command]
pub async fn dashboard_watch(
    window: tauri::WebviewWindow,
    state: DashboardState<'_>,
    on_event: Channel<Value>,
) -> CmdResult<()> {
    only_dashboard(&window)?;
    let state = state.inner().clone();
    blocking(&state.clone(), move || {
        let cli = cli_of(&state)?;
        let mut child = cli
            .background(&["events", "--follow", "--json"])
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| {
                ApiError::new("CLI_MISSING", format!("could not run warden events: {e}"))
            })?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| ApiError::new("INTERNAL", "no stdout"))?;
        state.set_watcher(Some(child));
        let owner = state.clone();
        std::thread::spawn(move || {
            for line in std::io::BufReader::new(stdout).lines() {
                let Ok(line) = line else { break };
                let Ok(event) = serde_json::from_str::<Value>(&line) else {
                    continue;
                };
                if on_event.send(event).is_err() {
                    owner.stop();
                    return;
                }
            }
            let _ = on_event.send(serde_json::json!({ "watch": "ended" }));
        });
        Ok(())
    })
    .await
}

/// `warden claim <platform> --json`, then `warden view <id> --release` for each lease: the window
/// owns the session: closing it asks, and ending it without an answer releases the lease. Answers with the claim's JSON.
#[tauri::command]
pub async fn dashboard_claim(
    window: tauri::WebviewWindow,
    state: DashboardState<'_>,
    platform: String,
) -> CmdResult<Value> {
    only_dashboard(&window)?;
    if platform != "ios" && platform != "android" {
        return Err(ApiError::new("BAD_PLATFORM", "platform is ios or android"));
    }
    let app = window.app_handle().clone();
    let state = state.inner().clone();
    blocking(&state.clone(), move || {
        let cli = cli_of(&state)?;
        let doc = cli.run_json(&["claim", &platform, "--json"], None)?;
        let ids = doc
            .get("leases")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|l| l.get("leaseId").and_then(Value::as_str))
            .filter(|id| valid_lease_id(id));
        for id in ids {
            spawn_view(&app, &state, &cli, id, true)?;
        }
        Ok(doc)
    })
    .await
}

/// `warden view <id>`: opens (or focuses) that device's window in this app. `release` (a lease the dashboard
/// took) adds `--release`: this view takes over the one `dashboard_claim` opened, and a taken-over view keeps
/// the lease, so without it a view that ends with no answer would no longer release it.
#[tauri::command]
pub async fn dashboard_view(
    window: tauri::WebviewWindow,
    state: DashboardState<'_>,
    lease_id: String,
    release: bool,
) -> CmdResult<()> {
    only_dashboard(&window)?;
    if !valid_lease_id(&lease_id) {
        return Err(ApiError::new("BAD_LEASE", "not a lease id"));
    }
    let app = window.app_handle().clone();
    let state = state.inner().clone();
    blocking(&state.clone(), move || {
        spawn_view(&app, &state, &cli_of(&state)?, &lease_id, release)
    })
    .await
}

/// `warden release <id> --json`. The page confirms first when the lease is not the dashboard's.
#[tauri::command]
pub async fn dashboard_release(
    window: tauri::WebviewWindow,
    state: DashboardState<'_>,
    lease_id: String,
) -> CmdResult<Value> {
    only_dashboard(&window)?;
    if !valid_lease_id(&lease_id) {
        return Err(ApiError::new("BAD_LEASE", "not a lease id"));
    }
    let state = state.inner().clone();
    blocking(&state.clone(), move || {
        cli_of(&state)?.run_json(&["release", &lease_id, "--json"], None)
    })
    .await
}
