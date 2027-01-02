//! One window's picture: access units in, decoded frames out to the surface, a word to the page when the first
//! frame of a stream (or one of another size) is there.

use super::picture::{Place, Queue};
use openh264::decoder::{DecodedYUV, Decoder, DecoderConfig};
use openh264::formats::YUVSource;
use openh264::OpenH264API;
use serde::Serialize;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::mpsc::{channel, Receiver, Sender};
use std::sync::{Arc, Mutex, MutexGuard, Weak};
use std::time::{Duration, Instant};
use tauri::ipc::Channel;
use warden_rtc::h264::AccessUnit;
use yuv::{yuv420_to_bgra, YuvPlanarImage, YuvRange, YuvStandardMatrix};

/// Units waiting for the decoder (a second's worth) past which it has fallen behind for good: start again from a
/// keyframe rather than trail the device.
const MAX_BACKLOG: usize = 60;
const KEY_EVERY: Duration = Duration::from_millis(500);

/// BGRA, rows packed.
pub struct Frame {
    pub width: usize,
    pub height: usize,
    pub data: Vec<u8>,
}

/// To the page: the picture is showing, at this size.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct Picture {
    width: usize,
    height: usize,
}

enum Job {
    Unit(AccessUnit),
    Reset,
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

pub struct Screen {
    label: String,
    jobs: Sender<Job>,
    backlog: AtomicUsize,
    /// nothing can be decoded until the next keyframe
    needs_key: AtomicBool,
    asked_key: Mutex<Option<Instant>>,
    queue: Mutex<Queue<Frame>>,
    current: Mutex<Option<Arc<Frame>>>,
    place: Mutex<Option<Place>>,
    page: Mutex<Option<Channel<Picture>>>,
    told: Mutex<Option<Picture>>,
    decoded: AtomicU64,
    /// the surface is redrawing on the monitor's clock; it stops when no frames come
    pub(super) ticking: AtomicBool,
}

impl Screen {
    /// `wake` starts the surface's redraws; called from the decoder thread when a frame is ready and it is idle.
    pub fn start(label: &str, wake: impl Fn(&str) + Send + 'static) -> std::io::Result<Arc<Self>> {
        let (jobs, rx) = channel();
        let screen = Arc::new(Self {
            label: label.to_owned(),
            jobs,
            backlog: AtomicUsize::new(0),
            needs_key: AtomicBool::new(true),
            asked_key: Mutex::default(),
            queue: Mutex::default(),
            current: Mutex::default(),
            place: Mutex::default(),
            page: Mutex::default(),
            told: Mutex::default(),
            decoded: AtomicU64::new(0),
            ticking: AtomicBool::new(false),
        });
        // ends when the screen is dropped: it holds the only sender
        let weak = Arc::downgrade(&screen);
        std::thread::Builder::new()
            .name("warden-decode".into())
            .spawn(move || decode(&rx, &weak, wake))?;
        Ok(screen)
    }

    /// Take the next access unit. True when a keyframe should be asked for (at most every `KEY_EVERY`).
    pub fn push(&self, unit: AccessUnit) -> bool {
        if unit.key {
            self.needs_key.store(false, Ordering::Release);
        } else if self.backlog.load(Ordering::Acquire) >= MAX_BACKLOG {
            self.needs_key.store(true, Ordering::Release);
        }
        if self.needs_key.load(Ordering::Acquire) {
            let mut asked = lock(&self.asked_key);
            let due = asked.is_none_or(|at| at.elapsed() >= KEY_EVERY);
            if due {
                *asked = Some(Instant::now());
            }
            return due;
        }
        self.backlog.fetch_add(1, Ordering::AcqRel);
        let _ = self.jobs.send(Job::Unit(unit));
        false
    }

    /// Another stream starts: forget this one's picture and wait for a keyframe.
    pub fn reset(&self) {
        self.needs_key.store(true, Ordering::Release);
        *lock(&self.asked_key) = None;
        let _ = self.jobs.send(Job::Reset);
    }

    /// The page to tell about the picture, replacing any earlier one (a reload).
    pub fn watch(&self, page: Channel<Picture>) {
        *lock(&self.told) = None;
        *lock(&self.page) = Some(page);
    }

    pub fn set_place(&self, place: Option<Place>) {
        *lock(&self.place) = place.filter(Place::usable);
    }

    pub fn place(&self) -> Option<Place> {
        *lock(&self.place)
    }

    pub fn decoded(&self) -> u64 {
        self.decoded.load(Ordering::Relaxed)
    }

    /// Move on to the next frame, if there is one.
    pub fn advance(&self) -> bool {
        let Some(frame) = lock(&self.queue).next() else {
            return false;
        };
        *lock(&self.current) = Some(Arc::new(frame));
        true
    }

    pub fn current(&self) -> Option<Arc<Frame>> {
        lock(&self.current).clone()
    }

    pub fn has_waiting(&self) -> bool {
        !lock(&self.queue).is_empty()
    }

