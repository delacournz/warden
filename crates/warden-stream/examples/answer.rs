//! The test peer answering any command that speaks the publisher's stdio protocol: `warden-stream`
//! itself or `warden __device-stream --lease <id>`, which relays it. Measures what arrives.
//!
//! ```text
//! cargo run --release --example answer -- [--seconds 10] [--drag <w>x<h>] -- <command> [args…]
//! ```
//!
//! - Spawns the command (stdin/stdout piped, stderr inherited), answers its `offer`, trickles.
//! - `--drag 390x844`: once the data channels open, drags a finger up and down the middle of a
//!   `w`×`h` point screen (down/up on `input`, moves on `input-moves`, ~60 Hz), so a device that
//!   only encodes on render keeps rendering. Without it an idle screen sends ~1 fps.
//! - Prints one line per second (`units/s` received, the publisher's last `stats.fps`) to stderr,
//!   then a JSON summary on stdout, sends `close` and waits for the command to exit.

use std::process::Stdio;
use std::time::{Duration, Instant};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;
use tokio::sync::mpsc;
use warden_stream::ice::IceMode;
use warden_stream::signal::{In, Out};
use warden_stream::testpeer::{PeerEvent, TestPeer};
use webrtc::peer_connection::RTCPeerConnectionState;

struct Opts {
    seconds: u64,
    drag: Option<(f64, f64)>,
    command: Vec<String>,
}

fn opts() -> Result<Opts, String> {
    let mut args = std::env::args().skip(1);
    let mut seconds = 10;
    let mut drag = None;
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--seconds" => {
                seconds = args
                    .next()
                    .and_then(|v| v.parse().ok())
                    .ok_or("--seconds <n>")?
            }
            "--drag" => {
                let v = args.next().ok_or("--drag <w>x<h>")?;
                let (w, h) = v.split_once('x').ok_or("--drag <w>x<h>")?;
                drag = Some((
                    w.parse().map_err(|_| "--drag width")?,
                    h.parse().map_err(|_| "--drag height")?,
                ));
            }
            "--" => {
                return Ok(Opts {
                    seconds,
                    drag,
                    command: args.collect(),
                })
            }
            other => return Err(format!("unknown argument {other:?}")),
        }
    }
    Err("give the command after --".to_owned())
}

