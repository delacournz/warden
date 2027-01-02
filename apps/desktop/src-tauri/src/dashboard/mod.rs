//! The dashboard window (label `dashboard`): every lease on this machine, live, with start / view /
//! release. All of it goes through the `warden` CLI (`cli.rs`); `commands.rs` is the webview's API.

pub mod claim;
pub mod cli;
pub mod commands;
pub mod wsl;

use cli::Cli;
use std::path::PathBuf;
use std::process::Child;
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// How often leases only heartbeats keep are beaten: well inside the 5 minutes a bare claim may live.
const BEAT_EVERY: Duration = Duration::from_secs(60);

/// Managed state: the located CLI (looked up again while missing) and the one `events --follow`.
pub struct Dashboard {
    cli: Mutex<Option<Cli>>,
    watcher: Mutex<Option<Child>>,
    beaten: Mutex<Option<Instant>>,
    /// This executable, handed to the CLI as `WARDEN_VIEWER_PATH` so views open in this app.
    pub viewer: Option<PathBuf>,
}

impl Dashboard {
    pub fn new() -> Self {
        Self {
            cli: Mutex::new(None),
            watcher: Mutex::new(None),
            beaten: Mutex::new(None),
            viewer: std::env::current_exe().ok(),
        }
    }

    pub fn cli(&self) -> Option<Cli> {
        let mut slot = self.cli.lock().unwrap_or_else(|e| e.into_inner());
        if slot.is_none() {
            *slot = cli::locate();
        }
        slot.clone()
    }

    /// The cached CLI failed to start (uninstalled, worktree deleted): look it up again next time.
    pub fn forget_cli(&self) {
        *self.cli.lock().unwrap_or_else(|e| e.into_inner()) = None;
    }

    /// Heartbeat the dashboard's own leases in `ls` when their owner is a session id, not this app's pid (WSL), so they
    /// live as long as the app does here as elsewhere. At most once a minute.
    pub fn beat(&self, cli: &Cli, ls: &serde_json::Value) {
        let Some(session) = cli.session() else {
            return;
        };
        let ids = cli::leases_to_beat(ls, &session);
        let mut beaten = self.beaten.lock().unwrap_or_else(|e| e.into_inner());
        if ids.is_empty() || beaten.is_some_and(|at| at.elapsed() < BEAT_EVERY) {
            return;
        }
        *beaten = Some(Instant::now());
        drop(beaten);
        let mut args = vec!["heartbeat"];
        args.extend(ids.iter().map(String::as_str));
        args.push("--json");
        if let Err(e) = cli.poll_json(&args) {
            log::warn!("could not keep the dashboard's leases alive: {}", e.message);
        }
    }

    /// Replace the running watcher (a reload subscribes again), killing the old one.
    pub fn set_watcher(&self, child: Option<Child>) {
        let mut slot = self.watcher.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(mut old) = slot.take() {
            // under WSL the command behind `wsl.exe` ends on this, not on the kill
            drop(old.stdin.take());
            let _ = old.kill();
            let _ = old.wait();
        }
        *slot = child;
    }

    /// The dashboard closed or the app is exiting: no `warden events --follow` left behind.
    pub fn stop(&self) {
        self.set_watcher(None);
    }
}
