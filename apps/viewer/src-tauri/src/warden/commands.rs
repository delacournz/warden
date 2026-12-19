//! The `warden` kind's commands: subscribe to the publisher's signalling, send the page's back, and
//! save a screenshot the page grabbed from the `<video>`.

use super::WardenSession;
use crate::commands::{save_png, viewer_for, ApiError, CmdResult};
use crate::registry::Registry;
use crate::session::Event;
use serde::Serialize;
use serde_json::Value;
use std::sync::Arc;
use tauri::ipc::{Channel, InvokeBody, Request};
use tauri::State;

/// The calling window's warden session, or `NO_SESSION` / `WRONG_KIND`.
fn warden_for(registry: &Registry, label: &str) -> CmdResult<Arc<WardenSession>> {
    viewer_for(registry, label)?
        .session()
        .into_any()
        .downcast::<WardenSession>()
        .map_err(|_| ApiError::new("WRONG_KIND", "this window is not a warden session"))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Subscribed {
    /// RTCIceServer[] for the page's peer (it is the peer, so it needs them).
    ice_servers: Value,
}

/// Every signalling line so far, then each new one, on `on_signal`. Answers with the ICE servers.
#[tauri::command]
pub fn warden_subscribe(
    window: tauri::WebviewWindow,
    registry: State<'_, Arc<Registry>>,
    on_signal: Channel<Value>,
) -> CmdResult<Subscribed> {
    let session = warden_for(&registry, window.label())?;
    session.subscribe(Box::new(move |line| on_signal.send(line.clone()).is_ok()));
    Ok(Subscribed {
        ice_servers: session.ice_servers(),
    })
}

/// A line for the publisher (`answer`, `candidate`, `end-of-candidates`, `close`), out to the CLI.
#[tauri::command]
pub fn warden_signal(
    window: tauri::WebviewWindow,
    registry: State<'_, Arc<Registry>>,
    data: Value,
) -> CmdResult<()> {
    let viewer = viewer_for(&registry, window.label())?;
    warden_for(&registry, window.label())?;
    WardenSession::outbound(&data).map_err(|e| ApiError::new("BAD_SIGNAL", e))?;
    viewer.send(&Event::Signal { data: &data });
    Ok(())
}

/// The PNG bytes are the raw request body, its file name the `x-name` header. Returns the saved
/// path, or null when the save panel was cancelled.
#[tauri::command]
pub async fn warden_save_screenshot(
    app: tauri::AppHandle,
    request: Request<'_>,
) -> CmdResult<Option<String>> {
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err(ApiError::new(
            "BAD_BODY",
            "expected the PNG bytes as the body",
        ));
    };
    let name = request
        .headers()
        .get("x-name")
        .and_then(|v| v.to_str().ok())
        .filter(|n| !n.is_empty() && !n.contains(['/', '\\']))
        .unwrap_or("screenshot.png")
        .to_string();
    save_png(&app, name, bytes.clone()).await
}
