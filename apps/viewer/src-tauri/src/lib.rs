mod aspect;
#[cfg(target_os = "macos")]
mod aspect_macos;
#[cfg(windows)]
mod aspect_windows;
mod commands;
mod dock;
mod follow;
mod host;
mod ipc;
mod provider;
mod registry;
mod relay;
mod session;
mod tools;
mod warden;

use host::{Host, WindowOps};
use registry::{Registry, Viewer};
use session::{emit, Event};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;
use tauri::{Manager, RunEvent, WebviewUrl, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_log::{Target, TargetKind};

/// How long the host lingers with no window and no relay, so a racing `open` doesn't land on a
/// dying host.
const IDLE_GRACE: Duration = Duration::from_secs(2);
/// A freshly spawned host waits this long for its first relay.
const STARTUP_GRACE: Duration = Duration::from_secs(10);

/// Report a fatal startup error on the stdout contract and exit 1.
fn fail(message: &str) -> ! {
    emit(&Event::Error { message });
    std::process::exit(1)
}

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
    warden_commands::warden_save_screenshot,
    warden_commands::warden_save_recording,
);

use warden::commands as warden_commands;

/// The windowing side of the host: one undecorated window per device, built at runtime.
struct TauriWindows {
    handle: tauri::AppHandle,
    endpoint: ipc::Endpoint,
}

impl WindowOps for TauriWindows {
    fn create(&self, viewer: &Arc<Viewer>) -> Result<(), String> {
        WebviewWindowBuilder::new(
            &self.handle,
            viewer.label(),
            WebviewUrl::App("index.html".into()),
        )
        .title(viewer.session().title())
        .inner_size(420.0, 900.0)
        .min_inner_size(260.0, 420.0)
        .decorations(false)
        .transparent(true)
        .shadow(true)
        .maximizable(false)
        .build()
        .map_err(|e| e.to_string())?;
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
            eprintln!("warden viewer host: {e}");
            std::process::exit(1)
        }
    };
    let listener = match tauri::async_runtime::block_on(ipc::Listener::bind(&endpoint)) {
        Ok(l) => l,
        Err(e) if e.kind() == std::io::ErrorKind::AddrInUse => {
            eprintln!("warden viewer host: another host is running");
            std::process::exit(0)
        }
        Err(e) => {
            eprintln!("warden viewer host: could not listen: {e}");
            std::process::exit(1)
        }
    };
    let registry = Arc::new(Registry::new());

    let core = core_handler();
    let warden = warden_handler();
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
        .manage(registry.clone());
    let builder = provider::install(builder);

    let app = builder
        .setup(move |app| {
            let windows = TauriWindows {
                handle: app.handle().clone(),
                endpoint,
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
            if WARDEN_COMMANDS.contains(&invoke.message.command()) {
                warden(invoke)
            } else {
                provider::route(invoke, &core)
            }
        })
        .build(tauri::generate_context!())
        .unwrap_or_else(|e| {
            eprintln!("warden viewer host: could not start: {e}");
            std::process::exit(1)
        });

    app.run(|app, event| match event {
        // Closing the last window must not end the host: it decides when to exit (idle grace).
        RunEvent::ExitRequested {
            code: None, api, ..
        } => api.prevent_exit(),
        RunEvent::Exit => {
            if let Some(host) = app.try_state::<TauriHost>() {
                for viewer_label in host.registry().labels() {
                    host.registry().remove(&viewer_label);
                }
            }
        }
        _ => {}
    });
}

/// Entry point. The CLI spawns the binary with no args: that is a relay. `--host` is internal and
/// only ever passed by a relay starting the host.
pub fn run() {
    if cfg!(target_os = "linux") {
        fail("the warden viewer does not support Linux yet");
    }
    if std::env::args().nth(1).as_deref() == Some("--host") {
        run_host();
    } else {
        relay::run_relay();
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
    fn the_warden_kind_routes_its_own_commands() {
        assert_eq!(
            super::WARDEN_COMMANDS,
            [
                "warden_subscribe",
                "warden_signal",
                "warden_save_screenshot",
                "warden_save_recording"
            ]
        );
    }
}
