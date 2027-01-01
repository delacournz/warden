//! The `warden` kind's commands: subscribe to the publisher's signalling, send the page's back, and
//! save a screenshot the page grabbed from the `<video>`.

use super::WardenSession;
use crate::commands::{save_file, save_png, viewer_for, ApiError, CmdResult};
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

/// Close from the window's prompt: the answer goes to the CLI (`release` = shut the device down and
/// end its lease, else keep both), then this window closes and the host's `Destroyed` handler ends
/// the relay.
#[tauri::command]
pub fn warden_close(
    window: tauri::WebviewWindow,
    registry: State<'_, Arc<Registry>>,
    release: bool,
) -> CmdResult<()> {
    let viewer = viewer_for(&registry, window.label())?;
    warden_for(&registry, window.label())?;
    viewer.send(&Event::Close { release });
    window
        .destroy()
        .map_err(|e| ApiError::new("WINDOW", e.to_string()))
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

/// The extension of a recording name when it is one we save (`mp4` / `webm`), lower-cased.
fn recording_ext(name: &str) -> Option<&'static str> {
    match name.rsplit_once('.')?.1.to_ascii_lowercase().as_str() {
        "mp4" => Some("mp4"),
        "webm" => Some("webm"),
        _ => None,
    }
}

/// The video bytes are the raw request body, its file name the `x-name` header (`.mp4` or
/// `.webm`, else `BAD_NAME`). Returns the saved path, or null when the save panel was cancelled.
#[tauri::command]
pub async fn warden_save_recording(
    app: tauri::AppHandle,
    request: Request<'_>,
) -> CmdResult<Option<String>> {
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err(ApiError::new(
            "BAD_BODY",
            "expected the video bytes as the body",
        ));
    };
    let name = request
        .headers()
        .get("x-name")
        .and_then(|v| v.to_str().ok())
        .filter(|n| !n.is_empty() && !n.contains(['/', '\\']))
        .ok_or_else(|| ApiError::new("BAD_NAME", "x-name must be a plain file name"))?
        .to_string();
    let ext = recording_ext(&name)
        .ok_or_else(|| ApiError::new("BAD_NAME", "recordings are saved as .mp4 or .webm"))?;
    save_file(&app, name, bytes.clone(), "Video", &[ext]).await
}

#[cfg(test)]
mod tests {
    use super::recording_ext;

    #[test]
    fn only_mp4_and_webm_names_are_recordings() {
        assert_eq!(recording_ext("d1-1.mp4"), Some("mp4"));
        assert_eq!(recording_ext("d1-1.WEBM"), Some("webm"));
        assert_eq!(recording_ext("d1-1.png"), None);
        assert_eq!(recording_ext("mp4"), None);
    }
}
