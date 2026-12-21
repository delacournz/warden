//! The session a CLI hands over on stdin (relayed to the host), and the stdout events going back.
//!
//! The first stdin line names its `kind` (missing means `provider`) and `parse_start` hands the
//! line to that kind's parser, or refuses a kind this build does not carry. Everything else in the core (registry, host, relay, window) sees
//! a session only through the `Session` trait, so a kind's module can be removed without touching
//! them. A kind keeps its secrets (a token, say) inside its own type and never serialises them
//! towards the webview.

use crate::registry::Viewer;
use serde::{Deserialize, Serialize};
use std::any::Any;
use std::io::Write;
use std::sync::Arc;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Scope {
    View,
    Drive,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Platform {
    Ios,
    Android,
}

/// Who serves the device: `warden` (a self-hosted device streamed by warden itself) or `provider`
/// (a hosted cloud device; the default when the first line has no `kind`). A build that does not
/// carry a kind refuses it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Provider,
    Warden,
    /// A fake kind for the core's own tests (`testing::FakeSession`).
    #[cfg(test)]
    Test,
}

impl std::fmt::Display for Kind {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let name = match self {
            Kind::Provider => "provider",
            Kind::Warden => "warden",
            #[cfg(test)]
            Kind::Test => "test",
        };
        f.write_str(name)
    }
}

/// One device window's session, whatever its kind. Core code only ever holds this trait object.
pub trait Session: Send + Sync + 'static {
    fn kind(&self) -> Kind;
    fn device_id(&self) -> String;
    fn title(&self) -> String;
    fn scope(&self) -> Scope;
    fn platform(&self) -> Platform;
    /// The parent will not keep stdin open: EOF no longer ends the session.
    fn detached(&self) -> bool;
    /// Kind-specific `viewer_info` fields, flattened next to the core ones. Never a secret.
    fn info_extra(&self) -> serde_json::Map<String, serde_json::Value> {
        serde_json::Map::new()
    }
    /// A later stdin line (the relay's `refresh` frame). An error is logged and the line dropped.
    fn apply_line(&self, line: &str) -> Result<(), String>;
    /// A takeover replaced this session: release what it held. Runs on the host's tokio runtime.
    fn superseded(&self) {}
    /// The session's window was created or taken over: start this generation's watchers.
    fn started(&self, _handle: &tauri::AppHandle, _viewer: &Arc<Viewer>) {}
    /// For a kind's own commands, to get their concrete type back (`Arc::downcast`).
    fn into_any(self: Arc<Self>) -> Arc<dyn Any + Send + Sync>;
}

/// What the webview may know: the core fields plus the kind's `info_extra`.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ViewerInfo {
    pub kind: Kind,
    pub device_id: String,
    pub scope: Scope,
    pub title: String,
    pub platform: Platform,
    pub detached: bool,
    #[serde(flatten)]
    pub extra: serde_json::Map<String, serde_json::Value>,
}

pub fn info(session: &dyn Session) -> ViewerInfo {
    ViewerInfo {
        kind: session.kind(),
        device_id: session.device_id(),
        scope: session.scope(),
        title: session.title(),
        platform: session.platform(),
        detached: session.detached(),
        extra: session.info_extra(),
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum StartError {
    Eof,
    Read(String),
    Invalid(String),
    /// A kind this build does not carry.
    Unsupported(Kind),
}

impl std::fmt::Display for StartError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            StartError::Eof => write!(f, "stdin closed before the session line"),
            StartError::Read(e) => write!(f, "could not read stdin: {e}"),
            StartError::Invalid(e) => write!(f, "invalid session JSON: {e}"),
            StartError::Unsupported(kind) => {
                write!(f, "{kind} sessions are not supported in this build")
            }
        }
    }
}

/// Just the `kind` of a first line; the kind's own parser reads the rest.
#[derive(Deserialize)]
struct Head {
    #[serde(default)]
    kind: Option<Kind>,
}

