//! The Tools window: `tools-<deviceId>`, a second undecorated window docked beside the device
//! window `dev-<deviceId>`. Core, never kind-specific: the kind's UI decides what it shows.
//!
//! Docked, it is glued to the device window natively (`follow.rs`: an AppKit child window on
//! macOS, moved from the parent's own window messages on Windows), so a drag of the device window
//! carries it in the same frame. A docked panel that kept its offset from the device window
//! (`dock::carried`) was carried, even at a monitor edge where its spot flips sides. Any other
//! `Moved` that is not one of our own `set_position`s is checked again `SETTLE_MS` after the last
//! move: still off its offset, it is torn off (unglued, floating), and a panel within
//! `SNAP_DISTANCE` of a dock spot snaps back and re-glues. The tools window never has a session:
//! session commands refuse it (`NO_SESSION`), it talks to its device window by events only, its
//! own capability (`capabilities/tools.json`) is events, drag, close and keep-on-top, and closing it
//! never closes the device session.

use crate::commands::{viewer_for, ApiError, CmdResult};
use crate::dock::{
    carried, dock_origin, fit_height, is_own_move, snaps, Rect, Size, OWN_MOVE_TOLERANCE,
    SETTLE_MS, SNAP_DISTANCE, TOOLS_GAP, TOOLS_WIDTH,
};
use crate::follow;
use crate::place::{beside, covers, free_beside};
use crate::registry::Registry;
use serde_json::json;
use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;
use tauri::{
    AppHandle, Emitter, Manager, State, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
    WindowEvent,
};

const DEV_PREFIX: &str = "dev-";
const TOOLS_PREFIX: &str = "tools-";
/// Our recent `set_position`s kept so a late `Moved` echo during a parent drag is not a tear-off.
const RECENT_SETS: usize = 8;

pub fn is_tools(label: &str) -> bool {
    label.starts_with(TOOLS_PREFIX)
}

/// `tools-<id>` for `dev-<id>`.
pub fn tools_label(dev_label: &str) -> Option<String> {
    dev_label
        .strip_prefix(DEV_PREFIX)
        .map(|id| format!("{TOOLS_PREFIX}{id}"))
}

/// `dev-<id>` for `tools-<id>`.
pub fn dev_label(tools_label: &str) -> Option<String> {
    tools_label
        .strip_prefix(TOOLS_PREFIX)
        .map(|id| format!("{DEV_PREFIX}{id}"))
}

#[derive(Debug)]
struct State_ {
    docked: bool,
    /// Where the docked panel sits relative to the device window's top-left, set when docked.
    offset: (f64, f64),
    /// Glued to the device window natively (`follow::set`).
    attached: bool,
    last_set: (f64, f64),
    recent: VecDeque<(f64, f64)>,
    /// Bumped on every user move; a settle timer acts only if still current.
    seq: u64,
}

impl State_ {
    fn new(at: (f64, f64)) -> Self {
        Self {
            docked: true,
            offset: (TOOLS_GAP, 0.0),
            attached: false,
            last_set: at,
            recent: VecDeque::from([at]),
            seq: 0,
        }
    }

    fn note_set(&mut self, at: (f64, f64)) {
        self.last_set = at;
        self.recent.push_back(at);
        while self.recent.len() > RECENT_SETS {
            self.recent.pop_front();
        }
    }

    fn is_own(&self, actual: (f64, f64)) -> bool {
        self.recent
            .iter()
            .any(|e| is_own_move(*e, actual, OWN_MOVE_TOLERANCE))
    }
}

/// Per device window label.
static STATES: Mutex<Option<HashMap<String, State_>>> = Mutex::new(None);

fn states() -> MutexGuard<'static, Option<HashMap<String, State_>>> {
    STATES.lock().unwrap_or_else(|e| e.into_inner())
}

fn with_state<T>(dev: &str, f: impl FnOnce(&mut State_) -> T) -> Option<T> {
    states().as_mut()?.get_mut(dev).map(f)
}

