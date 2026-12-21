//! The dashboard window (label `dashboard`): every lease on this machine, live, with start / view /
//! release. All of it goes through the `warden` CLI (`cli.rs`); `commands.rs` is the webview's API.

pub mod cli;
pub mod commands;

use cli::Cli;
use std::path::PathBuf;
use std::process::Child;
use std::sync::Mutex;

/// Managed state: the located CLI (looked up again while missing) and the one `events --follow`.
pub struct Dashboard {
    cli: Mutex<Option<Cli>>,
    watcher: Mutex<Option<Child>>,
    /// This executable, handed to the CLI as `WARDEN_VIEWER_PATH` so views open in this app.
    pub viewer: Option<PathBuf>,
}

impl Dashboard {
    pub fn new() -> Self {
        Self {
            cli: Mutex::new(None),
            watcher: Mutex::new(None),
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

    /// Replace the running watcher (a reload subscribes again), killing the old one.
    pub fn set_watcher(&self, child: Option<Child>) {
        let mut slot = self.watcher.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(mut old) = slot.take() {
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