/// Parse a first stdin line into its kind's session.
pub fn parse_start(line: &str) -> Result<Arc<dyn Session>, StartError> {
    let head: Head =
        serde_json::from_str(line.trim()).map_err(|e| StartError::Invalid(e.to_string()))?;
    match head.kind.unwrap_or(Kind::Provider) {
        Kind::Warden => crate::warden::parse(line),
        Kind::Provider => crate::provider::session::parse(line),
        #[cfg(test)]
        Kind::Test => testing::parse(line),
        // Unreachable while this build carries every kind; a build that drops one refuses it here.
        #[allow(unreachable_patterns)]
        other => Err(StartError::Unsupported(other)),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EofAction {
    /// The parent died: close the window and exit 0.
    Exit,
    /// Detached: the window stays until the session ends some other way.
    HoldUntilExpiry,
}

pub fn eof_action(detached: bool) -> EofAction {
    if detached {
        EofAction::HoldUntilExpiry
    } else {
        EofAction::Exit
    }
}

#[derive(Debug, Serialize)]
#[serde(tag = "event", rename_all = "lowercase")]
pub enum Event<'a> {
    Ready,
    Streaming,
    Error {
        message: &'a str,
    },
    /// The user closed the window from its prompt; `release` = Shut down. Attached only.
    Close {
        release: bool,
    },
    /// A line for the CLI to pass to the device's stream publisher (a kind with its own signalling:
    /// `warden`'s answer, candidates and close). `data` is one JSON object with a string `t`.
    Signal {
        data: &'a serde_json::Value,
    },
    /// Why the window's session ended, just before exit 0 (`window` = the user closed it;
    /// `superseded` = another `open` of the same device took the window). Not printed when the host
    /// drops without saying, so a missing `closed` reads as a host that went away.
    Closed {
        reason: crate::ipc::CloseReason,
    },
}

pub fn event_line(event: &Event) -> String {
    serde_json::to_string(event).unwrap_or_else(|_| "{\"event\":\"error\"}".into())
}

/// One JSON line on stdout. The contract allows nothing else there.
pub fn emit(event: &Event) {
    let mut out = std::io::stdout().lock();
    let _ = writeln!(out, "{}", event_line(event));
    let _ = out.flush();
}

/// A fake session kind (`"kind":"test"`) so the core's tests never depend on a real kind.
#[cfg(test)]
pub mod testing {
    use super::*;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Mutex;

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Line {
        device_id: String,
        tag: String,
        #[serde(default)]
        detached: bool,
    }

    #[derive(Deserialize)]
    struct Retag {
        tag: String,
    }

    /// `{"kind":"test","deviceId","tag","detached"?}`; later lines `{"tag"}` retag it.
    pub struct FakeSession {
        device_id: String,
        detached: bool,
        tag: Mutex<String>,
        superseded: AtomicBool,
    }

    impl FakeSession {
        pub fn tag(&self) -> String {
            self.tag.lock().unwrap().clone()
        }

        pub fn was_superseded(&self) -> bool {
            self.superseded.load(Ordering::SeqCst)
        }
    }

    pub fn parse(line: &str) -> Result<Arc<dyn Session>, StartError> {
        let l: Line =
            serde_json::from_str(line.trim()).map_err(|e| StartError::Invalid(e.to_string()))?;
        if l.device_id.is_empty() || l.tag.is_empty() {
            return Err(StartError::Invalid(
                "deviceId and tag must be non-empty".into(),
            ));
        }
        Ok(Arc::new(FakeSession {
            device_id: l.device_id,
            detached: l.detached,
            tag: Mutex::new(l.tag),
            superseded: AtomicBool::new(false),
        }))
    }

    pub fn line(device_id: &str, tag: &str, detached: bool) -> String {
        format!(r#"{{"kind":"test","deviceId":"{device_id}","tag":"{tag}","detached":{detached}}}"#)
    }

    pub fn session(device_id: &str, tag: &str) -> Arc<dyn Session> {
        parse(&line(device_id, tag, false)).unwrap()
    }

    /// The fake behind a viewer's current session.
    pub fn fake(session: Arc<dyn Session>) -> Arc<FakeSession> {
        session.into_any().downcast::<FakeSession>().unwrap()
    }

    impl Session for FakeSession {
        fn kind(&self) -> Kind {
            Kind::Test
        }
        fn device_id(&self) -> String {
            self.device_id.clone()
        }
        fn title(&self) -> String {
            format!("{} · test", self.device_id)
        }
        fn scope(&self) -> Scope {
            Scope::Drive
        }
        fn platform(&self) -> Platform {
            Platform::Ios
        }
        fn detached(&self) -> bool {
            self.detached
        }
        fn apply_line(&self, line: &str) -> Result<(), String> {
            let r: Retag = serde_json::from_str(line.trim()).map_err(|e| e.to_string())?;
            *self.tag.lock().unwrap() = r.tag;
            Ok(())
        }
        fn superseded(&self) {
            self.superseded.store(true, Ordering::SeqCst);
        }
        fn into_any(self: Arc<Self>) -> Arc<dyn Any + Send + Sync> {
            self
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_missing_kind_means_provider() {
        let head: Head = serde_json::from_str(r#"{"deviceId":"d1"}"#).unwrap();
        assert_eq!(head.kind, None);
        let head: Head = serde_json::from_str(r#"{"kind":"provider"}"#).unwrap();
        assert_eq!(head.kind, Some(Kind::Provider));
    }

    #[test]
    fn a_warden_line_is_a_warden_session_and_a_provider_line_a_provider_one() {
        let line = r#"{"kind":"warden","deviceId":"d1","title":"t","platform":"ios","scope":"view","detached":false}"#;
        assert_eq!(parse_start(line).ok().unwrap().kind(), Kind::Warden);
        let provider = r#"{"apiUrl":"https://api.warden.co.nz","deviceId":"d1","token":"wvt_a","expiresAt":"2030-01-01T00:00:00Z","scope":"drive","title":"t","platform":"ios","detached":false}"#;
        assert_eq!(parse_start(provider).ok().unwrap().kind(), Kind::Provider);
        assert_eq!(
            event_line(&Event::Error {
                message: &StartError::Unsupported(Kind::Provider).to_string()
            }),
            r#"{"event":"error","message":"provider sessions are not supported in this build"}"#
        );
    }

    #[test]
    fn an_unknown_kind_or_bad_json_is_invalid() {
        assert!(matches!(parse_start("nope"), Err(StartError::Invalid(_))));
        assert!(matches!(
            parse_start(r#"{"kind":"other","deviceId":"d1"}"#),
            Err(StartError::Invalid(_))
        ));
    }

    #[test]
    fn info_flattens_the_kind_extras_next_to_the_core_fields() {
        let s = testing::session("d1", "a");
        let json = serde_json::to_value(info(s.as_ref())).unwrap();
        assert_eq!(
            json,
            serde_json::json!({
                "kind": "test",
                "deviceId": "d1",
                "scope": "drive",
                "title": "d1 · test",
                "platform": "ios",
                "detached": false
            })
        );
    }

    #[test]
    fn eof_closes_when_attached_and_holds_when_detached() {
        assert_eq!(eof_action(false), EofAction::Exit);
        assert_eq!(eof_action(true), EofAction::HoldUntilExpiry);
    }

    #[test]
    fn events_serialise_to_the_contract() {
        assert_eq!(event_line(&Event::Ready), r#"{"event":"ready"}"#);
        assert_eq!(event_line(&Event::Streaming), r#"{"event":"streaming"}"#);
        assert_eq!(
            event_line(&Event::Error { message: "boom" }),
            r#"{"event":"error","message":"boom"}"#
        );
        assert_eq!(
            event_line(&Event::Close { release: true }),
            r#"{"event":"close","release":true}"#
        );
        assert_eq!(
            event_line(&Event::Close { release: false }),
            r#"{"event":"close","release":false}"#
        );
        let data = serde_json::json!({"t": "answer", "sdp": "v=0"});
        assert_eq!(
            event_line(&Event::Signal { data: &data }),
            r#"{"event":"signal","data":{"sdp":"v=0","t":"answer"}}"#
        );
    }
}
