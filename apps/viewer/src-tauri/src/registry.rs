//! Every open device window, keyed by its webview label: the session and where the window's
//! process-contract events (`ready`, `streaming`, `error`) go.
//!
//! One host process holds many of these. Nothing here is global per process any more: commands
//! resolve their `Viewer` by the calling window's label. What a session kind keeps per window (a
//! stream resource, say) lives in its own `Session` type, not here.

use crate::session::{Event, Session};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, RwLock};

/// Where one window's contract events go: the relay that opened it.
pub trait EventSink: Send + Sync {
    fn event(&self, event: &Event);
    /// The window's session ended for this relay (window closed, EOF, superseded, ...).
    fn closed(&self, _reason: crate::ipc::CloseReason) {}
}

/// The webview label for a device: `dev-<deviceId>`, with anything outside Tauri's label alphabet
/// (`a-zA-Z0-9-/:_`) mapped to `_`.
pub fn label_for(device_id: &str) -> String {
    let safe: String = device_id
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '-' | '_') {
                c
            } else {
                '_'
            }
        })
        .collect();
    format!("dev-{safe}")
}

/// What a takeover leaves behind for the caller to clean up.
pub struct Takeover {
    /// The sink of the session that was replaced (its relay is told `closed: superseded`).
    pub old_sink: Arc<dyn EventSink>,
    /// The replaced session; the caller calls its `superseded` to release what it held.
    pub old_session: Arc<dyn Session>,
}

pub struct Viewer {
    label: String,
    session: RwLock<Arc<dyn Session>>,
    streaming_announced: AtomicBool,
    sink: RwLock<Arc<dyn EventSink>>,
    /// Bumped on takeover and close. A watcher thread holds the generation it started under and
    /// stops once it is stale.
    generation: AtomicU64,
    closed: AtomicBool,
}

impl Viewer {
    pub fn new(
        label: impl Into<String>,
        session: Arc<dyn Session>,
        sink: Arc<dyn EventSink>,
    ) -> Self {
        Self {
            label: label.into(),
            session: RwLock::new(session),
            streaming_announced: AtomicBool::new(false),
            sink: RwLock::new(sink),
            generation: AtomicU64::new(0),
            closed: AtomicBool::new(false),
        }
    }

    pub fn label(&self) -> &str {
        &self.label
    }

    /// The window's current session. A takeover swaps it, so hold the clone only as long as one
    /// request needs it.
    pub fn session(&self) -> Arc<dyn Session> {
        self.session
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    pub fn sink(&self) -> Arc<dyn EventSink> {
        self.sink.read().unwrap_or_else(|e| e.into_inner()).clone()
    }

    /// Send a contract event to this window's sink only.
    pub fn send(&self, event: &Event) {
        self.sink().event(event);
    }

    /// The first frame played: tell the sink once per session. Returns whether it was sent.
    pub fn announce_streaming(&self) -> bool {
        let first = !self.streaming_announced.swap(true, Ordering::SeqCst);
        if first {
            self.send(&Event::Streaming);
        }
        first
    }

    /// For a kind that runs watchers (`started`); the `warden` kind has none, so the base build
    /// never reads it.
    #[allow(dead_code)]
    pub fn generation(&self) -> u64 {
        self.generation.load(Ordering::SeqCst)
    }

    /// True while the window is open and no takeover happened since `generation`.
    #[allow(dead_code)]
    pub fn is_current(&self, generation: u64) -> bool {
        !self.closed.load(Ordering::SeqCst) && self.generation() == generation
    }

    pub fn is_closed(&self) -> bool {
        self.closed.load(Ordering::SeqCst)
    }

    /// The same device was opened again: swap in the new session and sink, drop the `streaming`
    /// latch, and stale every watcher.
    pub fn take_over(&self, session: Arc<dyn Session>, sink: Arc<dyn EventSink>) -> Takeover {
        let old_session = std::mem::replace(
            &mut *self.session.write().unwrap_or_else(|e| e.into_inner()),
            session,
        );
        let old_sink = std::mem::replace(
            &mut *self.sink.write().unwrap_or_else(|e| e.into_inner()),
            sink,
        );
        self.streaming_announced.store(false, Ordering::SeqCst);
        self.generation.fetch_add(1, Ordering::SeqCst);
        Takeover {
            old_sink,
            old_session,
        }
    }

    /// The window is gone: every watcher stops.
    pub fn close(&self) {
        self.closed.store(true, Ordering::SeqCst);
        self.generation.fetch_add(1, Ordering::SeqCst);
    }
}

/// Every open window.
pub struct Registry {
    viewers: RwLock<HashMap<String, Arc<Viewer>>>,
}

impl Registry {
    pub fn new() -> Self {
        Self {
            viewers: RwLock::new(HashMap::new()),
        }
    }

    pub fn get(&self, label: &str) -> Option<Arc<Viewer>> {
        self.viewers
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .get(label)
            .cloned()
    }

