//! Live video where the webview has no WebRTC (Linux: distributions build WebKitGTK without it). The app is the peer
//! (`peer.rs`, or the provider's own receiver), has the
//! system's decoder turn the H.264 into frames (`codec.rs`, `screen.rs`) and draws it under the webview
//! (`surface.rs`). The page keeps everything else: it says where the screen is (`native_view_place`), leaves that
//! part of itself see-through and is told the picture's size (`native_view_watch`).

#[cfg(target_os = "linux")]
mod codec;
#[cfg(target_os = "linux")]
mod install;
#[cfg(target_os = "linux")]
mod linux;
#[cfg(target_os = "linux")]
mod peer;
mod picture;
#[cfg(target_os = "linux")]
mod screen;
#[cfg(target_os = "linux")]
pub mod sockets;
#[cfg(target_os = "linux")]
mod surface;

#[cfg(target_os = "linux")]
pub use linux::*;
