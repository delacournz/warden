//! The `provider` session kind: a hosted cloud device reached through warden-api with a scoped
//! viewer token (`wvt_…`). The first line carries the token; every later line is a token refresh.
//! The token lives here and is never serialised towards the webview.

use crate::commands::ApiError;
use crate::registry::Viewer;
use crate::session::{Kind, Platform, Scope, Session, StartError};
use serde::Deserialize;
use std::any::Any;
use std::sync::{Arc, Mutex, RwLock};
use time::{format_description::well_known::Rfc3339, OffsetDateTime};

/// The first stdin line of a `provider` session.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Start {
    pub api_url: String,
    pub device_id: String,
    pub token: String,
    pub expires_at: String,
    pub scope: Scope,
    pub title: String,
    pub platform: Platform,
    /// The parent will not keep stdin open: EOF no longer ends the session, expiry does.
    #[serde(default)]
    pub detached: bool,
    /// Where `open_billing` sends the user. https only; anything else is dropped at parse time.
    #[serde(default)]
    pub billing_url: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Refresh {
    pub token: String,
    pub expires_at: String,
}

/// Credentials for one outgoing request.
#[derive(Debug, Clone)]
pub struct Credentials {
    pub api_url: String,
    pub device_id: String,
    pub token: String,
    pub scope: Scope,
}

/// Keep a billing URL only when it is an absolute `https://` URL with a host, or plain `http://` on a
/// loopback host (`localhost`, `127.0.0.1`, `::1`) so a local dev web app works.
pub fn sanitize_billing_url(raw: &str) -> Option<String> {
    let url = reqwest::Url::parse(raw.trim()).ok()?;
    let host = url.host_str()?;
    let loopback = host.eq_ignore_ascii_case("localhost")
        || host
            .trim_start_matches('[')
            .trim_end_matches(']')
            .parse::<std::net::IpAddr>()
            .is_ok_and(|ip| ip.is_loopback());
    match url.scheme() {
        "https" => Some(url.to_string()),
        "http" if loopback => Some(url.to_string()),
        _ => None,
    }
}

pub fn parse_start(line: &str) -> Result<Start, StartError> {
    let mut start: Start =
        serde_json::from_str(line.trim()).map_err(|e| StartError::Invalid(e.to_string()))?;
    if start.api_url.is_empty() || start.device_id.is_empty() || start.token.is_empty() {
        return Err(StartError::Invalid(
            "apiUrl, deviceId and token must be non-empty".into(),
        ));
    }
    if let Some(raw) = start.billing_url.take() {
        start.billing_url = sanitize_billing_url(&raw);
        if start.billing_url.is_none() {
            log::warn!("ignoring billingUrl: not an https:// (or loopback http://) URL");
        }
    }
    Ok(start)
}

/// `session::parse_start`'s hook for this kind.
pub fn parse(line: &str) -> Result<Arc<dyn Session>, StartError> {
    Ok(Arc::new(ProviderSession::new(parse_start(line)?)))
}

pub fn parse_refresh(line: &str) -> Result<Refresh, String> {
    let refresh: Refresh = serde_json::from_str(line.trim()).map_err(|e| e.to_string())?;
    if refresh.token.is_empty() {
        return Err("refresh token is empty".into());
    }
    Ok(refresh)
}

/// True once `expires_at` (RFC 3339) is not after `now`. An unparseable value counts as expired, so
/// a malformed token never keeps a detached window live.
pub fn is_expired(expires_at: &str, now: OffsetDateTime) -> bool {
    match OffsetDateTime::parse(expires_at, &Rfc3339) {
        Ok(at) => at <= now,
        Err(_) => true,
    }
}

/// One window's provider session: the start line (token refreshed in place) and the WHEP resource
/// the window is playing.
pub struct ProviderSession {
    start: RwLock<Start>,
    resource: Mutex<Option<String>>,
}

impl ProviderSession {
    pub fn new(start: Start) -> Self {
        Self {
            start: RwLock::new(start),
            resource: Mutex::new(None),
        }
    }

