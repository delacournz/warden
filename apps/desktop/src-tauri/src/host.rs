//! The single viewer host: one process, one window per device, many relays.
//!
//! Each relay connection carries one CLI's session. `Host::serve` turns its frames into window
//! operations through `WindowOps`, which is Tauri in the app and a recorder in tests.

use crate::ipc::{self, CloseReason, Conn, ToHost, ToRelay};
use crate::registry::{label_for, EventSink, Registry, Viewer};
use crate::session::{self, Event};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::mpsc;

/// The one dashboard window's label. Device windows are `dev-<deviceId>`, so the two never clash.
pub const DASHBOARD_LABEL: &str = "dashboard";

/// What the host needs from the windowing layer.
pub trait WindowOps: Send + Sync + 'static {
    /// Build the window for a new viewer and start its watchers.
    fn create(&self, viewer: &Arc<Viewer>) -> Result<(), String>;
    /// The same device was opened again: retitle, reload, focus, restart watchers.
    fn take_over(&self, viewer: &Arc<Viewer>);
    /// Close a window the host decided to close (EOF or dropped relay).
    fn close(&self, label: &str);
    /// Open the dashboard window (label `DASHBOARD_LABEL`), or show and focus it when it is up.
    fn show_dashboard(&self) -> Result<(), String>;
    /// The host is done: unlink the endpoint and exit the process.
    fn exit(&self);
}

/// A relay's half of the contract: `ready`/`streaming`/`error` frames and the final `closed`.
pub struct RelaySink {
    tx: mpsc::UnboundedSender<ToRelay>,
}

impl EventSink for RelaySink {
    fn event(&self, event: &Event) {
        let frame = match event {
            Event::Ready => ToRelay::Ready,
            Event::Streaming => ToRelay::Streaming,
            Event::Close { release } => ToRelay::Close { release: *release },
            Event::Error { message } => ToRelay::Error {
                message: (*message).to_string(),
            },
            Event::Signal { data } => ToRelay::Signal {
                data: (*data).clone(),
            },
            // Printed by the relay from the host's `closed` frame; never emitted by a session.
            Event::Closed { reason } => ToRelay::Closed { reason: *reason },
        };
        let _ = self.tx.send(frame);
    }

    fn closed(&self, reason: CloseReason) {
        let _ = self.tx.send(ToRelay::Closed { reason });
    }
}

pub struct Host<W: WindowOps> {
    windows: W,
    registry: Arc<Registry>,
    connections: AtomicUsize,
    exiting: AtomicBool,
    /// The dashboard window is up: it keeps the host alive like a device window does.
    dashboard: AtomicBool,
    grace: Duration,
}

/// True when `sink` is the one `viewer` currently reports to: this relay still owns the window.
fn owns(viewer: &Viewer, sink: &Arc<dyn EventSink>) -> bool {
    Arc::ptr_eq(&viewer.sink(), sink)
}

impl<W: WindowOps> Host<W> {
    pub fn new(windows: W, registry: Arc<Registry>, grace: Duration) -> Self {
        Self {
            windows,
            registry,
            connections: AtomicUsize::new(0),
            exiting: AtomicBool::new(false),
            dashboard: AtomicBool::new(false),
            grace,
        }
    }

    pub fn registry(&self) -> &Arc<Registry> {
        &self.registry
    }

    /// Exit after `grace` when no window is open and no relay is connected. A racing `open` inside
    /// the grace keeps the host alive.
    pub fn exit_when_idle(self: &Arc<Self>, grace: Duration) {
        let host = self.clone();
        tokio::spawn(async move {
            tokio::time::sleep(grace).await;
            if host.registry.is_empty()
                && !host.dashboard.load(Ordering::SeqCst)
                && host.connections.load(Ordering::SeqCst) == 0
                && !host.exiting.swap(true, Ordering::SeqCst)
            {
                log::info!("no windows and no relays left; exiting");
                host.windows.exit();
            }
        });
    }

