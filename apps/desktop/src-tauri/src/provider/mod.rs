//! The `provider` session kind: hosted cloud devices through warden-api (scoped viewer token,
//! WHEP, the native receive path for WebKit, billing and stop polling, the live input socket).
//!
//! The core never names anything in here except at three wiring points, so a build without this
//! kind deletes this directory plus: `mod provider;` and the two `provider::` lines in `lib.rs`
//! (`install`, `route`), and the `Kind::Provider` arm of `session::parse_start`.

pub mod billing;
pub mod device;
pub mod http;
pub mod input_ws;
pub mod local_publish;
pub mod native_stream;
pub mod session;
pub mod watch;

use std::sync::Arc;
use tauri::ipc::Invoke;
use tauri::Wry;

crate::commands::command_set!(
    pub COMMANDS, handler;
    device::whep_offer,
    device::whep_close,
    device::tap,
    device::double_tap,
    device::long_press,
    device::swipe,
    device::drag,
    device::pinch,
    device::key,
    device::go_home,
    device::shake,
    device::set_location,
    device::device_screen,
    device::input,
    device::open_url,
    device::open_billing,
    device::close_viewer,
    device::screenshot,
    native_stream::native_stream_start,
    native_stream::native_stream_stop,
    native_stream::local_stream_answer,
    device::stream_ice_servers,
    input_ws::input_connect,
    input_ws::input_send,
    input_ws::input_close,
);

/// Register what this kind needs on the host app: the opener (billing URL, from Rust only) and
/// the native-stream and input-socket state.
pub fn install(builder: tauri::Builder<Wry>) -> tauri::Builder<Wry> {
    builder
        .plugin(tauri_plugin_opener::init())
        .manage(Arc::new(native_stream::NativeStreams::default()))
        .manage(Arc::new(input_ws::InputSockets::default()))
}

/// Route one invoke: this kind's commands to its handler, everything else to `core`.
pub fn route(invoke: Invoke<Wry>, core: &impl Fn(Invoke<Wry>) -> bool) -> bool {
    if COMMANDS.contains(&invoke.message.command()) {
        handler()(invoke)
    } else {
        core(invoke)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn registers_every_provider_command_once_and_none_of_the_cores() {
        let mut names = COMMANDS.to_vec();
        names.sort_unstable();
        names.dedup();
        assert_eq!(names.len(), COMMANDS.len());
        assert_eq!(names.len(), 25);
        assert!(COMMANDS.iter().all(|c| !crate::CORE_COMMANDS.contains(c)));
    }
}