    fn read(&self) -> std::sync::RwLockReadGuard<'_, Start> {
        self.start.read().unwrap_or_else(|e| e.into_inner())
    }

    pub fn apply_refresh(&self, refresh: Refresh) {
        let mut start = self.start.write().unwrap_or_else(|e| e.into_inner());
        start.token = refresh.token;
        start.expires_at = refresh.expires_at;
    }

    pub fn billing_url(&self) -> Option<String> {
        self.read().billing_url.clone()
    }

    pub fn expires_at(&self) -> String {
        self.read().expires_at.clone()
    }

    pub fn credentials(&self) -> Credentials {
        let s = self.read();
        Credentials {
            api_url: s.api_url.clone(),
            device_id: s.device_id.clone(),
            token: s.token.clone(),
            scope: s.scope,
        }
    }

    pub fn set_resource(&self, resource: Option<String>) {
        *self.resource.lock().unwrap_or_else(|e| e.into_inner()) = resource;
    }

    #[cfg(test)]
    pub fn resource(&self) -> Option<String> {
        self.resource
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    pub fn take_resource(&self) -> Option<String> {
        self.resource
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take()
    }
}

/// The calling window's provider session, or `NO_SESSION` when the window has another kind.
pub fn of(viewer: &Viewer) -> Result<Arc<ProviderSession>, ApiError> {
    viewer
        .session()
        .into_any()
        .downcast::<ProviderSession>()
        .map_err(|_| ApiError::new("NO_SESSION", "this window has no provider session"))
}

impl Session for ProviderSession {
    fn kind(&self) -> Kind {
        Kind::Provider
    }

    fn device_id(&self) -> String {
        self.read().device_id.clone()
    }

    fn title(&self) -> String {
        self.read().title.clone()
    }

    fn scope(&self) -> Scope {
        self.read().scope
    }

    fn platform(&self) -> Platform {
        self.read().platform
    }

    fn detached(&self) -> bool {
        self.read().detached
    }

    fn info_extra(&self) -> serde_json::Map<String, serde_json::Value> {
        let s = self.read();
        let mut extra = serde_json::Map::new();
        extra.insert("expiresAt".into(), s.expires_at.clone().into());
        extra.insert(
            "expired".into(),
            is_expired(&s.expires_at, OffsetDateTime::now_utc()).into(),
        );
        extra.insert("hasBillingUrl".into(), s.billing_url.is_some().into());
        extra
    }

    fn apply_line(&self, line: &str) -> Result<(), String> {
        self.apply_refresh(parse_refresh(line)?);
        Ok(())
    }

    /// DELETE the WHEP resource the replaced session was playing, with its own token.
    fn superseded(&self) {
        if let Some(resource) = self.take_resource() {
            let creds = self.credentials();
            tokio::spawn(async move {
                super::device::delete_resource(super::http::client(), &creds, resource).await
            });
        }
    }

    fn started(&self, handle: &tauri::AppHandle, viewer: &Arc<Viewer>) {
        super::watch::start(handle, viewer, self.detached());
    }

    fn into_any(self: Arc<Self>) -> Arc<dyn Any + Send + Sync> {
        self
    }
}

