//! The core's own commands, whatever the session kind: `viewer_info`, `viewer_streaming`,
//! `fit_window`, plus the `{code, message}` error every command returns and the save-panel helper.
//!
//! Every command resolves its session by the calling window's label, so one host process serves
//! many device windows. A kind's commands live in its own module and are routed by name.

use crate::registry::{Registry, Viewer};
use crate::session::{self, ViewerInfo};
use serde::Serialize;
use std::sync::Arc;
use tauri::{Manager, State};
use tauri_plugin_dialog::DialogExt;

/// One list of `module::command` paths gives both the invoke handler and the names it answers, so
/// routing by name (a kind's commands vs the core's) can never drift from registration.
macro_rules! command_set {
    ($vis:vis $names:ident, $handler:ident; $($m:ident :: $f:ident),* $(,)?) => {
        /// Every command in this set, by its invoke name. A set nothing routes by name (the core's)
        /// reads it only in tests.
        #[allow(dead_code)]
        $vis const $names: &[&str] = &[$(stringify!($f)),*];

        $vis fn $handler(
        ) -> impl Fn(tauri::ipc::Invoke<tauri::Wry>) -> bool + Send + Sync + 'static {
            tauri::generate_handler![$($m::$f),*]
        }
    };
}
pub(crate) use command_set;

#[derive(Debug, Serialize, PartialEq, Eq)]
pub struct ApiError {
    pub code: String,
    pub message: String,
}

impl ApiError {
    pub fn new(code: &str, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
        }
    }
}

pub type CmdResult<T> = Result<T, ApiError>;

/// The calling window's viewer, or `NO_SESSION` when the window has none (closing, unknown, or a
/// tools window: the panel talks to its device window by events, never to the session).
pub(crate) fn viewer_for(registry: &Registry, label: &str) -> CmdResult<Arc<Viewer>> {
    registry
        .get(label)
        .ok_or_else(|| ApiError::new("NO_SESSION", "this window has no session"))
}

#[tauri::command]
pub fn viewer_info(
    window: tauri::WebviewWindow,
    registry: State<'_, Arc<Registry>>,
) -> CmdResult<ViewerInfo> {
    Ok(session::info(
        viewer_for(&registry, window.label())?.session().as_ref(),
    ))
}

/// Write on the blocking pool so a slow disk never holds a runtime worker (the native stream
/// shares it).
async fn write_file(path: std::path::PathBuf, bytes: Vec<u8>) -> CmdResult<()> {
    tauri::async_runtime::spawn_blocking(move || std::fs::write(path, bytes))
        .await
        .map_err(|e| ApiError::new("WRITE", e.to_string()))?
        .map_err(|e| ApiError::new("WRITE", e.to_string()))
}

/// Ask where to save a PNG and write it. Returns the path, or None when the panel was cancelled.
pub async fn save_png(
    app: &tauri::AppHandle,
    name: String,
    bytes: Vec<u8>,
) -> CmdResult<Option<String>> {
    save_file(app, name, bytes, "PNG image", &["png"]).await
}

/// Ask where to save `bytes` (the panel filters on `exts`) and write them. Returns the path, or
/// None when the panel was cancelled.
pub async fn save_file(
    app: &tauri::AppHandle,
    name: String,
    bytes: Vec<u8>,
    filter_label: &str,
    exts: &[&str],
) -> CmdResult<Option<String>> {
    let (picked_tx, picked_rx) = tokio::sync::oneshot::channel();
    app.dialog()
        .file()
        .add_filter(filter_label, exts)
        .set_file_name(name)
        .save_file(move |picked| {
            let _ = picked_tx.send(picked);
        });
    let Ok(Some(path)) = picked_rx.await else {
        return Ok(None);
    };
    let path = path
        .into_path()
        .map_err(|e| ApiError::new("BAD_PATH", e.to_string()))?;
    write_file(path.clone(), bytes).await?;
    Ok(Some(path.display().to_string()))
}

/// JS calls this when the first frame plays. The event goes to this window's sink, once per session.
#[tauri::command]
pub fn viewer_streaming(
    window: tauri::WebviewWindow,
    registry: State<'_, Arc<Registry>>,
) -> CmdResult<()> {
    viewer_for(&registry, window.label())?.announce_streaming();
    Ok(())
}