fn touch(phase: &str, x: f64, y: f64) -> String {
    format!(r#"{{"type":"touch","phase":"{phase}","x":{x:.1},"y":{y:.1}}}"#)
}

#[tokio::main(flavor = "multi_thread", worker_threads = 4)]
async fn main() {
    let opts = match opts() {
        Ok(o) if !o.command.is_empty() => o,
        Ok(_) => return eprintln!("answer: no command after --"),
        Err(e) => return eprintln!("answer: {e}"),
    };
    let mut child = Command::new(&opts.command[0])
        .args(&opts.command[1..])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()
        .expect("spawn the command");
    let mut stdin = child.stdin.take().unwrap();
    let mut stdout = BufReader::new(child.stdout.take().unwrap()).lines();

    let (peer, mut events) = TestPeer::new(IceMode::Lan, &[], &[]).await.expect("peer");
    let (to_cmd, mut to_cmd_rx) = mpsc::unbounded_channel::<In>();
    let writer = tokio::spawn(async move {
        while let Some(msg) = to_cmd_rx.recv().await {
            let line = serde_json::to_string(&msg).unwrap() + "\n";
            if stdin.write_all(line.as_bytes()).await.is_err() {
                return;
            }
        }
        let _ = stdin.shutdown().await;
    });

    let started = Instant::now();
    let mut offered_at: Option<Duration> = None;
    let mut connected_at: Option<Duration> = None;
    let mut first_unit_at: Option<Duration> = None;
    let mut first_key = None;
    let mut units_total = 0u64;
    let mut units_second = 0u64;
    let mut per_second: Vec<u64> = Vec::new();
    let mut stats_fps: Vec<f64> = Vec::new();
    let mut last_stats: Option<String> = None;
    let mut channels_open = 0;
    let mut drag_started = false;
    let mut tick = tokio::time::interval(Duration::from_secs(1));
    tick.tick().await;
    let mut drag_tick = tokio::time::interval(Duration::from_millis(16));
    let mut drag_step = 0u64;
    let mut finger_down = false;
    let mut errors: Vec<String> = Vec::new();

    loop {
        if connected_at.is_some() && per_second.len() as u64 >= opts.seconds {
            break;
        }
        if started.elapsed() > Duration::from_secs(opts.seconds + 30) {
            errors.push("timed out".to_owned());
            break;
        }
        tokio::select! {
            line = stdout.next_line() => {
                let Ok(Some(line)) = line else {
                    errors.push("the command's stdout ended".to_owned());
                    break;
                };
                let Ok(out) = serde_json::from_str::<Out>(&line) else {
                    errors.push(format!("not a protocol line: {line}"));
                    continue;
                };
                match &out {
                    Out::Offer { .. } => offered_at = Some(started.elapsed()),
                    Out::Stats(s) => {
                        stats_fps.push(s.fps);
                        last_stats = Some(line.clone());
                    }
                    Out::Error { .. } => errors.push(line.clone()),
                    _ => {}
                }
                if let Err(e) = peer.handle(&out, &to_cmd).await {
                    errors.push(e);
                }
            }
            Some(event) = events.recv() => match event {
                PeerEvent::Signal(msg) => { let _ = to_cmd.send(msg); }
                PeerEvent::State(RTCPeerConnectionState::Connected) => {
                    connected_at = Some(started.elapsed());
                }
                PeerEvent::State(state) => eprintln!("answer: state {state}"),
                PeerEvent::Unit(u) => {
                    first_key.get_or_insert(u.key);
                    first_unit_at.get_or_insert_with(|| started.elapsed());
                    units_total += 1;
                    units_second += 1;
                }
                PeerEvent::ChannelOpen(_) => {
                    channels_open += 1;
                    drag_started = channels_open >= 2 && opts.drag.is_some();
                }
            },
            _ = tick.tick(), if connected_at.is_some() => {
                eprintln!("answer: {units_second} units/s, publisher fps {:?}", stats_fps.last());
                per_second.push(units_second);
                units_second = 0;
            }
            _ = drag_tick.tick(), if drag_started => {
                let (w, h) = opts.drag.unwrap();
                // 1 s down the screen, 1 s back up, a lift every 2 s
                let phase = drag_step % 120;
                let t = if phase < 60 { phase as f64 / 60.0 } else { (120 - phase) as f64 / 60.0 };
                let (x, y) = (w / 2.0, h * (0.25 + 0.5 * t));
                let sent = if !finger_down {
                    finger_down = true;
                    peer.send("input", &touch("down", x, y)).await
                } else if phase == 119 {
                    finger_down = false;
                    peer.send("input", &touch("up", x, y)).await
                } else {
                    peer.send("input-moves", &touch("move", x, y)).await
                };
                if let Err(e) = sent { errors.push(format!("input: {e}")); drag_started = false; }
                drag_step += 1;
            }
        }
    }

    if finger_down {
        let _ = peer.send("input", &touch("up", 0.0, 0.0)).await;
    }
    let _ = to_cmd.send(In::Close);
    drop(to_cmd);
    let status = tokio::time::timeout(Duration::from_secs(10), child.wait()).await;
    writer.abort();
    peer.close().await;

    let mut sorted = per_second.clone();
    sorted.sort_unstable();
    let median = sorted.get(sorted.len() / 2).copied().unwrap_or(0);
    let ms = |d: Option<Duration>| d.map(|d| d.as_millis() as u64);
    let summary = serde_json::json!({
        "offerMs": ms(offered_at),
        "connectedMs": ms(connected_at),
        "firstUnitMs": ms(first_unit_at),
        "firstUnitKey": first_key,
        "units": units_total,
        "unitsPerSecond": per_second,
        "unitsPerSecondMedian": median,
        "publisherFps": stats_fps,
        "lastStats": last_stats.and_then(|l| serde_json::from_str::<serde_json::Value>(&l).ok()),
        "exit": match status { Ok(Ok(s)) => s.code(), _ => None },
        "errors": errors,
    });
    println!("{summary}");
}
