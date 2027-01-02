//! Each window's `Screen`, the commands the page calls, and the wiring into the app.

use super::picture::Place;
use super::screen::{Picture, Screen};
use super::{peer, surface};
use crate::commands::{ApiError, CmdResult};
use crate::provider::local_publish::Outlet;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use tauri::ipc::Channel;
use tauri::{Manager, State, Wry};

crate::commands::command_set!(
    pub COMMANDS, handler;
    linux_commands::native_view_watch,
    linux_commands::native_view_place,
    linux_commands::native_view_decoded,
    peer_commands::native_peer_open,
    peer_commands::native_peer_answer,
    peer_commands::native_peer_candidate,
    peer_commands::native_peer_send,
    peer_commands::native_peer_close,
);

use self as linux_commands;
use peer as peer_commands;

/// Device windows' screens, by label.
#[derive(Default)]
pub struct Screens(Mutex<HashMap<String, Arc<Screen>>>);

impl Screens {
    fn get(&self, label: &str) -> CmdResult<Arc<Screen>> {
        self.0
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(label)
            .cloned()
            .ok_or_else(|| ApiError::new("NO_SESSION", "this window shows no device"))
    }

    /// A new stream for `label` comes through `outlet`.
    pub fn feed(&self, label: &str, outlet: &Outlet) -> CmdResult<()> {
        let screen = self.get(label)?;
        screen.reset();
        feed(&screen, outlet);
        Ok(())
    }
}

pub(super) fn feed(screen: &Arc<Screen>, outlet: &Outlet) {
    let screen = Arc::downgrade(screen);
    outlet.set_sink(Arc::new(move |unit| {
        screen.upgrade().is_some_and(|s| s.push(unit))
    }));
}

pub fn install(builder: tauri::Builder<Wry>) -> tauri::Builder<Wry> {
    builder
        .manage(Arc::new(Screens::default()))
        .manage(Arc::new(peer::Peers::default()))
}

/// Give a new device window its screen. Any thread but the main one may wait on the main one here.
pub fn attach(window: &tauri::WebviewWindow) -> Result<(), String> {
    let screen = Screen::start(window.label(), surface::wake).map_err(|e| e.to_string())?;
    window
        .state::<Arc<Screens>>()
        .0
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(window.label().to_owned(), screen.clone());
    let w = window.clone();
    window
        .run_on_main_thread(move || {
            if let Err(e) = surface::attach(&w, &screen) {
                log::error!("native view: {e}");
            }
        })
        .map_err(|e| e.to_string())
}

/// The window is gone: end its decoder and its peer.
pub fn forget(window: &tauri::Window) {
    let label = window.label().to_owned();
    if let Some(screens) = window.try_state::<Arc<Screens>>() {
        screens
            .0
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&label);
    }
    if let Some(peers) = window.try_state::<Arc<peer::Peers>>() {
        let peers = peers.inner().clone();
        tauri::async_runtime::spawn(async move { peers.close(&label).await });
    }
}

/// Tell this page the picture's size when a stream's first frame is there, and whenever it changes.
#[tauri::command]
pub fn native_view_watch(
    on_picture: Channel<Picture>,
    window: tauri::WebviewWindow,
    screens: State<'_, Arc<Screens>>,
) -> CmdResult<()> {
    screens.get(window.label())?.watch(on_picture);
    Ok(())
}

/// Where the page's see-through screen box is now (CSS pixels); `null` shows no picture.
#[tauri::command]
pub fn native_view_place(
    place: Option<Place>,
    window: tauri::WebviewWindow,
    screens: State<'_, Arc<Screens>>,
) -> CmdResult<()> {
    screens.get(window.label())?.set_place(place);
    let label = window.label().to_owned();
    window
        .run_on_main_thread(move || surface::moved(&label))
        .map_err(|e| ApiError::new("WINDOW", e.to_string()))
}

/// Frames decoded so far, for the titlebar's frame rate.
#[tauri::command]
pub fn native_view_decoded(
    window: tauri::WebviewWindow,
    screens: State<'_, Arc<Screens>>,
) -> CmdResult<u64> {
    Ok(screens.get(window.label())?.decoded())
}