/// Resize the window so the video area has the device's aspect ratio. `chrome_height` is the
/// logical height of everything around the video (bar and insets) and `pad_x` the horizontal
/// insets. The video area keeps its long edge, so a rotation swaps the screen around the window's
/// centre, shrunk to 90% of the monitor when larger. Later user resizes hold this ratio. The first
/// fit, when a tablet turns out wider than the room it was given, also moves it off its neighbours.
#[tauri::command]
pub fn fit_window(
    aspect: f64,
    chrome_height: f64,
    pad_x: f64,
    window: tauri::WebviewWindow,
) -> CmdResult<()> {
    if !(aspect.is_finite() && aspect > 0.0) {
        return Err(ApiError::new("BAD_ASPECT", "aspect must be positive"));
    }
    let werr = |e: tauri::Error| ApiError::new("WINDOW", e.to_string());
    let scale = window.scale_factor().map_err(werr)?;
    let inner = window.inner_size().map_err(werr)?.to_logical::<f64>(scale);
    let lock = crate::aspect::Lock {
        aspect,
        chrome_height,
        pad_x,
    };
    let monitor = window.current_monitor().ok().flatten();
    let bound = monitor.as_ref().map(|m| {
        let size = m.size().to_logical::<f64>(scale);
        (size.width * 0.9, size.height * 0.9)
    });
    let (width, height) = crate::aspect::fit(&lock, (inner.width, inner.height), bound);
    let (min_w, min_h) = crate::aspect::min_size(aspect);
    let first = !crate::aspect::is_locked(window.label());
    lock_aspect(&window, lock);
    window
        .set_min_size(Some(tauri::LogicalSize::new(min_w, min_h)))
        .map_err(werr)?;
    let position = window
        .outer_position()
        .map_err(werr)?
        .to_logical::<f64>(scale);
    window
        .set_size(tauri::LogicalSize::new(width, height))
        .map_err(werr)?;
    let mut x = position.x + (inner.width - width) / 2.0;
    let mut y = position.y + (inner.height - height) / 2.0;
    if let Some(m) = monitor {
        let origin = m.position().to_logical::<f64>(scale);
        let size = m.size().to_logical::<f64>(scale);
        x = x.clamp(origin.x, (origin.x + size.width - width).max(origin.x));
        y = y.clamp(origin.y, (origin.y + size.height - height).max(origin.y));
    }
    if first {
        let spot = crate::dock::Rect {
            x,
            y,
            w: width,
            h: height,
        };
        if let Some(clear) = crate::tools::clear_spot(window.app_handle(), window.label(), spot) {
            (x, y) = (clear.x, clear.y);
        }
    }
    window
        .set_position(tauri::LogicalPosition::new(x, y))
        .map_err(werr)?;
    Ok(())
}

/// Keep later user resizes at this ratio (see `aspect.rs`). Best effort: a failure only means
/// the window resizes freely, so it is logged, never returned.
fn lock_aspect(window: &tauri::WebviewWindow, lock: crate::aspect::Lock) {
    #[cfg(target_os = "macos")]
    let native = window.ns_window().map(|p| p as usize);
    #[cfg(windows)]
    let native = window.hwnd().map(|h| h.0 as usize);
    #[cfg(not(any(target_os = "macos", windows)))]
    let native: Result<usize, tauri::Error> = Err(tauri::Error::WindowNotFound);
    let native = match native {
        Ok(native) => native,
        Err(e) => {
            log::warn!("aspect: no native window handle: {e}");
            return;
        }
    };
    crate::aspect::set(native, window.label(), lock);
    let install = move || {
        #[cfg(target_os = "macos")]
        crate::aspect_macos::install(native);
        #[cfg(windows)]
        crate::aspect_windows::install(native);
    };
    if let Err(e) = window.run_on_main_thread(install) {
        log::warn!("aspect: could not install the resize hook: {e}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn write_file_writes_off_the_runtime_workers() {
        let path =
            std::env::temp_dir().join(format!("warden-viewer-write-{}.bin", std::process::id()));
        write_file(path.clone(), vec![1, 2, 3]).await.unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), vec![1, 2, 3]);
        let _ = std::fs::remove_file(&path);
        let missing = std::env::temp_dir().join("warden-viewer-no-such-dir/x.bin");
        assert_eq!(write_file(missing, vec![]).await.unwrap_err().code, "WRITE");
    }

    #[test]
    fn a_window_without_a_session_gets_no_session() {
        let reg = Registry::new();
        let e = viewer_for(&reg, "dev-d1").err().unwrap();
        assert_eq!(e.code, "NO_SESSION");
        reg.insert(Arc::new(Viewer::new(
            "dev-d1",
            crate::session::testing::session("d1", "a"),
            Arc::new(crate::registry::testing::RecordingSink::default()),
        )));
        assert!(viewer_for(&reg, "dev-d1").is_ok());
        assert_eq!(viewer_for(&reg, "dev-d2").err().unwrap().code, "NO_SESSION");
    }

    #[test]
    fn a_tools_window_has_no_session_so_session_commands_refuse_it() {
        let reg = Registry::new();
        reg.insert(Arc::new(Viewer::new(
            "dev-d1",
            crate::session::testing::session("d1", "a"),
            Arc::new(crate::registry::testing::RecordingSink::default()),
        )));
        assert_eq!(
            viewer_for(&reg, "tools-d1").err().unwrap().code,
            "NO_SESSION"
        );
    }

    #[test]
    fn api_errors_serialise_as_code_and_message() {
        let json = serde_json::to_string(&ApiError::new("SCOPE", "no")).unwrap();
        assert_eq!(json, r#"{"code":"SCOPE","message":"no"}"#);
    }
}