fn werr(e: tauri::Error) -> ApiError {
    ApiError::new("WINDOW", e.to_string())
}

fn outer_rect(window: &WebviewWindow) -> Result<Rect, tauri::Error> {
    let scale = window.scale_factor()?;
    let p = window.outer_position()?.to_logical::<f64>(scale);
    let s = window.outer_size()?.to_logical::<f64>(scale);
    Ok(Rect {
        x: p.x,
        y: p.y,
        w: s.width,
        h: s.height,
    })
}

fn monitor_rect(window: &WebviewWindow) -> Rect {
    let found = window.current_monitor().ok().flatten().map(|m| {
        let scale = m.scale_factor();
        let p = m.position().to_logical::<f64>(scale);
        let s = m.size().to_logical::<f64>(scale);
        Rect {
            x: p.x,
            y: p.y,
            w: s.width,
            h: s.height,
        }
    });
    found.unwrap_or(Rect {
        x: -1e6,
        y: -1e6,
        w: 2e6,
        h: 2e6,
    })
}

/// A spot for a device window: logical pixels at its monitor's `scale`.
#[derive(Debug, Clone, Copy)]
pub struct Spot {
    pub x: f64,
    pub y: f64,
    pub scale: f64,
}

/// The device windows and Tools panels that are up, leaving out the device window `except` and its
/// own panel.
fn open_windows(app: &AppHandle, except: &str) -> (Vec<(Rect, WebviewWindow)>, Vec<Rect>) {
    let own_panel = tools_label(except);
    let (devices, panels): (Vec<_>, Vec<_>) = app
        .webview_windows()
        .into_values()
        .filter(|w| is_tools(w.label()) || w.label().starts_with(DEV_PREFIX))
        .filter(|w| w.label() != except && Some(w.label()) != own_panel.as_deref())
        // A minimized window on Windows reports a spot far off every monitor.
        .filter(|w| w.is_visible().unwrap_or(false) && !w.is_minimized().unwrap_or(false))
        .filter_map(|w| Some((outer_rect(&w).ok()?, w)))
        .partition(|(_, w)| !is_tools(w.label()));
    (devices, panels.into_iter().map(|(rect, _)| rect).collect())
}

type Place = fn(&[Rect], &[Rect], Size, Rect) -> Option<(f64, f64)>;

/// Where `place` puts the device window `label` among the others, on the monitor of the rightmost
/// device window.
fn spot_by(place: Place, app: &AppHandle, label: &str, size: Size) -> Option<Spot> {
    let (devices, panels) = open_windows(app, label);
    let (_, rightmost) = devices.iter().max_by(|a, b| a.0.x.total_cmp(&b.0.x))?;
    let rects: Vec<Rect> = devices.iter().map(|(rect, _)| *rect).collect();
    let (x, y) = place(&rects, &panels, size, monitor_rect(rightmost))?;
    let scale = rightmost.scale_factor().ok()?;
    Some(Spot { x, y, scale })
}

/// Where the device window `label` of `size` opens: clear of every other device window and Tools
/// panel that is up, else stepped aside. `None` when no other device window is up.
pub fn free_spot(app: &AppHandle, label: &str, size: Size) -> Option<Spot> {
    spot_by(beside, app, label, size)
}

/// Where the device window `label` goes instead when `spot` covers another window. `None` when it
/// covers none, or when there is no free room: stepping aside would then hide more than staying.
pub fn clear_spot(app: &AppHandle, label: &str, spot: Rect) -> Option<Spot> {
    let (devices, panels) = open_windows(app, label);
    let mut others: Vec<Rect> = devices.iter().map(|(rect, _)| *rect).collect();
    others.extend(panels);
    if !covers(spot, &others) {
        return None;
    }
    let size = Size {
        w: spot.w,
        h: spot.h,
    };
    spot_by(free_beside, app, label, size)
}

