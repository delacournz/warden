mod aspect;
#[cfg(target_os = "macos")]
mod aspect_macos;
#[cfg(windows)]
mod aspect_windows;
mod commands;
mod dashboard;
mod dock;
mod follow;
mod host;
mod ipc;
mod launch;
#[cfg(any(target_os = "linux", test))]
mod native_view;
mod place;
mod provider;
mod registry;
mod relay;
mod session;
mod tools;
mod warden;

use host::{Host, WindowOps, DASHBOARD_LABEL};
use registry::{Registry, Viewer};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{Manager, RunEvent, WebviewUrl, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_log::{Target, TargetKind};

/// How long the host lingers with no window and no relay, so a racing `open` doesn't land on a
/// dying host.
const IDLE_GRACE: Duration = Duration::from_secs(2);
/// A freshly spawned host waits this long for its first relay.
const STARTUP_GRACE: Duration = Duration::from_secs(10);

commands::command_set!(
    CORE_COMMANDS, core_handler;
    commands::viewer_info,
    commands::viewer_streaming,
    commands::fit_window,
    tools::tools_toggle,
    tools::tools_fit,
);

commands::command_set!(
    WARDEN_COMMANDS, warden_handler;
    warden_commands::warden_subscribe,
    warden_commands::warden_signal,
    warden_commands::warden_close,
    warden_commands::warden_save_screenshot,
    warden_commands::warden_save_recording,
);

use warden::commands as warden_commands;

commands::command_set!(
    DASHBOARD_COMMANDS, dashboard_handler;
    dashboard_commands::dashboard_status,
    dashboard_commands::dashboard_leases,
    dashboard_commands::dashboard_places,
    dashboard_commands::dashboard_watch,
    dashboard_commands::dashboard_claim,
    dashboard_commands::dashboard_view,
    dashboard_commands::dashboard_release,
);

use dashboard::commands as dashboard_commands;

/// The windowing side of the host: one undecorated window per device, built at runtime.
struct TauriWindows {
    handle: tauri::AppHandle,
    endpoint: ipc::Endpoint,
    /// Held while a device window is placed and built, so two opened at once see each other.
    placing: Mutex<()>,
}

/// A new device window's size before its first frame (`fit_window` then takes the device's shape).
const DEVICE_WINDOW: dock::Size = dock::Size { w: 420.0, h: 900.0 };

impl WindowOps for TauriWindows {
    fn create(&self, viewer: &Arc<Viewer>) -> Result<(), String> {
        let placing = self.placing.lock().unwrap_or_else(|e| e.into_inner());
        let mut builder = WebviewWindowBuilder::new(
            &self.handle,
            viewer.label(),
            WebviewUrl::App("index.html".into()),
        )
        .title(viewer.session().title())
        .inner_size(DEVICE_WINDOW.w, DEVICE_WINDOW.h)
        .min_inner_size(260.0, 420.0)
        .decorations(false)
        .transparent(true)
        .shadow(true)
        .maximizable(false);
        let spot = tools::free_spot(&self.handle, viewer.label(), DEVICE_WINDOW);
        if let Some(spot) = spot {
            builder = builder.position(spot.x, spot.y);
        }
        let window = builder.build().map_err(|e| e.to_string())?;
        // The builder takes logical pixels only, which on Windows name a different place on each
        // monitor of its own scale: say it again in physical ones.
        if let (true, Some(spot)) = (cfg!(windows), spot) {
            let at = tauri::LogicalPosition::new(spot.x, spot.y).to_physical::<f64>(spot.scale);
            if let Err(e) = window.set_position(at) {
                log::warn!("could not place {}: {e}", window.label());
            }
        }
        drop(placing);
        #[cfg(target_os = "linux")]
        native_view::attach(&window)?;
        viewer.session().started(&self.handle, viewer);
        Ok(())
    }

    fn take_over(&self, viewer: &Arc<Viewer>) {
        if let Some(window) = self.handle.get_webview_window(viewer.label()) {
            let _ = window.set_title(&viewer.session().title());
            let _ = window.reload();
            let _ = window.unminimize();
            let _ = window.show();
            let _ = window.set_focus();
        }
        viewer.session().started(&self.handle, viewer);
    }

    fn close(&self, label: &str) {
        if let Some(window) = self.handle.get_webview_window(label) {
            let _ = window.destroy();
        }
    }

    fn show_dashboard(&self) -> Result<(), String> {
        if let Some(window) = self.handle.get_webview_window(DASHBOARD_LABEL) {
            let _ = window.unminimize();
            let _ = window.show();
            let _ = window.set_focus();
            // `warden desktop` was run again, maybe by another warden: its record is the one to go by
            if let Some(d) = self.handle.try_state::<Arc<dashboard::Dashboard>>() {
                d.forget_cli();
            }
            return Ok(());
        }
        WebviewWindowBuilder::new(
            &self.handle,
            DASHBOARD_LABEL,
            WebviewUrl::App("index.html".into()),
        )
        .title("Warden")
        .inner_size(960.0, 640.0)
        .min_inner_size(720.0, 480.0)
        .center()
        .focused(true)
        // the page rounds its corners (`index.html`), and behind them a webview is white
        .background_color(tauri::window::Color(22, 22, 22, 255))
        .build()
        .map(|_| ())
        .map_err(|e| e.to_string())
    }

    fn exit(&self) {
        unlink_endpoint(&self.endpoint);
        self.handle.exit(0);
    }
}

#[cfg(unix)]
fn unlink_endpoint(ep: &ipc::Endpoint) {
    let _ = std::fs::remove_file(&ep.socket);
}

#[cfg(windows)]
fn unlink_endpoint(_ep: &ipc::Endpoint) {}

fn instance_endpoint() -> Result<(PathBuf, ipc::Endpoint), String> {
    let exe = std::env::current_exe().map_err(|e| format!("no executable path: {e}"))?;
    let key = ipc::instance_key(env!("CARGO_PKG_VERSION"), &exe);
    let ep = ipc::endpoint(&key).map_err(|e| format!("socket dir: {e}"))?;
    Ok((exe, ep))
}

type TauriHost = Arc<Host<TauriWindows>>;

/// `warden-viewer --host`: the one Tauri app. Started detached by a relay; never by the CLI.
fn run_host() {
    let (_, endpoint) = match instance_endpoint() {
        Ok(v) => v,
        Err(e) => {
            eprintln!("warden desktop host: {e}");
            std::process::exit(1)
        }
    };
    let listener = match tauri::async_runtime::block_on(ipc::Listener::bind(&endpoint)) {
        Ok(l) => l,
        Err(e) if e.kind() == std::io::ErrorKind::AddrInUse => {
            eprintln!("warden desktop host: another host is running");
            std::process::exit(0)
        }
        Err(e) => {
            eprintln!("warden desktop host: could not listen: {e}");
            std::process::exit(1)
        }
    };
    let registry = Arc::new(Registry::new());

    let core = core_handler();
    let warden = warden_handler();
    let dashboard_cmds = dashboard_handler();
    #[cfg(target_os = "linux")]
    let native_view_cmds = native_view::handler();
    let dashboard_state = Arc::new(dashboard::Dashboard::new());
    let builder = tauri::Builder::default()
        .plugin(
            tauri_plugin_log::Builder::new()
                .level(log::LevelFilter::Info)
                // Retransmitted video packets the SRTP layer already saw: expected, and thousands a minute.
                .level_for("rtc::peer_connection::handler", log::LevelFilter::Error)
                .clear_targets()
                .target(Target::new(TargetKind::Stderr))
                .build(),
        )
        .plugin(tauri_plugin_dialog::init())
        .manage(registry.clone())
        .manage(dashboard_state);
    let builder = provider::install(builder);
    #[cfg(target_os = "linux")]
    let builder = native_view::install(builder);

    let app = builder
        .setup(move |app| {
            let windows = TauriWindows {
                handle: app.handle().clone(),
                endpoint,
                placing: Mutex::new(()),
            };
            let host: TauriHost = Arc::new(Host::new(windows, registry, IDLE_GRACE));
            app.manage(host.clone());
            tauri::async_runtime::spawn(async move {
                host.exit_when_idle(STARTUP_GRACE);
                let mut listener = listener;
                loop {
                    match listener.accept().await {
                        Ok(conn) => {
                            tokio::spawn(host.clone().serve(conn));
                        }
                        Err(e) => log::warn!("accept failed: {e}"),
                    }
                }
            });
            Ok(())
        })
        .on_window_event(|window, event| {
            tools::on_window_event(window, event);
            if let WindowEvent::Destroyed = event {
                aspect::forget(window.label());
                #[cfg(target_os = "linux")]
                native_view::forget(window);
                if window.label() == DASHBOARD_LABEL {
                    if let Some(d) = window.app_handle().try_state::<Arc<dashboard::Dashboard>>() {
                        d.stop();
                    }
                }
                if tools::is_tools(window.label()) {
                    return;
                }
                if let Some(host) = window.app_handle().try_state::<TauriHost>() {
                    let host = host.inner().clone();
                    let label = window.label().to_string();
                    tauri::async_runtime::spawn(async move { host.on_window_closed(&label) });
                }
            }
        })
        .invoke_handler(move |invoke| {
            #[cfg(target_os = "linux")]
            if native_view::COMMANDS.contains(&invoke.message.command()) {
                return native_view_cmds(invoke);
            }
            if WARDEN_COMMANDS.contains(&invoke.message.command()) {
                warden(invoke)
            } else if DASHBOARD_COMMANDS.contains(&invoke.message.command()) {
                dashboard_cmds(invoke)
            } else {
                provider::route(invoke, &core)
            }
        })
        .build(tauri::generate_context!())
        .unwrap_or_else(|e| {
            eprintln!("warden desktop host: could not start: {e}");
            std::process::exit(1)
        });

    app.run(|app, event| match event {
        // Closing the last window must not end the host: it decides when to exit (idle grace).
        RunEvent::ExitRequested {
            code: None, api, ..
        } => api.prevent_exit(),
        RunEvent::Exit => {
            if let Some(d) = app.try_state::<Arc<dashboard::Dashboard>>() {
                d.stop();
            }
            if let Some(host) = app.try_state::<TauriHost>() {
                for viewer_label in host.registry().labels() {
                    host.registry().remove(&viewer_label);
                }
            }
        }
        // Dock icon clicked with no window up: show the dashboard.
        #[cfg(target_os = "macos")]
        RunEvent::Reopen {
            has_visible_windows: false,
            ..
        } => {
            if let Some(host) = app.try_state::<TauriHost>() {
                if let Err(e) = host.show_dashboard() {
                    log::warn!("could not open the dashboard: {e}");
                }
            }
        }
        _ => {}
    });
}

/// Entry point (`launch::mode`): the CLI's spawn (no args, piped stdin) is a relay; an app launch
/// (Dock, Finder, `--dashboard`) opens the dashboard; `--host` is internal, passed only when a relay
/// or an app launch starts the host.
pub fn run() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match launch::mode(&args, launch::stdin_kind()) {
        launch::Mode::Host => run_host(),
        launch::Mode::Relay => relay::run_relay(),
        launch::Mode::Dashboard => launch::run_dashboard(),
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn the_core_registers_its_own_commands() {
        assert_eq!(
            super::CORE_COMMANDS,
            [
                "viewer_info",
                "viewer_streaming",
                "fit_window",
                "tools_toggle",
                "tools_fit"
            ]
        );
    }

    #[test]
    fn the_dashboard_routes_its_own_commands() {
        assert_eq!(
            super::DASHBOARD_COMMANDS,
            [
                "dashboard_status",
                "dashboard_leases",
                "dashboard_places",
                "dashboard_watch",
                "dashboard_claim",
                "dashboard_view",
                "dashboard_release"
            ]
        );
    }

    #[test]
    fn the_warden_kind_routes_its_own_commands() {
        assert_eq!(
            super::WARDEN_COMMANDS,
            [
                "warden_subscribe",
                "warden_signal",
                "warden_close",
                "warden_save_screenshot",
                "warden_save_recording"
            ]
        );
    }
}