    fn show(&self, frame: Frame) {
        let picture = Picture {
            width: frame.width,
            height: frame.height,
        };
        lock(&self.queue).push(frame);
        let mut told = lock(&self.told);
        if *told == Some(picture) {
            return;
        }
        if let Some(page) = lock(&self.page).as_ref() {
            if page.send(picture).is_ok() {
                *told = Some(picture);
            }
        }
    }
}

fn decoder() -> Option<Decoder> {
    Decoder::with_api_config(OpenH264API::from_source(), DecoderConfig::new())
        .map_err(|e| log::error!("native view: no decoder: {e}"))
        .ok()
}

/// warden's encoders write BT.709, limited range, and do not say so in the stream.
fn to_bgra(f: &DecodedYUV<'_>) -> Option<Frame> {
    let (width, height) = f.dimensions();
    let (y, u, v) = f.strides();
    let image = YuvPlanarImage {
        y_plane: f.y(),
        y_stride: y as u32,
        u_plane: f.u(),
        u_stride: u as u32,
        v_plane: f.v(),
        v_stride: v as u32,
        width: width as u32,
        height: height as u32,
    };
    let mut data = vec![0; width * height * 4];
    yuv420_to_bgra(
        &image,
        &mut data,
        (width * 4) as u32,
        YuvRange::Limited,
        YuvStandardMatrix::Bt709,
    )
    .map_err(|e| log::warn!("native view: {e}"))
    .ok()?;
    Some(Frame {
        width,
        height,
        data,
    })
}

fn decode(jobs: &Receiver<Job>, screen: &Weak<Screen>, wake: impl Fn(&str)) {
    let mut codec = decoder();
    for job in jobs {
        let Some(screen) = screen.upgrade() else {
            return;
        };
        let unit = match job {
            Job::Reset => {
                codec = decoder();
                lock(&screen.queue).clear();
                *lock(&screen.told) = None;
                continue;
            }
            Job::Unit(unit) => unit,
        };
        let behind = screen.backlog.fetch_sub(1, Ordering::AcqRel) > 1;
        let Some(codec) = codec.as_mut() else {
            continue;
        };
        match codec.decode(&unit.data) {
            Ok(Some(yuv)) => {
                screen.decoded.fetch_add(1, Ordering::Relaxed);
                // every unit must be decoded, but one with more behind it would only be skipped on screen
                if behind && screen.has_waiting() {
                    continue;
                }
                let Some(frame) = to_bgra(&yuv) else {
                    continue;
                };
                screen.show(frame);
                if !screen.ticking.swap(true, Ordering::AcqRel) {
                    wake(&screen.label);
                }
            }
            Ok(None) => {}
            Err(e) => {
                log::warn!("native view: decode: {e}");
                screen.needs_key.store(true, Ordering::Release);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use warden_stream::framing::split_access_units;

    const FIXTURE: &[u8] =
        include_bytes!("../../../../../crates/warden-stream/tests/fixtures/fixture.h264");

    fn units() -> Vec<AccessUnit> {
        split_access_units(FIXTURE)
            .into_iter()
            .enumerate()
            .map(|(i, (_, data))| AccessUnit {
                timestamp: i as u32 * 1500,
                key: i == 0,
                data,
            })
            .collect()
    }

    fn wait(what: &str, done: impl Fn() -> bool) {
        let until = Instant::now() + Duration::from_secs(10);
        while !done() {
            assert!(Instant::now() < until, "timed out: {what}");
            std::thread::sleep(Duration::from_millis(2));
        }
    }

    #[test]
    fn a_recorded_stream_decodes_every_frame_and_is_announced_once() {
        let screen = Screen::start("dev-1", |_| {}).unwrap();
        let (tx, rx) = channel();
        screen.watch(Channel::new(move |body| {
            let _ = tx.send(format!("{body:?}"));
            Ok(())
        }));
        for (i, unit) in units().into_iter().enumerate() {
            wait("room", || screen.backlog.load(Ordering::Acquire) < 8);
            assert!(!screen.push(unit), "unit {i} asked for a keyframe");
        }
        wait("120 frames", || screen.decoded() == 120);
        assert!(screen.advance());
        let frame = screen.current().unwrap();
        assert_eq!((frame.width, frame.height), (320, 640));
        assert_eq!(frame.data.len(), 320 * 640 * 4);
        assert!(rx
            .recv_timeout(Duration::from_secs(1))
            .unwrap()
            .contains("320"));
        assert!(rx.try_recv().is_err());
    }

    #[test]
    fn nothing_is_decoded_before_a_keyframe_and_one_is_asked_for_sparingly() {
        let screen = Screen::start("dev-1", |_| {}).unwrap();
        let mut units = units().into_iter();
        let key = units.next().unwrap();
        let asks: Vec<bool> = units.by_ref().take(5).map(|u| screen.push(u)).collect();
        assert_eq!(asks, [true, false, false, false, false]);
        assert!(!screen.push(key));
        wait("the keyframe", || screen.decoded() == 1);
    }

    #[test]
    fn a_reset_waits_for_the_next_streams_keyframe() {
        let screen = Screen::start("dev-1", |_| {}).unwrap();
        let mut units = units().into_iter();
        let key = units.next().unwrap();
        screen.push(key);
        screen.reset();
        assert!(screen.push(units.next().unwrap()));
    }

    #[test]
    fn a_damaged_unit_asks_for_a_keyframe() {
        let screen = Screen::start("dev-1", |_| {}).unwrap();
        screen.push(AccessUnit {
            timestamp: 0,
            key: true,
            data: vec![0, 0, 0, 1, 0x65, 0xff, 0xff, 0xff, 0xff],
        });
        wait("the error", || screen.needs_key.load(Ordering::Acquire));
    }

    #[test]
    fn the_surface_is_woken_once_until_it_rests() {
        let (tx, rx) = channel();
        let screen = Screen::start("dev-9", move |label| {
            let _ = tx.send(label.to_owned());
        })
        .unwrap();
        for unit in units().into_iter().take(10) {
            screen.push(unit);
        }
        wait("10 frames", || screen.decoded() == 10);
        assert_eq!(rx.recv_timeout(Duration::from_secs(1)).unwrap(), "dev-9");
        assert!(rx.try_recv().is_err());
    }
}