fn emit_open(app: &AppHandle, dev: &str, open: bool) {
    let _ = app.emit_to(dev, "tools:open-changed", json!({ "open": open }));
}

/// Tell the tools window whether it is docked: floating, it names its device in its header.
fn emit_docked(app: &AppHandle, dev: &str, docked: bool) {
    if let Some(tools) = tools_label(dev) {
        let _ = app.emit_to(tools.as_str(), "tools:docked", json!({ "docked": docked }));
    }
}

/// Where the docked tools window belongs now, beside its device window, and the device window's
/// rect it was worked out from.
fn dock_spot(parent: &WebviewWindow, panel: Rect) -> Option<((f64, f64), Rect)> {
    let parent_rect = outer_rect(parent).ok()?;
    let (x, y, _) = dock_origin(
        parent_rect,
        Size {
            w: panel.w,
            h: panel.h,
        },
        monitor_rect(parent),
        TOOLS_GAP,
    );
    Some(((x, y), parent_rect))
}

/// Put the tools window at its dock spot beside the device window, glue it there and mark it
/// docked. Moves it only when it is not already there (a glued panel usually is).
fn apply_dock(app: &AppHandle, dev: &str) {
    let (Some(parent), Some(tools)) = (
        app.get_webview_window(dev),
        tools_label(dev).and_then(|l| app.get_webview_window(&l)),
    ) else {
        return;
    };
    if parent.is_minimized().unwrap_or(false) {
        return;
    }
    let Ok(panel) = outer_rect(&tools) else {
        return;
    };
    let Some(((x, y), parent_rect)) = dock_spot(&parent, panel) else {
        return;
    };
    let there = is_own_move((x, y), (panel.x, panel.y), OWN_MOVE_TOLERANCE);
    let (glue, was_docked) = with_state(dev, |s| {
        let was = std::mem::replace(&mut s.docked, true);
        s.offset = (x - parent_rect.x, y - parent_rect.y);
        if !there {
            s.note_set((x, y));
        }
        (!std::mem::replace(&mut s.attached, true), was)
    })
    .unwrap_or((false, true));
    if !there {
        let _ = tools.set_position(tauri::LogicalPosition::new(x, y));
    }
    if glue {
        follow::set(&parent, &tools, true);
    }
    if !was_docked {
        emit_docked(app, dev, true);
    }
}

/// Unglue the tools window from its device window (torn off or hidden).
fn unglue(app: &AppHandle, dev: &str, tools: &WebviewWindow) {
    if with_state(dev, |s| std::mem::replace(&mut s.attached, false)) != Some(true) {
        return;
    }
    if let Some(parent) = app.get_webview_window(dev) {
        follow::set(&parent, tools, false);
    }
}

fn sync_visibility(app: &AppHandle, dev: &str) {
    let (Some(parent), Some(tools)) = (
        app.get_webview_window(dev),
        tools_label(dev).and_then(|l| app.get_webview_window(&l)),
    ) else {
        return;
    };
    if parent.is_minimized().unwrap_or(false) {
        if tools.is_visible().unwrap_or(false) {
            unglue(app, dev, &tools);
            let _ = tools.hide();
        }
    } else if !tools.is_visible().unwrap_or(true) {
        let _ = tools.show();
        if with_state(dev, |s| s.docked).unwrap_or(false) {
            apply_dock(app, dev);
        }
    }
}

/// Whether the tools window is where the device window carries it (its docked offset), read now.
fn still_carried(app: &AppHandle, dev: &str, panel: Rect) -> bool {
    let Some(parent) = app
        .get_webview_window(dev)
        .and_then(|p| outer_rect(&p).ok())
    else {
        return false;
    };
    with_state(dev, |s| {
        s.docked
            && carried(
                s.offset,
                (panel.x, panel.y),
                (parent.x, parent.y),
                OWN_MOVE_TOLERANCE,
            )
    })
    .unwrap_or(false)
}

