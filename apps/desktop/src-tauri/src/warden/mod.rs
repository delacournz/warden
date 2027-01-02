//! The `warden` session kind: a self-hosted device streamed by `warden __device-stream`.
//!
//! The webview is the WebRTC peer (on Linux it asks `native_view::peer` to be it). Rust only relays signalling: later stdin lines (the publisher's
//! `offer`, `candidate`, `end-of-candidates`, `state`, `stats`, and `__device-stream`'s own `screen`,
//! `stays-running`, `shutdown-deletes`, `input-error` and `screenshot`) go to the window, and the window's `answer`, `candidate`, `end-of-candidates`
//! and `close` come back out as `{"event":"signal","data":…}` for the CLI to pipe to the publisher.
//! No token and no API here, and no media outside `native_view`.

pub mod commands;

use crate::registry::Viewer;
use crate::session::{Kind, Platform, Scope, Session, StartError};
use serde::Deserialize;
use serde_json::Value;
use std::any::Any;
use std::sync::{Arc, Mutex};

/// Signalling lines kept for a window that subscribes late (or reloads). Past it the log stops
/// growing; live lines still reach the window.
const MAX_LOG: usize = 512;

/// Never replayed: `stats` (only the latest matters, every second), `input-error` (a notice
/// for input already gone; a failing live touch refuses every move at ~60 Hz), `screenshot`
/// (an answer to one request, megabytes of base64 a reload must not see again) and `conditions`
/// (answers to one tools-window request; the viewer re-queries on every subscribe).
const NOT_LOGGED: &[&str] = &["stats", "input-error", "screenshot", "conditions"];

/// The window's outbound types: the only lines `warden_signal` passes on.
pub const OUTBOUND: &[&str] = &["answer", "candidate", "end-of-candidates", "close"];

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Line {
    #[allow(dead_code)]
    kind: Kind,
    device_id: String,
    title: String,
    platform: Platform,
    scope: Scope,
    #[serde(default)]
    detached: bool,
    #[serde(default)]
    ice_servers: Option<Value>,
}

/// Where the window's signalling goes: a Tauri channel in the app, a recorder in tests. Returns
/// false when the window is gone.
pub type Subscriber = Box<dyn Fn(&Value) -> bool + Send + Sync>;

#[derive(Default)]
struct Signals {
    /// Every non-`stats` line so far, replayed to each new subscriber in order.
    log: Vec<Value>,
    subscriber: Option<Subscriber>,
}

pub struct WardenSession {
    device_id: String,
    title: String,
    platform: Platform,
    scope: Scope,
    /// RTCIceServer[] for the page's peer. A BYO TURN credential may be in here: it goes to the
    /// window through `warden_subscribe` only, never `viewer_info`, logs or argv.
    ice_servers: Value,
    signals: Mutex<Signals>,
}

/// `{"kind":"warden","deviceId","title","platform","scope","detached":false,"iceServers"?}`.
pub fn parse(line: &str) -> Result<Arc<dyn Session>, StartError> {
    let l: Line =
        serde_json::from_str(line.trim()).map_err(|e| StartError::Invalid(e.to_string()))?;
    if l.device_id.is_empty() {
        return Err(StartError::Invalid("deviceId must be non-empty".into()));
    }
    if l.detached {
        return Err(StartError::Invalid(
            "a warden session cannot be detached".into(),
        ));
    }
    let ice_servers = match l.ice_servers {
        None | Some(Value::Null) => Value::Array(vec![]),
        Some(Value::Array(servers)) if servers.iter().all(Value::is_object) => {
            Value::Array(servers)
        }
        Some(_) => {
            return Err(StartError::Invalid(
                "iceServers must be an array of objects".into(),
            ))
        }
    };
    Ok(Arc::new(WardenSession {
        device_id: l.device_id,
        title: l.title,
        platform: l.platform,
        scope: l.scope,
        ice_servers,
        signals: Mutex::new(Signals::default()),
    }))
}

/// A line's `t`, when it is a JSON object with a string one.
fn tag(value: &Value) -> Option<&str> {
    value.as_object()?.get("t")?.as_str()
}

impl WardenSession {
    pub fn ice_servers(&self) -> Value {
        self.ice_servers.clone()
    }

    /// Hand the window every line so far, then each new one as it comes. A second subscriber (a
    /// reload) replaces the first and gets the same replay.
    pub fn subscribe(&self, subscriber: Subscriber) {
        let mut signals = self.signals.lock().unwrap_or_else(|e| e.into_inner());
        for line in &signals.log {
            if !subscriber(line) {
                return;
            }
        }
        signals.subscriber = Some(subscriber);
    }