    /// The user closed a window (or the host destroyed it): tell its relay, drop the session.
    pub fn on_window_closed(self: &Arc<Self>, label: &str) {
        if label == DASHBOARD_LABEL {
            self.dashboard.store(false, Ordering::SeqCst);
        }
        if let Some(viewer) = self.registry.remove(label) {
            viewer.sink().closed(CloseReason::Window);
        }
        self.exit_when_idle(self.grace);
    }

    /// Open or focus the dashboard (an app launch's frame, or the Dock icon clicked with no window up).
    pub fn show_dashboard(&self) -> Result<(), String> {
        self.windows.show_dashboard()?;
        self.dashboard.store(true, Ordering::SeqCst);
        Ok(())
    }

    /// Serve one relay until it ends.
    pub async fn serve(self: Arc<Self>, conn: Conn) {
        self.connections.fetch_add(1, Ordering::SeqCst);
        let Conn { mut reader, writer } = conn;
        let (tx, rx) = mpsc::unbounded_channel();
        let writer_task = tokio::spawn(write_frames(writer, rx));
        let sink: Arc<dyn EventSink> = Arc::new(RelaySink { tx: tx.clone() });

        if let Some(viewer) = self.open(&mut reader, &sink, &tx).await {
            self.pump(&mut reader, &viewer, &sink).await;
        }

        drop(sink);
        drop(tx);
        let _ = writer_task.await;
        self.connections.fetch_sub(1, Ordering::SeqCst);
        self.exit_when_idle(self.grace);
    }

    /// Handle the first frame. Returns the viewer this relay now owns, or None when it ended.
    async fn open<R: tokio::io::AsyncBufRead + Unpin>(
        &self,
        reader: &mut R,
        sink: &Arc<dyn EventSink>,
        tx: &mpsc::UnboundedSender<ToRelay>,
    ) -> Option<Arc<Viewer>> {
        let refuse = |message: String| {
            let _ = tx.send(ToRelay::Error { message });
            None
        };
        let line = match ipc::read_frame::<_, ToHost>(reader).await {
            Ok(Some(ToHost::Open { proto, line })) if proto == ipc::PROTO => line,
            Ok(Some(ToHost::Open { proto, .. })) => {
                return refuse(format!(
                    "viewer protocol {proto} is not {}; reinstall the viewer",
                    ipc::PROTO
                ))
            }
            Ok(Some(ToHost::Dashboard)) => {
                if self.exiting.load(Ordering::SeqCst) {
                    let _ = tx.send(ToRelay::Closed {
                        reason: CloseReason::Shutdown,
                    });
                    return None;
                }
                return match self.show_dashboard() {
                    Ok(()) => {
                        let _ = tx.send(ToRelay::Ready);
                        None
                    }
                    Err(e) => refuse(format!("could not open the dashboard: {e}")),
                };
            }
            Ok(Some(_)) => return refuse("expected an open frame first".into()),
            Ok(None) => return None,
            Err(e) => return refuse(format!("bad open frame: {e}")),
        };
        if self.exiting.load(Ordering::SeqCst) {
            let _ = tx.send(ToRelay::Closed {
                reason: CloseReason::Shutdown,
            });
            return None;
        }
        let session = match session::parse_start(&line) {
            Ok(s) => s,
            Err(e) => return refuse(e.to_string()),
        };
        let label = label_for(&session.device_id());

        if let Some(viewer) = self.registry.get(&label) {
            let takeover = viewer.take_over(session, sink.clone());
            takeover.old_sink.closed(CloseReason::Superseded);
            takeover.old_session.superseded();
            self.windows.take_over(&viewer);
            viewer.send(&Event::Ready);
            return Some(viewer);
        }

        let viewer = Arc::new(Viewer::new(label.clone(), session, sink.clone()));
        self.registry.insert(viewer.clone());
        match self.windows.create(&viewer) {
            Ok(()) => {
                viewer.send(&Event::Ready);
                Some(viewer)
            }
            Err(e) => {
                self.registry.remove(&label);
                refuse(format!("could not open the window: {e}"))
            }
        }
    }

