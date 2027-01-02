//! One window's picture: access units in, decoded frames out to the surface, a word to the page when the first
//! frame of a stream (or one of another size) is there.

use super::codec::Codec;
use super::picture::{Place, Queue};
use serde::Serialize;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::mpsc::{channel, Receiver, Sender};
use std::sync::{Arc, Mutex, MutexGuard, Weak};
use std::time::{Duration, Instant};
use tauri::ipc::Channel;
use warden_rtc::h264::AccessUnit;

/// Units waiting for the decoder (a second's worth) past which it has fallen behind for good: start again from a
/// keyframe rather than trail the device.
const MAX_BACKLOG: usize = 60;
const KEY_EVERY: Duration = Duration::from_millis(500);
/// Units between two log lines about the decoder.
const REPORT_EVERY: u64 = 600;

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

/// What the page is told about the picture.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(tag = "t", rename_all = "kebab-case")]
pub enum PageEvent {
    Picture(Picture),
    /// nothing on this system decodes the video
    NoDecoder,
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
    /// this system has no decoder: units are dropped and no keyframe asked for, until `retry`
    stuck: AtomicBool,
    queue: Mutex<Queue<Frame>>,
    current: Mutex<Option<Arc<Frame>>>,
    place: Mutex<Option<Place>>,
    page: Mutex<Option<Channel<PageEvent>>>,
    told: Mutex<Option<Picture>>,
    decoded: AtomicU64,
    /// the surface is redrawing on the monitor's clock; it stops when no frames come
    pub(super) ticking: AtomicBool,
}

impl Screen {
    /// `wake` starts the surface's redraws; called from the decoder thread when a frame is ready and it is idle.
    pub fn start(
        label: &str,
        wake: impl Fn(&str) + Send + Sync + 'static,
    ) -> std::io::Result<Arc<Self>> {
        let (jobs, rx) = channel();
        let screen = Arc::new(Self {
            label: label.to_owned(),
            jobs,
            backlog: AtomicUsize::new(0),
            needs_key: AtomicBool::new(true),
            asked_key: Mutex::default(),
            stuck: AtomicBool::new(false),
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
            .spawn(move || decode(&rx, &weak, &(Arc::new(wake) as Wake)))?;
        Ok(screen)
    }

    /// Take the next access unit. True when a keyframe should be asked for (at most every `KEY_EVERY`).
    pub fn push(&self, unit: AccessUnit) -> bool {
        if self.is_stuck() {
            return false;
        }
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

    pub fn is_stuck(&self) -> bool {
        self.stuck.load(Ordering::Acquire)
    }

    fn give_up(&self) {
        self.stuck.store(true, Ordering::Release);
        if let Some(page) = lock(&self.page).as_ref() {
            let _ = page.send(PageEvent::NoDecoder);
        }
    }

    /// A decoder was installed: start from the next keyframe.
    pub fn retry(&self) {
        if self.stuck.swap(false, Ordering::AcqRel) {
            self.needs_key.store(true, Ordering::Release);
            *lock(&self.asked_key) = None;
        }
    }

    /// Another stream starts: forget this one's picture and wait for a keyframe.
    pub fn reset(&self) {
        self.needs_key.store(true, Ordering::Release);
        *lock(&self.asked_key) = None;
        let _ = self.jobs.send(Job::Reset);
    }

    /// The page to tell about the picture, replacing any earlier one (a reload).
    pub fn watch(&self, page: Channel<PageEvent>) {
        *lock(&self.told) = None;
        if self.is_stuck() {
            let _ = page.send(PageEvent::NoDecoder);
        }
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
            if page.send(PageEvent::Picture(picture)).is_ok() {
                *told = Some(picture);
            }
        }
    }
}

type Wake = Arc<dyn Fn(&str) + Send + Sync>;

/// A decoder that shows its frames on `screen`; `None` when the system has none that is not `broken`.
fn open(screen: &Weak<Screen>, wake: &Wake, broken: &[String]) -> Option<Codec> {
    let (counted, shown, wake) = (screen.clone(), screen.clone(), wake.clone());
    Codec::open(
        broken,
        move || {
            if let Some(screen) = counted.upgrade() {
                screen.decoded.fetch_add(1, Ordering::Relaxed);
            }
        },
        move |frame| {
            let Some(screen) = shown.upgrade() else {
                return;
            };
            screen.show(frame);
            if !screen.ticking.swap(true, Ordering::AcqRel) {
                wake(&screen.label);
            }
        },
    )
}

fn decode(jobs: &Receiver<Job>, weak: &Weak<Screen>, wake: &Wake) {
    let mut codec: Option<Codec> = None;
    let mut broken: Vec<String> = Vec::new();
    let mut units = 0;
    for job in jobs {
        let Some(screen) = weak.upgrade() else {
            return;
        };
        let unit = match job {
            Job::Reset => {
                codec = None;
                lock(&screen.queue).clear();
                *lock(&screen.told) = None;
                continue;
            }
            Job::Unit(unit) => unit,
        };
        screen.backlog.fetch_sub(1, Ordering::AcqRel);
        if codec.is_none() {
            if !unit.key {
                continue;
            }
            codec = open(weak, wake, &broken);
            if codec.is_none() {
                log::warn!("native view: this system has no working H.264 decoder");
                broken.clear();
                screen.give_up();
                continue;
            }
        }
        let Some(running) = codec.as_mut() else {
            continue;
        };
        if !running.push(unit) {
            if running.is_useless() {
                log::warn!(
                    "native view: {} shows nothing, trying another",
                    running.name()
                );
                broken.push(running.name().to_owned());
            }
            codec = None;
            screen.needs_key.store(true, Ordering::Release);
            continue;
        }
        units += 1;
        if units % REPORT_EVERY == 0 {
            log::info!(
                "native view: {} takes up to {} ms a frame, {} waiting",
                running.name(),
                running.slowest().as_millis(),
                screen.backlog.load(Ordering::Acquire)
            );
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

    /// A decoder that holds frames back (to reorder them, or to decode several at once) would show every touch late,
    /// at a full frame rate.
    #[test]
    fn every_frame_comes_out_without_the_next_one_going_in() {
        let screen = Screen::start("dev-1", |_| {}).unwrap();
        for (i, unit) in units().into_iter().take(20).enumerate() {
            screen.push(unit);
            wait("its own frame", || screen.decoded() == i as u64 + 1);
        }
    }

    #[test]
    fn a_decoder_that_shows_nothing_is_replaced_from_the_next_keyframe() {
        let screen = Screen::start("dev-1", |_| {}).unwrap();
        for i in 0..40 {
            screen.push(AccessUnit {
                timestamp: i,
                key: true,
                data: vec![0, 0, 0, 1, 0x65, 0xff, 0xff, 0xff, 0xff],
            });
        }
        wait("giving up", || {
            screen.needs_key.load(Ordering::Acquire) || screen.stuck.load(Ordering::Acquire)
        });
    }

    #[test]
    fn without_a_decoder_nothing_is_asked_for_until_one_is_installed() {
        let screen = Screen::start("dev-1", |_| {}).unwrap();
        let (tx, rx) = channel();
        screen.watch(Channel::new(move |body| {
            let _ = tx.send(format!("{body:?}"));
            Ok(())
        }));
        screen.give_up();
        assert!(rx.try_recv().unwrap().contains("no-decoder"));
        let mut units = units().into_iter();
        let key = units.next().unwrap();
        assert!(!screen.push(units.next().unwrap()));
        screen.retry();
        assert!(screen.push(units.next().unwrap()));
        assert!(!screen.push(key));
        wait("the keyframe", || screen.decoded() == 1);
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