    /// A line from the window, checked before it goes to the CLI: one of `OUTBOUND`.
    pub fn outbound(data: &Value) -> Result<(), String> {
        match tag(data) {
            Some(t) if OUTBOUND.contains(&t) => Ok(()),
            Some(t) => Err(format!("{t} is not a signalling line the window sends")),
            None => Err("a signalling line is an object with a string t".into()),
        }
    }
}

impl Session for WardenSession {
    fn kind(&self) -> Kind {
        Kind::Warden
    }
    fn device_id(&self) -> String {
        self.device_id.clone()
    }
    fn title(&self) -> String {
        self.title.clone()
    }
    fn scope(&self) -> Scope {
        self.scope
    }
    fn platform(&self) -> Platform {
        self.platform
    }
    fn detached(&self) -> bool {
        false
    }
    /// A publisher line from the CLI: to the window now, and kept for a later subscriber unless it
    /// is in `NOT_LOGGED` or the log is full.
    fn apply_line(&self, line: &str) -> Result<(), String> {
        let value: Value = serde_json::from_str(line.trim())
            .map_err(|e| format!("not a JSON line ({})", e.classify() as u8))?;
        let t = tag(&value).ok_or("a signalling line is an object with a string t")?;
        let mut signals = self.signals.lock().unwrap_or_else(|e| e.into_inner());
        if !NOT_LOGGED.contains(&t) && signals.log.len() < MAX_LOG {
            signals.log.push(value.clone());
        }
        if let Some(subscriber) = &signals.subscriber {
            if !subscriber(&value) {
                signals.subscriber = None;
            }
        }
        Ok(())
    }
    fn started(&self, _handle: &tauri::AppHandle, _viewer: &Arc<Viewer>) {}
    fn into_any(self: Arc<Self>) -> Arc<dyn Any + Send + Sync> {
        self
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::session::info;
    use std::sync::Mutex as StdMutex;

    const LINE: &str = r#"{"kind":"warden","deviceId":"d1","title":"iPhone 17 · warden","platform":"ios","scope":"drive","detached":false,"iceServers":[{"urls":["stun:stun.cloudflare.com:3478"]}]}"#;

    fn session(line: &str) -> Arc<WardenSession> {
        parse(line)
            .ok()
            .unwrap()
            .into_any()
            .downcast::<WardenSession>()
            .ok()
            .unwrap()
    }

    fn recorder() -> (Subscriber, Arc<StdMutex<Vec<String>>>) {
        let seen = Arc::new(StdMutex::new(Vec::new()));
        let sink = seen.clone();
        (
            Box::new(move |v: &Value| {
                sink.lock().unwrap().push(v.to_string());
                true
            }),
            seen,
        )
    }

    #[test]
    fn parses_the_first_line_and_keeps_ice_servers_out_of_viewer_info() {
        let s = session(LINE);
        let json = serde_json::to_value(info(s.as_ref())).unwrap();
        assert_eq!(
            json,
            serde_json::json!({
                "kind": "warden",
                "deviceId": "d1",
                "scope": "drive",
                "title": "iPhone 17 · warden",
                "platform": "ios",
                "detached": false
            })
        );
        assert_eq!(
            s.ice_servers(),
            serde_json::json!([{"urls": ["stun:stun.cloudflare.com:3478"]}])
        );
    }

    #[test]
    fn missing_ice_servers_mean_none() {
        let s = session(
            r#"{"kind":"warden","deviceId":"d1","title":"t","platform":"android","scope":"view"}"#,
        );
        assert_eq!(s.ice_servers(), serde_json::json!([]));
        assert_eq!(s.scope(), Scope::View);
    }

    #[test]
    fn refuses_a_detached_session_bad_ice_servers_and_unknown_fields() {
        let bad = [
            r#"{"kind":"warden","deviceId":"d1","title":"t","platform":"ios","scope":"view","detached":true}"#,
            r#"{"kind":"warden","deviceId":"d1","title":"t","platform":"ios","scope":"view","iceServers":"x"}"#,
            r#"{"kind":"warden","deviceId":"d1","title":"t","platform":"ios","scope":"view","iceServers":[1]}"#,
            r#"{"kind":"warden","deviceId":"","title":"t","platform":"ios","scope":"view"}"#,
            r#"{"kind":"warden","deviceId":"d1","title":"t","platform":"ios","scope":"view","token":"x"}"#,
        ];
        for line in bad {
            assert!(matches!(parse(line), Err(StartError::Invalid(_))), "{line}");
        }
    }

    #[test]
    fn a_late_subscriber_gets_every_line_but_stats_then_live_ones() {
        let s = session(LINE);
        s.apply_line(r#"{"t":"offer","sdp":"v=0"}"#).unwrap();
        s.apply_line(r#"{"t":"stats","fps":60}"#).unwrap();
        s.apply_line(r#"{"t":"candidate","candidate":"c1"}"#)
            .unwrap();
        let (sub, seen) = recorder();
        s.subscribe(sub);
        s.apply_line(r#"{"t":"stats","fps":59}"#).unwrap();
        assert_eq!(
            *seen.lock().unwrap(),
            vec![
                r#"{"sdp":"v=0","t":"offer"}"#,
                r#"{"candidate":"c1","t":"candidate"}"#,
                r#"{"fps":59,"t":"stats"}"#,
            ]
        );
        let (again, seen_again) = recorder();
        s.subscribe(again);
        assert_eq!(seen_again.lock().unwrap().len(), 2);
    }

    #[test]
    fn past_the_log_cap_lines_still_reach_the_window() {
        let s = session(LINE);
        for i in 0..MAX_LOG + 10 {
            s.apply_line(&format!(r#"{{"t":"candidate","candidate":"c{i}"}}"#))
                .unwrap();
        }
        let (sub, seen) = recorder();
        s.subscribe(sub);
        assert_eq!(seen.lock().unwrap().len(), MAX_LOG);
        s.apply_line(r#"{"t":"state","state":"closed"}"#).unwrap();
        assert_eq!(
            seen.lock().unwrap().last().map(String::as_str),
            Some(r#"{"state":"closed","t":"state"}"#)
        );
    }

    #[test]
    fn input_errors_go_live_but_are_never_replayed() {
        let s = session(LINE);
        let (sub, seen) = recorder();
        s.subscribe(sub);
        s.apply_line(r#"{"t":"input-error","type":"touch","message":"not_down"}"#)
            .unwrap();
        assert_eq!(seen.lock().unwrap().len(), 1);
        let (again, seen_again) = recorder();
        s.subscribe(again);
        assert!(seen_again.lock().unwrap().is_empty());
    }

    #[test]
    fn screenshot_chunks_go_live_but_are_never_replayed() {
        let s = session(LINE);
        let (sub, seen) = recorder();
        s.subscribe(sub);
        s.apply_line(r#"{"t":"screenshot","id":"s1","seq":0,"last":true,"data":"AQID"}"#)
            .unwrap();
        assert_eq!(seen.lock().unwrap().len(), 1);
        let (again, seen_again) = recorder();
        s.subscribe(again);
        assert!(seen_again.lock().unwrap().is_empty());
    }

    #[test]
    fn a_conditions_line_is_live_only_never_replayed() {
        let s = session(LINE);
        let (sub, seen) = recorder();
        s.subscribe(sub);
        s.apply_line(r#"{"t":"conditions","id":"c1"}"#).unwrap();
        assert_eq!(seen.lock().unwrap().len(), 1);
        let (again, seen_again) = recorder();
        s.subscribe(again);
        assert!(seen_again.lock().unwrap().is_empty());
    }

    #[test]
    fn a_gone_window_stops_getting_lines() {
        let s = session(LINE);
        let calls = Arc::new(StdMutex::new(0));
        let counter = calls.clone();
        s.subscribe(Box::new(move |_| {
            *counter.lock().unwrap() += 1;
            false
        }));
        s.apply_line(r#"{"t":"state","state":"connected"}"#)
            .unwrap();
        s.apply_line(r#"{"t":"state","state":"closed"}"#).unwrap();
        assert_eq!(*calls.lock().unwrap(), 1);
    }

    #[test]
    fn later_lines_must_be_tagged_objects() {
        let s = session(LINE);
        assert!(s.apply_line("nope").is_err());
        assert!(s.apply_line(r#"{"sdp":"x"}"#).is_err());
        assert!(s.apply_line(r#"[1]"#).is_err());
    }

    #[test]
    fn the_window_may_send_only_answer_candidates_and_close() {
        for ok in OUTBOUND {
            assert!(WardenSession::outbound(&serde_json::json!({"t": ok})).is_ok());
        }
        assert!(WardenSession::outbound(&serde_json::json!({"t": "offer"})).is_err());
        assert!(WardenSession::outbound(&serde_json::json!({"sdp": "x"})).is_err());
        assert!(WardenSession::outbound(&serde_json::json!("answer")).is_err());
    }
}