/// The tools window moved: carried by its glued device window, placed by us, or dragged by the
/// user. A docked panel that kept its offset from the device window was carried (even at a
/// monitor edge where its dock spot is about to flip sides). Anything else is checked again
/// `SETTLE_MS` after the last move, so a frame the window server updates a beat after its
/// parent's is never taken for a tear-off: then a docked panel off its offset is torn off
/// (unglued, floating) and any panel within `SNAP_DISTANCE` of a dock spot snaps back.
fn on_tools_moved(app: &AppHandle, dev: &str, tools: &WebviewWindow) {
    let Ok(rect) = outer_rect(tools) else { return };
    if still_carried(app, dev, rect) {
        return;
    }
    let seq = with_state(dev, |s| {
        if s.is_own((rect.x, rect.y)) {
            return None;
        }
        s.seq += 1;
        Some(s.seq)
    })
    .flatten();
    let Some(seq) = seq else { return };
    let app = app.clone();
    let dev = dev.to_string();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_millis(SETTLE_MS)).await;
        if with_state(&dev, |s| s.seq) != Some(seq) {
            return;
        }
        let (Some(parent), Some(tools)) = (
            app.get_webview_window(&dev),
            tools_label(&dev).and_then(|l| app.get_webview_window(&l)),
        ) else {
            return;
        };
        let (Ok(panel), Ok(parent_rect)) = (outer_rect(&tools), outer_rect(&parent)) else {
            return;
        };
        if still_carried(&app, &dev, panel) {
            return;
        }
        if with_state(&dev, |s| std::mem::replace(&mut s.docked, false)) == Some(true) {
            unglue(&app, &dev, &tools);
            emit_docked(&app, &dev, false);
        }
        if snaps(panel, parent_rect, TOOLS_GAP, SNAP_DISTANCE).is_some() {
            apply_dock(&app, &dev);
        }
    });
}

/// Window events for device and tools windows; called from the host's `on_window_event`.
pub fn on_window_event(window: &tauri::Window, event: &WindowEvent) {
    let app = window.app_handle();
    let label = window.label();
    if let Some(dev) = dev_label(label) {
        match event {
            WindowEvent::Moved(_) => {
                if let Some(tools) = app.get_webview_window(label) {
                    on_tools_moved(app, &dev, &tools);
                }
            }
            WindowEvent::Destroyed => {
                if let Some(map) = states().as_mut() {
                    map.remove(&dev);
                }
                if let Some(parent) = app.get_webview_window(&dev) {
                    follow::forget(&parent);
                    emit_open(app, &dev, false);
                }
            }
            _ => {}
        }
        return;
    }
    let Some(tools) = tools_label(label) else {
        return;
    };
    match event {
        WindowEvent::Moved(_) | WindowEvent::Resized(_) => {
            sync_visibility(app, label);
            if with_state(label, |s| s.docked).unwrap_or(false) {
                apply_dock(app, label);
            }
        }
        WindowEvent::Focused(true) => sync_visibility(app, label),
        WindowEvent::Destroyed => {
            if let Some(w) = app.get_webview_window(&tools) {
                let _ = w.destroy();
            }
        }
        _ => {}
    }
}

fn build(app: &AppHandle, parent: &WebviewWindow, dev: &str, title: &str) -> Result<(), ApiError> {
    let tools =
        tools_label(dev).ok_or_else(|| ApiError::new("BAD_WINDOW", "not a device window"))?;
    let parent_rect = outer_rect(parent).map_err(werr)?;
    let (x, y, _) = dock_origin(
        parent_rect,
        Size {
            w: TOOLS_WIDTH,
            h: parent_rect.h,
        },
        monitor_rect(parent),
        TOOLS_GAP,
    );
    states()
        .get_or_insert_with(HashMap::new)
        .insert(dev.to_string(), State_::new((x, y)));
    let built = WebviewWindowBuilder::new(app, &tools, WebviewUrl::App("index.html".into()))
        .title(format!("Conditions · {title}"))
        .inner_size(TOOLS_WIDTH, parent_rect.h)
        .position(x, y)
        .decorations(false)
        .transparent(true)
        .shadow(true)
        .skip_taskbar(true)
        .resizable(false)
        .maximizable(false)
        .build();
    if let Err(e) = built {
        if let Some(map) = states().as_mut() {
            map.remove(dev);
        }
        return Err(werr(e));
    }
    apply_dock(app, dev);
    emit_open(app, dev, true);
    Ok(())
}