    /// Apply refreshes until EOF or the relay drops, then close or detach.
    async fn pump<R: tokio::io::AsyncBufRead + Unpin>(
        &self,
        reader: &mut R,
        viewer: &Arc<Viewer>,
        sink: &Arc<dyn EventSink>,
    ) {
        let eof = loop {
            match ipc::read_frame::<_, ToHost>(reader).await {
                Ok(Some(ToHost::Refresh { line })) => {
                    if !owns(viewer, sink) {
                        continue;
                    }
                    if let Err(e) = viewer.session().apply_line(&line) {
                        log::warn!("ignoring refresh for {}: {e}", viewer.label());
                    }
                }
                Ok(Some(ToHost::Eof)) => break true,
                Ok(Some(ToHost::Open { .. })) => {
                    log::warn!("ignoring a second open frame on one relay")
                }
                Ok(Some(ToHost::Dashboard)) => {
                    log::warn!("ignoring a dashboard frame on a session relay")
                }
                Ok(None) => break false,
                Err(e) => {
                    log::warn!("relay for {} dropped: {e}", viewer.label());
                    break false;
                }
            }
        };
        if !owns(viewer, sink) || viewer.is_closed() {
            return;
        }
        match session::eof_action(viewer.session().detached()) {
            session::EofAction::HoldUntilExpiry => sink.closed(CloseReason::Detached),
            session::EofAction::Exit => {
                self.registry.remove(viewer.label());
                if eof {
                    sink.closed(CloseReason::Eof);
                }
                self.windows.close(viewer.label());
            }
        }
    }
}

/// Drain the relay's frames onto the socket. Ends after `closed`/`error` or when every sender is gone.
async fn write_frames(
    mut writer: Box<dyn tokio::io::AsyncWrite + Send + Unpin>,
    mut rx: mpsc::UnboundedReceiver<ToRelay>,
) {
    while let Some(frame) = rx.recv().await {
        let last = matches!(frame, ToRelay::Closed { .. } | ToRelay::Error { .. });
        if ipc::write_frame(&mut writer, &frame).await.is_err() || last {
            break;
        }
    }
    let _ = tokio::io::AsyncWriteExt::shutdown(&mut writer).await;
}

/// The host wired to in-memory relays and a recording window layer, for the core's tests and for a
/// session kind's own host-level tests.
#[cfg(test)]
pub mod testing {
    use super::*;
    use crate::relay::{relay, StdinMsg};
    use std::sync::Mutex;

    #[derive(Default)]
    pub struct Recorder {
        pub created: Mutex<Vec<String>>,
        pub taken_over: Mutex<Vec<String>>,
        pub closed: Mutex<Vec<String>>,
        pub dashboards: AtomicUsize,
        pub exited: AtomicBool,
    }

    #[derive(Clone, Default)]
    pub struct FakeWindows(pub Arc<Recorder>);

    impl WindowOps for FakeWindows {
        fn create(&self, viewer: &Arc<Viewer>) -> Result<(), String> {
            self.0
                .created
                .lock()
                .unwrap()
                .push(viewer.label().to_string());
            Ok(())
        }
        fn take_over(&self, viewer: &Arc<Viewer>) {
            self.0
                .taken_over
                .lock()
                .unwrap()
                .push(viewer.label().to_string());
        }
        fn close(&self, label: &str) {
            self.0.closed.lock().unwrap().push(label.to_string());
        }
        fn show_dashboard(&self) -> Result<(), String> {
            self.0.dashboards.fetch_add(1, Ordering::SeqCst);
            Ok(())
        }
        fn exit(&self) {
            self.0.exited.store(true, Ordering::SeqCst);
        }
    }

    /// An app launch's connection: send `dashboard`, return the host's one reply.
    pub async fn open_dashboard(host: &Arc<Host<FakeWindows>>) -> Option<ToRelay> {
        let (launch_side, host_side) = tokio::io::duplex(64 * 1024);
        let (hr, hw) = tokio::io::split(host_side);
        let (lr, mut lw) = tokio::io::split(launch_side);
        tokio::spawn(host.clone().serve(Conn {
            reader: tokio::io::BufReader::new(Box::new(hr)),
            writer: Box::new(hw),
        }));
        ipc::write_frame(&mut lw, &ToHost::Dashboard).await.unwrap();
        let mut reader = tokio::io::BufReader::new(lr);
        ipc::read_frame(&mut reader).await.unwrap()
    }

