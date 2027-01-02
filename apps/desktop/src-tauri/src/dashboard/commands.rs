//! The dashboard's commands. Each refuses any window but `dashboard`, and runs the CLI off the
//! runtime workers. Errors are `{code, message}`; a CLI failure carries the CLI's own code.

use super::claim::{claim_args, Place};
use super::cli::{valid_lease_id, view_args, view_failure, Cli, View};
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
            if cfg!(windows) {
                "no warden found in WSL: install it there, then run warden desktop once in that shell"
            } else {
                "warden isn't installed for this user: install it, then run warden desktop once"
            },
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

/// Start `warden view <id>` and reap it on its own thread: it runs as long as its window. One that
/// fails (no video path to the device) opens nothing, so the dashboard is told why (`dashboard:view-failed`).
fn spawn_view(app: &AppHandle, state: &Dashboard, cli: &Cli, view: View) -> CmdResult<()> {
    let child = cli
        .command(
            &view_args(&view, std::env::consts::OS),
            state.viewer.as_deref(),
        )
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
    /// set where that owner is `{kind:"agent", sessionId}` instead (the CLI runs in WSL)
    session: Option<String>,
    /// `macos`, `windows` or `linux`: only a Mac runs iOS simulators itself
    os: &'static str,
}

#[tauri::command]
pub async fn dashboard_status(
    window: tauri::WebviewWindow,
    state: DashboardState<'_>,
) -> CmdResult<Status> {
    only_dashboard(&window)?;
    let state = state.inner().clone();
    blocking(&state.clone(), move || {
        let cli = state.cli();
        Ok(Status {
            found: cli.is_some(),
            pid: std::process::id(),
            session: cli.and_then(|c| c.session()),
            os: std::env::consts::OS,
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
        let cli = cli_of(&state)?;
        let ls = cli.poll_json(&["ls", "--json"])?;
        state.beat(&cli, &ls);
        Ok(ls)
    })
    .await
}

/// What the New session dialog offers: `warden host ls --json` as `hosts`, and `warden billing --json` as `billing`
/// for the prices, null when it cannot be read (signed out).
#[tauri::command]
pub async fn dashboard_places(
    window: tauri::WebviewWindow,
    state: DashboardState<'_>,
) -> CmdResult<Value> {
    only_dashboard(&window)?;
    let state = state.inner().clone();
    blocking(&state.clone(), move || {
        let cli = cli_of(&state)?;
        let other = cli.clone();
        let billing = std::thread::spawn(move || other.poll_json(&["billing", "--json"]).ok());
        let hosts = cli.poll_json(&["host", "ls", "--json"])?;
        let billing = billing.join().ok().flatten();
        Ok(serde_json::json!({ "hosts": hosts, "billing": billing }))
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
            .follow(&["events", "--follow", "--json"])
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

/// `warden claim <platform> --json` at `place`, telling `on_progress` each line it prints meanwhile (a Warden Mac can
/// take minutes to start), then `warden view <id> --release` for each lease: the window
/// owns the session: closing it asks, and ending it without an answer releases the lease. Answers with the claim's JSON.
#[tauri::command]
pub async fn dashboard_claim(
    window: tauri::WebviewWindow,
    state: DashboardState<'_>,
    platform: String,
    place: Place,
    on_progress: Channel<String>,
) -> CmdResult<Value> {
    only_dashboard(&window)?;
    let args = claim_args(&platform, &place).map_err(|e| ApiError::new("BAD_PLACE", e))?;
    let app = window.app_handle().clone();
    let state = state.inner().clone();
    blocking(&state.clone(), move || {
        let cli = cli_of(&state)?;
        let args: Vec<&str> = args.iter().map(String::as_str).collect();
        let doc = cli.run_json_saying(&args, move |line| {
            let _ = on_progress.send(line.to_string());
        })?;
        let ids = doc
            .get("leases")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|l| l.get("leaseId").and_then(Value::as_str))
            .filter(|id| valid_lease_id(id));
        for id in ids {
            let view = View {
                lease_id: id,
                release: true,
                local: place == Place::Local,
            };
            spawn_view(&app, &state, &cli, view)?;
        }
        Ok(doc)
    })
    .await
}

/// `warden view <id>`: opens (or focuses) that device's window in this app. `release` (a lease the dashboard
/// took) adds `--release`: this view takes over the one `dashboard_claim` opened, and a taken-over view keeps
/// the lease, so without it a view that ends with no answer would no longer release it. `local`: the device is on
/// this machine (`view_args`).
#[tauri::command]
pub async fn dashboard_view(
    window: tauri::WebviewWindow,
    state: DashboardState<'_>,
    lease_id: String,
    release: bool,
    local: bool,
) -> CmdResult<()> {
    only_dashboard(&window)?;
    if !valid_lease_id(&lease_id) {
        return Err(ApiError::new("BAD_LEASE", "not a lease id"));
    }
    let app = window.app_handle().clone();
    let state = state.inner().clone();
    blocking(&state.clone(), move || {
        let view = View {
            lease_id: &lease_id,
            release,
            local,
        };
        spawn_view(&app, &state, &cli_of(&state)?, view)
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