#[cfg(test)]
pub mod testing {
    /// A provider first line with this device id and token.
    pub fn start_line(device_id: &str, token: &str, detached: bool) -> String {
        format!(
            r#"{{"apiUrl":"http://127.0.0.1:9","deviceId":"{device_id}","token":"{token}","expiresAt":"2030-01-01T00:00:00Z","scope":"drive","title":"{device_id} · warden","platform":"ios","detached":{detached}}}"#
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::host::testing::{connect, host, settle};
    use crate::registry::testing::RecordingSink;
    use crate::registry::{label_for, Registry};
    use crate::relay::StdinMsg;
    use crate::session::{info, parse_start as parse_any};

    const START: &str = r#"{"apiUrl":"https://api.warden.co.nz","deviceId":"d1","token":"wvt_a","expiresAt":"2030-01-01T00:00:00Z","scope":"drive","title":"iphone-17 · warden","platform":"ios","detached":false}"#;

    fn session(line: &str) -> Arc<ProviderSession> {
        Arc::new(ProviderSession::new(parse_start(line).unwrap()))
    }

    fn viewer_of(line: &str) -> Arc<Viewer> {
        Arc::new(Viewer::new(
            "dev-d1",
            parse(line).unwrap(),
            Arc::new(RecordingSink::default()),
        ))
    }

    #[test]
    fn parses_the_start_line() {
        let s = parse_start(START).unwrap();
        assert_eq!(s.device_id, "d1");
        assert_eq!(s.scope, Scope::Drive);
        assert_eq!(s.platform, Platform::Ios);
        assert_eq!(s.title, "iphone-17 · warden");
    }

    #[test]
    fn a_missing_kind_and_an_explicit_provider_kind_parse_the_same() {
        let explicit = START.replacen('{', r#"{"kind":"provider","#, 1);
        for line in [START, explicit.as_str()] {
            let s = parse_any(line).unwrap();
            assert_eq!(s.kind(), Kind::Provider);
            assert_eq!(s.device_id(), "d1");
            let p = s.into_any().downcast::<ProviderSession>().unwrap();
            assert_eq!(p.credentials().token, "wvt_a");
        }
    }

    #[test]
    fn rejects_bad_json_and_empty_fields() {
        assert!(matches!(parse_start("nope"), Err(StartError::Invalid(_))));
        let empty = START.replace("wvt_a", "");
        assert!(matches!(parse_start(&empty), Err(StartError::Invalid(_))));
        let bad_scope = START.replace("drive", "admin");
        assert!(matches!(
            parse_start(&bad_scope),
            Err(StartError::Invalid(_))
        ));
    }

    #[test]
    fn refresh_replaces_the_token_in_memory() {
        let state = session(START);
        state
            .apply_line(r#"{"token":"wvt_b","expiresAt":"2031-01-01T00:00:00Z"}"#)
            .unwrap();
        assert_eq!(state.credentials().token, "wvt_b");
        assert_eq!(state.expires_at(), "2031-01-01T00:00:00Z");
        assert_eq!(
            info(state.as_ref()).extra["expiresAt"],
            "2031-01-01T00:00:00Z"
        );
        assert!(state.apply_line(r#"{"token":"","expiresAt":"x"}"#).is_err());
    }

    #[test]
    fn takeover_swaps_the_whole_session_and_keeps_the_old_resource_with_the_old_one() {
        let viewer = viewer_of(START);
        of(&viewer)
            .unwrap()
            .set_resource(Some("https://api/r/1".into()));
        let next = START
            .replace("wvt_a", "wvt_z")
            .replace("\"drive\"", "\"view\"")
            .replace("\"detached\":false", "\"detached\":true");
        let t = viewer.take_over(parse(&next).unwrap(), Arc::new(RecordingSink::default()));
        let old = t
            .old_session
            .into_any()
            .downcast::<ProviderSession>()
            .unwrap();
        assert_eq!(old.credentials().token, "wvt_a");
        assert_eq!(old.resource().as_deref(), Some("https://api/r/1"));
        let now = of(&viewer).unwrap();
        assert_eq!(now.credentials().token, "wvt_z");
        assert_eq!(now.credentials().scope, Scope::View);
        assert_eq!(now.resource(), None);
        assert!(now.detached());
        assert_eq!(now.title(), "iphone-17 · warden");
    }

    #[test]
    fn resources_are_per_window() {
        let reg = Registry::new();
        for (id, token) in [("d1", "wvt_a"), ("d2", "wvt_b")] {
            reg.insert(Arc::new(Viewer::new(
                label_for(id),
                parse(&testing::start_line(id, token, false)).unwrap(),
                Arc::new(RecordingSink::default()),
            )));
        }
        of(&reg.get("dev-d1").unwrap())
            .unwrap()
            .set_resource(Some("https://api/r/1".into()));
        assert_eq!(of(&reg.get("dev-d2").unwrap()).unwrap().resource(), None);
        assert_eq!(
            of(&reg.get("dev-d2").unwrap()).unwrap().credentials().token,
            "wvt_b"
        );
    }

    #[test]
    fn info_never_serialises_the_token() {
        let state = session(START);
        let json = serde_json::to_string(&info(state.as_ref())).unwrap();
        assert!(!json.contains("wvt_a"));
        assert!(!json.contains("token"));
        assert!(json.contains("\"deviceId\":\"d1\""));
        assert!(json.contains("\"scope\":\"drive\""));
    }

    #[test]
    fn info_keeps_todays_keys_plus_kind() {
        let json = serde_json::to_value(info(session(START).as_ref())).unwrap();
        let mut keys: Vec<&str> = json
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        keys.sort_unstable();
        assert_eq!(
            keys,
            vec![
                "detached",
                "deviceId",
                "expired",
                "expiresAt",
                "hasBillingUrl",
                "kind",
                "platform",
                "scope",
                "title"
            ]
        );
        assert_eq!(json["kind"], "provider");
    }

    #[test]
    fn detached_defaults_to_false_and_parses_true() {
        assert!(!parse_start(START).unwrap().detached);
        let detached = START.replace("\"detached\":false", "\"detached\":true");
        assert!(parse_start(&detached).unwrap().detached);
        assert!(session(&detached).detached());
    }

    #[test]
    fn expiry_is_judged_against_the_clock() {
        let now = OffsetDateTime::parse("2030-01-01T00:00:00Z", &Rfc3339).unwrap();
        assert!(!is_expired("2030-01-01T00:00:01Z", now));
        assert!(is_expired("2030-01-01T00:00:00Z", now));
        assert!(is_expired("2029-12-31T23:59:59Z", now));
        assert!(is_expired("not a date", now));
    }

    #[test]
    fn info_reports_expired_and_detached() {
        let past = START.replace("2030-01-01T00:00:00Z", "2001-01-01T00:00:00Z");
        let i = info(session(&past).as_ref());
        assert_eq!(i.extra["expired"], true);
        assert!(!i.detached);
        assert_eq!(info(session(START).as_ref()).extra["expired"], false);
    }

    #[test]
    fn billing_url_is_optional_and_https_only() {
        assert_eq!(parse_start(START).unwrap().billing_url, None);
        let ok = START.replace(
            "\"detached\":false",
            "\"detached\":false,\"billingUrl\":\"https://app.warden.co.nz/billing\"",
        );
        let s = parse_start(&ok).unwrap();
        assert_eq!(
            s.billing_url.as_deref(),
            Some("https://app.warden.co.nz/billing")
        );
        assert_eq!(info(session(&ok).as_ref()).extra["hasBillingUrl"], true);
        for bad in [
            "http://app.warden.co.nz/billing",
            "file:///etc/passwd",
            "javascript:alert(1)",
            "not a url",
            "https://",
            "",
        ] {
            let line = START.replace(
                "\"detached\":false",
                &format!("\"detached\":false,\"billingUrl\":\"{bad}\""),
            );
            assert_eq!(parse_start(&line).unwrap().billing_url, None, "{bad}");
            assert_eq!(info(session(&line).as_ref()).extra["hasBillingUrl"], false);
        }
    }

    #[test]
    fn billing_url_allows_plain_http_only_on_loopback() {
        for local in [
            "http://localhost:3012/billing",
            "http://127.0.0.1:3012/billing",
            "http://[::1]:3012/billing",
        ] {
            assert_eq!(
                sanitize_billing_url(local).as_deref(),
                Some(local),
                "{local}"
            );
        }
        for remote in [
            "http://localhost.evil.example/billing",
            "http://10.0.0.1/billing",
            "http://0.0.0.0:3012/billing",
            "ftp://localhost/billing",
        ] {
            assert_eq!(sanitize_billing_url(remote), None, "{remote}");
        }
    }

    #[test]
    fn info_exposes_only_whether_a_billing_url_exists() {
        let line = START.replace(
            "\"detached\":false",
            "\"detached\":false,\"billingUrl\":\"https://app.warden.co.nz/billing\"",
        );
        let json = serde_json::to_string(&info(session(&line).as_ref())).unwrap();
        assert!(json.contains("\"hasBillingUrl\":true"));
        assert!(!json.contains("app.warden.co.nz"));
    }

    #[tokio::test]
    async fn refreshes_through_the_host_reach_only_their_own_token() {
        let (host, _) = host();
        let d1 = connect(&host, testing::start_line("d1", "wvt_1", false));
        let _d2 = connect(&host, testing::start_line("d2", "wvt_2", false));
        settle().await;
        d1.stdin
            .send(StdinMsg::Line(
                r#"{"token":"wvt_1b","expiresAt":"2031-01-01T00:00:00Z"}"#.into(),
            ))
            .unwrap();
        settle().await;
        let reg = host.registry();
        let token = |label: &str| of(&reg.get(label).unwrap()).unwrap().credentials().token;
        assert_eq!(token("dev-d1"), "wvt_1b");
        assert_eq!(token("dev-d2"), "wvt_2");
    }

    #[tokio::test]
    async fn the_token_never_reaches_relay_stdout() {
        let (host, _) = host();
        let d1 = connect(&host, testing::start_line("d1", "wvt_secret", false));
        settle().await;
        d1.stdin.send(StdinMsg::Eof).unwrap();
        let (_, out) = d1.done.await.unwrap();
        assert!(out.iter().all(|l| !l.contains("wvt_secret")));
    }
}
