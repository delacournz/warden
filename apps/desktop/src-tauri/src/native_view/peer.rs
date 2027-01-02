//! The window's WebRTC peer where its webview has none: answers `warden-stream`'s offer, sends the video to the
//! window's `Screen` and the page's input frames out on the publisher's data channels. The page drives it through
//! `native_peer_*` exactly as it drives an `RTCPeerConnection` elsewhere (`native-peer.ts`).

use super::{sockets, Screens};
use crate::commands::{viewer_for, ApiError, CmdResult};
use crate::provider::local_publish::Outlet;
use crate::provider::native_stream::receive;
use crate::registry::Registry;
use rtc::interceptor::Registry as InterceptorRegistry;
use rtc::peer_connection::configuration::interceptor_registry::register_default_interceptors;
use rtc::peer_connection::configuration::media_engine::MediaEngine;
use rtc::peer_connection::configuration::RTCConfigurationBuilder;
use rtc::peer_connection::sdp::RTCSessionDescription;
use rtc::peer_connection::transport::RTCIceCandidateInit;
use rtc::rtp_transceiver::rtp_sender::{RTCRtpCodecParameters, RtpCodecKind};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard};
use tauri::ipc::Channel;
use tauri::State;
use tokio::sync::mpsc;
use warden_rtc::codec;
use warden_stream::ice::{self, IceMode, IceServer};
use webrtc::data_channel::{DataChannel, DataChannelEvent};
use webrtc::media_stream::track_remote::TrackRemote;
use webrtc::peer_connection::{
    PeerConnection, PeerConnectionBuilder, PeerConnectionEventHandler, RTCIceGatheringState,
    RTCPeerConnectionIceEvent, RTCPeerConnectionState,
};

fn rtc_error(e: impl std::fmt::Display) -> ApiError {
    ApiError::new("STREAM", e.to_string())
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// As `RTCIceCandidateInit` has it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Candidate {
    candidate: String,
    #[serde(default)]
    sdp_mid: Option<String>,
    #[serde(default, rename = "sdpMLineIndex")]
    sdp_mline_index: Option<u16>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "t", rename_all = "kebab-case")]
pub enum PeerEvent {
    /// `null`: no more of them
    Candidate {
        candidate: Option<Candidate>,
    },
    State {
        state: String,
    },
    Channel {
        label: String,
        open: bool,
    },
}

type Channels = Arc<Mutex<HashMap<String, Arc<dyn DataChannel>>>>;

struct Peer {
    pc: Arc<dyn PeerConnection>,
    /// one queue, so frames leave in the order the page sent them
    outgoing: mpsc::UnboundedSender<(String, String)>,
}

/// Each window's peer, by label.
#[derive(Default)]
pub struct Peers(Mutex<HashMap<String, Arc<Peer>>>);

impl Peers {
    fn get(&self, label: &str) -> CmdResult<Arc<Peer>> {
        lock(&self.0)
            .get(label)
            .cloned()
            .ok_or_else(|| ApiError::new("NO_PEER", "this window has no stream open"))
    }

    pub async fn close(&self, label: &str) {
        let peer = lock(&self.0).remove(label);
        if let Some(peer) = peer {
            let _ = peer.pc.close().await;
        }
    }
}

struct Handler {
    page: Channel<PeerEvent>,
    channels: Channels,
    outlet: Arc<Outlet>,
}

impl Handler {
    fn say(&self, event: PeerEvent) {
        let _ = self.page.send(event);
    }
}

#[async_trait::async_trait]
impl PeerConnectionEventHandler for Handler {
    async fn on_ice_candidate(&self, event: RTCPeerConnectionIceEvent) {
        if let Ok(c) = event.candidate.to_json() {
            self.say(PeerEvent::Candidate {
                candidate: Some(Candidate {
                    candidate: c.candidate,
                    sdp_mid: c.sdp_mid,
                    sdp_mline_index: c.sdp_mline_index,
                }),
            });
        }
    }

    async fn on_ice_gathering_state_change(&self, state: RTCIceGatheringState) {
        if state == RTCIceGatheringState::Complete {
            self.say(PeerEvent::Candidate { candidate: None });
        }
    }

    async fn on_connection_state_change(&self, state: RTCPeerConnectionState) {
        log::info!("native view: connection {state}");
        self.say(PeerEvent::State {
            state: state.to_string(),
        });
    }