    pub fn start_line(device_id: &str, tag: &str, detached: bool) -> String {
        crate::session::testing::line(device_id, tag, detached)
    }

    /// A relay wired to the host through an in-memory pipe. Returns its stdin, its exit code and
    /// its stdout lines once it ends.
    pub struct TestRelay {
        pub stdin: mpsc::UnboundedSender<StdinMsg>,
        pub done: tokio::task::JoinHandle<(i32, Vec<String>)>,
    }

    pub fn connect(host: &Arc<Host<FakeWindows>>, line: String) -> TestRelay {
        let (relay_side, host_side) = tokio::io::duplex(64 * 1024);
        let (hr, hw) = tokio::io::split(host_side);
        let (rr, rw) = tokio::io::split(relay_side);
        let host_conn = Conn {
            reader: tokio::io::BufReader::new(Box::new(hr)),
            writer: Box::new(hw),
        };
        let relay_conn = Conn {
            reader: tokio::io::BufReader::new(Box::new(rr)),
            writer: Box::new(rw),
        };
        tokio::spawn(host.clone().serve(host_conn));
        let (stdin, rx) = mpsc::unbounded_channel();
        let done = tokio::spawn(async move {
            let mut out = Vec::new();
            let code = relay(line, rx, relay_conn, &mut out).await;
            let lines = String::from_utf8(out)
                .unwrap()
                .lines()
                .map(str::to_owned)
                .collect();
            (code, lines)
        });
        TestRelay { stdin, done }
    }

    pub async fn settle() {
        tokio::time::sleep(Duration::from_millis(50)).await;
    }

    pub fn host() -> (Arc<Host<FakeWindows>>, Arc<Recorder>) {
        let windows = FakeWindows::default();
        let rec = windows.0.clone();
        let host = Arc::new(Host::new(
            windows,
            Arc::new(Registry::new()),
            Duration::from_millis(100),
        ));
        (host, rec)
    }
}

#[cfg(test)]
mod tests {
    use super::testing::*;
    use super::*;
    use crate::relay::StdinMsg;
    use crate::session::testing::fake;

    #[tokio::test]
    async fn a_dashboard_frame_opens_the_dashboard_and_answers_ready() {
        let (host, rec) = host();
        assert_eq!(open_dashboard(&host).await, Some(ToRelay::Ready));
        assert_eq!(rec.dashboards.load(Ordering::SeqCst), 1);
        assert!(host.registry().is_empty());
    }

    #[tokio::test]
    async fn an_open_dashboard_keeps_the_host_up_until_it_closes() {
        let (host, rec) = host();
        open_dashboard(&host).await;
        tokio::time::sleep(Duration::from_millis(250)).await;
        assert!(!rec.exited.load(Ordering::SeqCst));
        host.on_window_closed(DASHBOARD_LABEL);
        tokio::time::sleep(Duration::from_millis(250)).await;
        assert!(rec.exited.load(Ordering::SeqCst));
    }