/// Open, close or toggle (`open: None`) the Tools window of the calling device window. Returns
/// whether it is open afterwards.
#[tauri::command]
pub async fn tools_toggle(
    open: Option<bool>,
    window: WebviewWindow,
    registry: State<'_, Arc<Registry>>,
) -> CmdResult<bool> {
    let dev = window.label().to_string();
    if !dev.starts_with(DEV_PREFIX) {
        return Err(ApiError::new(
            "BAD_WINDOW",
            "call this from a device window",
        ));
    }
    let title = viewer_for(&registry, &dev)?.session().title();
    let app = window.app_handle().clone();
    let tools = tools_label(&dev).unwrap_or_default();
    let existing = app.get_webview_window(&tools);
    let want = open.unwrap_or(existing.is_none());
    match (want, existing) {
        (true, None) => build(&app, &window, &dev, &title)?,
        (true, Some(w)) => {
            let _ = w.show();
            sync_visibility(&app, &dev);
        }
        (false, Some(w)) => {
            follow::forget(&window);
            w.destroy().map_err(werr)?
        }
        (false, None) => {}
    }
    Ok(want)
}

/// The tools window's content height changed, or the OS resized the window: set its inner height
/// (at most 90% of its monitor, `fit_height`), keeping the top edge; re-dock when docked. Answers
/// the height the window has afterwards (less if the OS clamped it), so the panel scrolls only
/// when that is less than it asked for.
#[tauri::command]
pub fn tools_fit(height: f64, window: WebviewWindow) -> CmdResult<f64> {
    let Some(dev) = dev_label(window.label()) else {
        return Err(ApiError::new("BAD_WINDOW", "call this from a tools window"));
    };
    if !(height.is_finite() && height > 0.0) {
        return Err(ApiError::new("BAD_HEIGHT", "height must be positive"));
    }
    let scale = window.scale_factor().map_err(werr)?;
    let top = window
        .outer_position()
        .map_err(werr)?
        .to_logical::<f64>(scale);
    let monitor = monitor_rect(&window);
    window
        .set_size(tauri::LogicalSize::new(
            TOOLS_WIDTH,
            fit_height(height, monitor.h),
        ))
        .map_err(werr)?;
    with_state(&dev, |s| s.note_set((top.x, top.y)));
    window
        .set_position(tauri::LogicalPosition::new(top.x, top.y))
        .map_err(werr)?;
    if with_state(&dev, |s| s.docked).unwrap_or(false) {
        apply_dock(window.app_handle(), &dev);
    }
    let size = window.inner_size().map_err(werr)?;
    Ok(size.to_logical::<f64>(scale).height)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn labels_map_between_device_and_tools() {
        assert_eq!(tools_label("dev-d1").as_deref(), Some("tools-d1"));
        assert_eq!(dev_label("tools-d1").as_deref(), Some("dev-d1"));
        assert_eq!(tools_label("tools-d1"), None);
        assert!(is_tools("tools-d1") && !is_tools("dev-d1"));
    }

    #[test]
    fn recent_sets_are_own_moves_and_bounded() {
        let mut s = State_::new((0.0, 0.0));
        for i in 1..=20 {
            s.note_set((i as f64 * 10.0, 0.0));
        }
        assert!(s.is_own((200.0, 1.0)));
        assert!(s.is_own((150.0, 0.0)));
        assert!(!s.is_own((0.0, 0.0)));
        assert_eq!(s.recent.len(), RECENT_SETS);
    }
}