    async fn on_data_channel(&self, dc: Arc<dyn DataChannel>) {
        let (page, channels) = (self.page.clone(), self.channels.clone());
        tauri::async_runtime::spawn(async move {
            let label = dc.label().await.unwrap_or_default();
            let say = |open| {
                let _ = page.send(PeerEvent::Channel {
                    label: label.clone(),
                    open,
                });
            };
            while let Some(event) = dc.poll().await {
                match event {
                    DataChannelEvent::OnOpen => {
                        lock(&channels).insert(label.clone(), dc.clone());
                        say(true);
                    }
                    DataChannelEvent::OnClose => break,
                    _ => {}
                }
            }
            lock(&channels).remove(&label);
            say(false);
        });
    }

    async fn on_track(&self, track: Arc<dyn TrackRemote>) {
        tauri::async_runtime::spawn(receive(track, self.outlet.clone()));
    }
}

async fn open(
    ice_servers: &[IceServer],
    page: Channel<PeerEvent>,
    outlet: Arc<Outlet>,
) -> CmdResult<Peer> {
    let mut engine = MediaEngine::default();
    engine
        .register_codec(
            RTCRtpCodecParameters {
                rtp_codec: codec::h264(codec::receiver_feedback()),
                payload_type: 102,
            },
            RtpCodecKind::Video,
        )
        .map_err(rtc_error)?;
    let interceptors = register_default_interceptors(InterceptorRegistry::new(), &mut engine)
        .map_err(rtc_error)?;
    let channels = Channels::default();
    let mode = IceMode::Auto;
    let mut builder = PeerConnectionBuilder::new()
        .with_configuration(
            RTCConfigurationBuilder::new()
                .with_ice_servers(
                    ice::ice_servers(mode, ice_servers)
                        .map_err(|e| ApiError::new("ICE_SERVERS", e))?,
                )
                .build(),
        )
        .with_media_engine(engine)
        .with_setting_engine(ice::setting_engine(mode))
        .with_interceptor_registry(interceptors)
        .with_handler(Arc::new(Handler {
            page,
            channels: channels.clone(),
            outlet,
        }) as Arc<dyn PeerConnectionEventHandler>)
        .with_udp_addrs(ice::udp_bind_addrs(&ice::local_ifaces(), &[]));
    if let Some(runtime) = sockets::roomy() {
        builder = builder.with_runtime(runtime);
    }
    let pc = builder.build().await.map_err(rtc_error)?;

    let (outgoing, mut rx) = mpsc::unbounded_channel::<(String, String)>();
    tauri::async_runtime::spawn(async move {
        while let Some((label, text)) = rx.recv().await {
            let dc = lock(&channels).get(&label).cloned();
            if let Some(dc) = dc {
                if let Err(e) = dc.send_text(&text).await {
                    log::warn!("native view: {label}: {e}");
                }
            }
        }
    });
    Ok(Peer {
        pc: Arc::new(pc),
        outgoing,
    })
}

/// A new peer for this window, replacing any earlier one. What happens to it arrives on `on_event`.
#[tauri::command]
pub async fn native_peer_open(
    ice_servers: Vec<IceServer>,
    on_event: Channel<PeerEvent>,
    window: tauri::WebviewWindow,
    registry: State<'_, Arc<Registry>>,
    screens: State<'_, Arc<Screens>>,
    peers: State<'_, Arc<Peers>>,
) -> CmdResult<()> {
    let label = window.label();
    viewer_for(&registry, label)?;
    peers.close(label).await;
    let outlet = Arc::new(Outlet::default());
    screens.feed(label, &outlet)?;
    let peer = open(&ice_servers, on_event, outlet).await?;
    lock(&peers.0).insert(label.to_owned(), Arc::new(peer));
    Ok(())
}

/// Apply the publisher's offer; the answer's SDP. Candidates follow as events.
#[tauri::command]
pub async fn native_peer_answer(
    offer: String,
    window: tauri::WebviewWindow,
    peers: State<'_, Arc<Peers>>,
) -> CmdResult<String> {
    let pc = peers.get(window.label())?.pc.clone();
    answer(&pc, offer).await
}

async fn answer(pc: &Arc<dyn PeerConnection>, offer: String) -> CmdResult<String> {
    let offer = RTCSessionDescription::offer(offer).map_err(rtc_error)?;
    pc.set_remote_description(offer).await.map_err(rtc_error)?;
    let answer = pc.create_answer(None).await.map_err(rtc_error)?;
    let sdp = answer.sdp.clone();
    pc.set_local_description(answer).await.map_err(rtc_error)?;
    Ok(sdp)
}

#[tauri::command]
pub async fn native_peer_candidate(
    candidate: Candidate,
    window: tauri::WebviewWindow,
    peers: State<'_, Arc<Peers>>,
) -> CmdResult<()> {
    add(&peers.get(window.label())?.pc, candidate).await
}

