//! Per-window watcher threads of a provider session: token expiry (detached only) and the 15 s
//! device poll for billing and stop state. A takeover or a closed window stales the generation and
//! the threads end on their next tick.

use super::{billing, device, http::client, session};
use crate::registry::Viewer;
use std::sync::Arc;
use tauri::{Emitter, EventTarget};
use time::OffsetDateTime;

/// Emit a webview event to one device window only, never a broadcast.
fn emit_to_window<S: serde::Serialize + Clone>(
    handle: &tauri::AppHandle,
    label: &str,
    event: &str,
    payload: S,
) {
    let _ = handle.emit_to(EventTarget::webview_window(label), event, payload);
}

/// Start the watchers for the viewer's current generation.
pub fn start(handle: &tauri::AppHandle, viewer: &Arc<Viewer>, detached: bool) {
    let generation = viewer.generation();
    if detached {
        watch_expiry(handle.clone(), viewer.clone(), generation);
    }
    watch_billing(handle.clone(), viewer.clone(), generation);
}

/// A detached session ends by expiry, not by stdin. Poll the held token (a refresh may extend it)
/// and tell the window to drop the stream once it expires; the window stays until the user
/// closes it.
fn watch_expiry(handle: tauri::AppHandle, viewer: Arc<Viewer>, generation: u64) {
    std::thread::spawn(move || {
        loop {
            let Ok(s) = session::of(&viewer) else { return };
            if session::is_expired(&s.expires_at(), OffsetDateTime::now_utc()) {
                break;
            }
            if !viewer.is_current(generation) {
                return;
            }
            std::thread::sleep(std::time::Duration::from_secs(1));
        }
        if viewer.is_current(generation) {
            emit_to_window(&handle, viewer.label(), "viewer-expired", ());
        }
    });
}

/// Poll the device every 15 s for `stopReason` and `billing.lowBalance`, and tell its window when
/// either changes. The token stays in Rust. 401 and 404 end polling quietly, other failures are
/// logged and retried, and a stopped device ends it after one `viewer-stopped`.
fn watch_billing(handle: tauri::AppHandle, viewer: Arc<Viewer>, generation: u64) {
    std::thread::spawn(move || {
        let mut last_low = false;
        while viewer.is_current(generation) {
            let Ok(s) = session::of(&viewer) else { return };
            let creds = s.credentials();
            let result = tauri::async_runtime::block_on(device::fetch_device(client(), &creds));
            if !viewer.is_current(generation) {
                return;
            }
            match result {
                Err(e) => log::warn!("billing poll failed: {}", e.without_url()),
                Ok((status, body)) => match billing::classify_status(status) {
                    billing::HttpAction::StopQuietly => return,
                    billing::HttpAction::Retry => log::warn!("billing poll got HTTP {status}"),
                    billing::HttpAction::Parse => match billing::parse_device(&body) {
                        Err(e) => log::warn!("billing poll: bad body: {e}"),
                        Ok(snap) => {
                            let decision = billing::decide(last_low, &snap);
                            for emission in decision.emit {
                                match emission {
                                    billing::Emission::Billing(p) => {
                                        last_low = p.low_balance;
                                        emit_to_window(
                                            &handle,
                                            viewer.label(),
                                            "viewer-billing",
                                            p,
                                        );
                                    }
                                    billing::Emission::Stopped(p) => {
                                        emit_to_window(
                                            &handle,
                                            viewer.label(),
                                            "viewer-stopped",
                                            p,
                                        );
                                    }
                                }
                            }
                            if decision.done {
                                return;
                            }
                        }
                    },
                },
            }
            for _ in 0..billing::POLL_INTERVAL_SECS {
                if !viewer.is_current(generation) {
                    return;
                }
                std::thread::sleep(std::time::Duration::from_secs(1));
            }
        }
    });
}