    #[tokio::test]
    async fn a_dashboard_on_an_exiting_host_asks_for_a_retry() {
        let (host, rec) = host();
        host.exit_when_idle(Duration::from_millis(1));
        settle().await;
        assert_eq!(
            open_dashboard(&host).await,
            Some(ToRelay::Closed {
                reason: CloseReason::Shutdown
            })
        );
        assert_eq!(rec.dashboards.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn two_relays_get_two_windows_and_eof_closes_only_its_own() {
        let (host, rec) = host();
        let d1 = connect(&host, start_line("d1", "tag_1", false));
        let d2 = connect(&host, start_line("d2", "tag_2", false));
        settle().await;
        assert_eq!(rec.created.lock().unwrap().len(), 2);
        assert_eq!(host.registry().len(), 2);

        d1.stdin.send(StdinMsg::Eof).unwrap();
        let (code, out) = d1.done.await.unwrap();
        assert_eq!(code, 0);
        assert_eq!(
            out,
            vec![
                r#"{"event":"ready"}"#,
                r#"{"event":"closed","reason":"eof"}"#
            ]
        );
        assert_eq!(*rec.closed.lock().unwrap(), vec!["dev-d1"]);
        assert!(host.registry().get("dev-d1").is_none());
        assert!(host.registry().get("dev-d2").is_some());
        assert!(!rec.exited.load(Ordering::SeqCst));

        drop(d2.stdin);
        let (code, _) = d2.done.await.unwrap();
        assert_eq!(code, 0);
        settle().await;
        assert_eq!(*rec.closed.lock().unwrap(), vec!["dev-d1", "dev-d2"]);
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert!(rec.exited.load(Ordering::SeqCst));
    }

    #[tokio::test]
    async fn a_dropped_relay_closes_its_attached_window() {
        let (host, rec) = host();
        let d1 = connect(&host, start_line("d1", "tag_1", false));
        let d2 = connect(&host, start_line("d2", "tag_2", false));
        settle().await;
        d2.done.abort();
        settle().await;
        assert_eq!(*rec.closed.lock().unwrap(), vec!["dev-d2"]);
        assert!(host.registry().get("dev-d1").is_some());
        drop(d1);
    }

    #[tokio::test]
    async fn refreshes_reach_only_their_own_session() {
        let (host, _) = host();
        let d1 = connect(&host, start_line("d1", "tag_1", false));
        let _d2 = connect(&host, start_line("d2", "tag_2", false));
        settle().await;
        d1.stdin
            .send(StdinMsg::Line(r#"{"tag":"tag_1b"}"#.into()))
            .unwrap();
        settle().await;
        let reg = host.registry();
        assert_eq!(fake(reg.get("dev-d1").unwrap().session()).tag(), "tag_1b");
        assert_eq!(fake(reg.get("dev-d2").unwrap().session()).tag(), "tag_2");
    }

    #[tokio::test]
    async fn detached_eof_keeps_the_window_and_the_relay_exits() {
        let (host, rec) = host();
        let d1 = connect(&host, start_line("d1", "tag_1", true));
        d1.stdin.send(StdinMsg::Eof).unwrap();
        let (code, out) = d1.done.await.unwrap();
        assert_eq!(code, 0);
        assert_eq!(
            out,
            vec![
                r#"{"event":"ready"}"#,
                r#"{"event":"closed","reason":"detached"}"#
            ]
        );
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert!(rec.closed.lock().unwrap().is_empty());
        assert!(host.registry().get("dev-d1").is_some());
        assert!(!rec.exited.load(Ordering::SeqCst));

        host.on_window_closed("dev-d1");
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert!(host.registry().is_empty());
        assert!(rec.exited.load(Ordering::SeqCst));
    }

    #[tokio::test]
    async fn the_same_device_twice_supersedes_the_first_relay() {
        let (host, rec) = host();
        let first = connect(&host, start_line("d1", "tag_old", false));
        settle().await;
        let old = fake(host.registry().get("dev-d1").unwrap().session());
        let second = connect(&host, start_line("d1", "tag_new", false));
        let (code, out) = first.done.await.unwrap();
        assert_eq!(code, 0);
        assert_eq!(
            out,
            vec![
                r#"{"event":"ready"}"#,
                r#"{"event":"closed","reason":"superseded"}"#
            ]
        );
        assert_eq!(rec.created.lock().unwrap().len(), 1);
        assert_eq!(*rec.taken_over.lock().unwrap(), vec!["dev-d1"]);
        let viewer = host.registry().get("dev-d1").unwrap();
        assert_eq!(fake(viewer.session()).tag(), "tag_new");
        assert!(old.was_superseded());
        assert!(rec.closed.lock().unwrap().is_empty());

        second.stdin.send(StdinMsg::Eof).unwrap();
        let (code, out) = second.done.await.unwrap();
        assert_eq!(code, 0);
        assert_eq!(
            out,
            vec![
                r#"{"event":"ready"}"#,
                r#"{"event":"closed","reason":"eof"}"#
            ]
        );
        assert_eq!(*rec.closed.lock().unwrap(), vec!["dev-d1"]);
    }

    #[tokio::test]
    async fn the_user_closing_a_window_ends_its_relay() {
        let (host, _) = host();
        let d1 = connect(&host, start_line("d1", "tag_1", false));
        settle().await;
        host.registry().get("dev-d1").unwrap().announce_streaming();
        host.on_window_closed("dev-d1");
        let (code, out) = d1.done.await.unwrap();
        assert_eq!(code, 0);
        assert_eq!(
            out,
            vec![
                r#"{"event":"ready"}"#,
                r#"{"event":"streaming"}"#,
                r#"{"event":"closed","reason":"window"}"#
            ]
        );
        drop(d1.stdin);
    }

    #[tokio::test]
    async fn the_close_prompt_choice_reaches_only_its_relay_before_closed() {
        let (host, _) = host();
        let d1 = connect(&host, start_line("d1", "tag_1", false));
        let d2 = connect(&host, start_line("d2", "tag_2", false));
        settle().await;
        host.registry()
            .get("dev-d1")
            .unwrap()
            .send(&Event::Close { release: true });
        host.on_window_closed("dev-d1");
        let (code, out) = d1.done.await.unwrap();
        assert_eq!(code, 0);
        assert_eq!(
            out,
            vec![
                r#"{"event":"ready"}"#,
                r#"{"event":"close","release":true}"#,
                r#"{"event":"closed","reason":"window"}"#,
            ]
        );
        assert!(host.registry().get("dev-d2").is_some());
        d2.stdin.send(StdinMsg::Eof).unwrap();
        let (_, out) = d2.done.await.unwrap();
        assert_eq!(
            out,
            vec![
                r#"{"event":"ready"}"#,
                r#"{"event":"closed","reason":"eof"}"#
            ]
        );
    }

    #[tokio::test]
    async fn a_bad_session_line_fails_the_relay_with_exit_1() {
        let (host, rec) = host();
        let bad = start_line("d1", "", false);
        let d1 = connect(&host, bad);
        let (code, out) = d1.done.await.unwrap();
        assert_eq!(code, 1);
        assert_eq!(out.len(), 1);
        assert!(out[0].starts_with(r#"{"event":"error","message":"#));
        assert!(rec.created.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn a_warden_session_relays_signalling_both_ways() {
        let (host, rec) = host();
        let line = r#"{"kind":"warden","deviceId":"d1","title":"t","platform":"ios","scope":"view","detached":false}"#;
        let d1 = connect(&host, line.to_string());
        settle().await;
        assert_eq!(*rec.created.lock().unwrap(), vec!["dev-d1"]);
        d1.stdin
            .send(StdinMsg::Line(r#"{"t":"offer","sdp":"v=0"}"#.into()))
            .unwrap();
        settle().await;
        let viewer = host.registry().get("dev-d1").unwrap();
        let session = viewer
            .session()
            .into_any()
            .downcast::<crate::warden::WardenSession>()
            .ok()
            .unwrap();
        let seen = Arc::new(std::sync::Mutex::new(Vec::new()));
        let sink = seen.clone();
        session.subscribe(Box::new(move |v| {
            sink.lock().unwrap().push(v.to_string());
            true
        }));
        assert_eq!(*seen.lock().unwrap(), vec![r#"{"sdp":"v=0","t":"offer"}"#]);
        let answer = serde_json::json!({"t": "answer", "sdp": "a"});
        viewer.send(&Event::Signal { data: &answer });
        settle().await;
        d1.stdin.send(StdinMsg::Eof).unwrap();
        let (code, out) = d1.done.await.unwrap();
        assert_eq!(code, 0);
        assert_eq!(
            out,
            vec![
                r#"{"event":"ready"}"#,
                r#"{"event":"signal","data":{"sdp":"a","t":"answer"}}"#,
                r#"{"event":"closed","reason":"eof"}"#,
            ]
        );
    }

    #[tokio::test]
    async fn the_token_never_reaches_relay_stdout() {
        let (host, _) = host();
        let d1 = connect(&host, start_line("d1", "tag_secret", false));
        settle().await;
        d1.stdin.send(StdinMsg::Eof).unwrap();
        let (_, out) = d1.done.await.unwrap();
        assert!(out.iter().all(|l| !l.contains("tag_secret")));
    }
}