async fn add(pc: &Arc<dyn PeerConnection>, c: Candidate) -> CmdResult<()> {
    pc.add_ice_candidate(RTCIceCandidateInit {
        candidate: c.candidate,
        sdp_mid: c.sdp_mid,
        sdp_mline_index: c.sdp_mline_index,
        ..Default::default()
    })
    .await
    .map_err(rtc_error)
}

/// A text message on one of the publisher's data channels. Not async: calls are then queued in the order they came.
#[tauri::command]
pub fn native_peer_send(
    channel: String,
    data: String,
    window: tauri::WebviewWindow,
    peers: State<'_, Arc<Peers>>,
) -> CmdResult<()> {
    let _ = peers.get(window.label())?.outgoing.send((channel, data));
    Ok(())
}

#[tauri::command]
pub async fn native_peer_close(
    window: tauri::WebviewWindow,
    peers: State<'_, Arc<Peers>>,
) -> CmdResult<()> {
    peers.close(window.label()).await;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::native_view::screen::Screen;
    use serde_json::{json, Value};
    use std::path::PathBuf;
    use std::time::Duration;
    use tauri::ipc::InvokeResponseBody;
    use warden_stream::publisher::{Config, Publisher};
    use warden_stream::signal::{In, Out};
    use warden_stream::source::Spec;

    #[test]
    fn events_read_like_the_browsers() {
        let c = Candidate {
            candidate: "candidate:1".into(),
            sdp_mid: Some("0".into()),
            sdp_mline_index: Some(0),
        };
        assert_eq!(
            serde_json::to_value(PeerEvent::Candidate { candidate: Some(c) }).unwrap(),
            json!({"t":"candidate","candidate":{"candidate":"candidate:1","sdpMid":"0","sdpMLineIndex":0}})
        );
        assert_eq!(
            serde_json::to_value(PeerEvent::Candidate { candidate: None }).unwrap(),
            json!({"t":"candidate","candidate":null})
        );
    }

    /// The real publisher on a recorded file, this peer and the decoder, over real sockets: the picture arrives and
    /// input frames go back in the order they were sent.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn plays_a_real_publisher_and_sends_input_back() {
        let screen = Screen::start("dev-1", |_| {}).unwrap();
        let outlet = Arc::new(Outlet::default());
        super::super::feed(&screen, &outlet);
        let (event_tx, mut events) = mpsc::unbounded_channel::<Value>();
        let page = Channel::new(move |body| {
            if let InvokeResponseBody::Json(json) = body {
                let _ = event_tx.send(serde_json::from_str(&json).unwrap());
            }
            Ok(())
        });
        let peer = open(&[], page, outlet).await.unwrap();

        let source = warden_stream::source::start(Spec::File {
            path: PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                .join("../../../crates/warden-stream/tests/fixtures/fixture.h264"),
            fps: 60.0,
            looped: true,
        });
        let (out_tx, mut outs) = mpsc::unbounded_channel::<Out>();
        let publisher = Publisher::start(Config::default(), source, out_tx, None)
            .await
            .unwrap();

        let mut inputs = Vec::new();
        let run = async {
            while screen.decoded() < 60 || inputs.len() < 20 {
                tokio::select! {
                    Some(out) = outs.recv() => match out {
                        Out::Offer { sdp } => {
                            let sdp = answer(&peer.pc, sdp).await.unwrap();
                            publisher.handle(In::Answer { sdp }).await.unwrap();
                        }
                        Out::Candidate(c) => {
                            let c = serde_json::from_value(serde_json::to_value(c).unwrap()).unwrap();
                            add(&peer.pc, c).await.unwrap();
                        }
                        Out::Input { data, .. } => inputs.push(data),
                        _ => {}
                    },
                    Some(event) = events.recv() => match event["t"].as_str() {
                        Some("candidate") if !event["candidate"].is_null() => {
                            let line = json!({
                                "t": "candidate",
                                "candidate": event["candidate"]["candidate"],
                                "sdpMid": event["candidate"]["sdpMid"],
                                "sdpMLineIndex": event["candidate"]["sdpMLineIndex"],
                            });
                            let _ = publisher.handle(In::parse(&line.to_string()).unwrap()).await;
                        }
                        Some("channel") if event["label"] == "input" && event["open"] == true => {
                            for n in 0..20 {
                                peer.outgoing.send(("input".into(), n.to_string())).unwrap();
                            }
                        }
                        _ => {}
                    },
                    _ = tokio::time::sleep(Duration::from_millis(20)) => {}
                }
            }
        };
        tokio::time::timeout(Duration::from_secs(30), run)
            .await
            .unwrap();
        assert_eq!(inputs, (0..20).map(|n| n.to_string()).collect::<Vec<_>>());
        peer.pc.close().await.unwrap();
    }
}