    /// Add a window's viewer. Returns the one it replaced under the same label, if any.
    pub fn insert(&self, viewer: Arc<Viewer>) -> Option<Arc<Viewer>> {
        self.viewers
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .insert(viewer.label().to_string(), viewer)
    }

    /// Drop a window's viewer and stop its watchers.
    pub fn remove(&self, label: &str) -> Option<Arc<Viewer>> {
        let removed = self
            .viewers
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .remove(label);
        if let Some(v) = &removed {
            v.close();
        }
        removed
    }

    pub fn labels(&self) -> Vec<String> {
        self.viewers
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .keys()
            .cloned()
            .collect()
    }

    pub fn len(&self) -> usize {
        self.viewers.read().unwrap_or_else(|e| e.into_inner()).len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
}

impl Default for Registry {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
pub mod testing {
    use super::*;
    use std::sync::Mutex;

    /// Records every event sent to it.
    #[derive(Default)]
    pub struct RecordingSink(pub Mutex<Vec<String>>);

    impl EventSink for RecordingSink {
        fn event(&self, event: &Event) {
            self.0
                .lock()
                .unwrap()
                .push(crate::session::event_line(event));
        }
    }

    impl RecordingSink {
        pub fn lines(&self) -> Vec<String> {
            self.0.lock().unwrap().clone()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::testing::*;
    use super::*;
    use crate::session::testing::{fake, session};

    fn viewer(device_id: &str, tag: &str) -> (Arc<Viewer>, Arc<RecordingSink>) {
        let sink = Arc::new(RecordingSink::default());
        let v = Arc::new(Viewer::new(
            label_for(device_id),
            session(device_id, tag),
            sink.clone(),
        ));
        (v, sink)
    }

    #[test]
    fn labels_are_per_device_and_tauri_safe() {
        assert_eq!(
            label_for("e56b29e1-e5ac-4e68-9aa8-644e8e7444d7"),
            "dev-e56b29e1-e5ac-4e68-9aa8-644e8e7444d7"
        );
        assert_eq!(label_for("a b/c.d"), "dev-a_b_c_d");
    }

    #[test]
    fn two_sessions_are_isolated() {
        let reg = Registry::new();
        let (a, _) = viewer("d1", "a");
        let (b, _) = viewer("d2", "b");
        reg.insert(a);
        reg.insert(b);
        assert_eq!(reg.len(), 2);
        assert_eq!(fake(reg.get("dev-d1").unwrap().session()).tag(), "a");
        assert_eq!(fake(reg.get("dev-d2").unwrap().session()).tag(), "b");
        assert!(reg.get("dev-nope").is_none());
    }

    #[test]
    fn a_later_line_hits_only_its_own_label() {
        let reg = Registry::new();
        let (a, _) = viewer("d1", "a");
        let (b, _) = viewer("d2", "b");
        reg.insert(a);
        reg.insert(b);
        reg.get("dev-d1")
            .unwrap()
            .session()
            .apply_line(r#"{"tag":"a2"}"#)
            .unwrap();
        assert_eq!(fake(reg.get("dev-d1").unwrap().session()).tag(), "a2");
        assert_eq!(fake(reg.get("dev-d2").unwrap().session()).tag(), "b");
    }

    #[test]
    fn events_reach_only_their_own_sink_and_streaming_goes_once() {
        let (a, sink_a) = viewer("d1", "a");
        let (b, sink_b) = viewer("d2", "b");
        a.send(&Event::Ready);
        assert!(a.announce_streaming());
        assert!(!a.announce_streaming());
        b.send(&Event::Ready);
        assert_eq!(
            sink_a.lines(),
            vec![r#"{"event":"ready"}"#, r#"{"event":"streaming"}"#]
        );
        assert_eq!(sink_b.lines(), vec![r#"{"event":"ready"}"#]);
    }

    #[test]
    fn takeover_swaps_session_and_sink_and_stales_watchers() {
        let (a, old_sink) = viewer("d1", "old");
        a.announce_streaming();
        let gen = a.generation();
        let new_sink = Arc::new(RecordingSink::default());
        let t = a.take_over(session("d1", "new"), new_sink.clone());
        assert_eq!(fake(t.old_session).tag(), "old");
        assert_eq!(fake(a.session()).tag(), "new");
        assert!(!a.is_current(gen));
        assert!(a.is_current(a.generation()));
        assert!(a.announce_streaming());
        assert_eq!(old_sink.lines(), vec![r#"{"event":"streaming"}"#]);
        assert_eq!(new_sink.lines(), vec![r#"{"event":"streaming"}"#]);
        t.old_sink.event(&Event::Ready);
        assert_eq!(old_sink.lines().len(), 2);
    }

    #[test]
    fn remove_closes_and_stops_watchers() {
        let reg = Registry::new();
        let (a, _) = viewer("d1", "a");
        let gen = a.generation();
        reg.insert(a.clone());
        assert!(a.is_current(gen));
        assert!(reg.remove("dev-d1").is_some());
        assert!(a.is_closed());
        assert!(!a.is_current(gen));
        assert!(reg.is_empty());
        assert!(reg.remove("dev-d1").is_none());
    }
}
