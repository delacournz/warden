//! The system's H.264 decoder, through GStreamer: whatever this machine has for the format (ffmpeg, Cisco's OpenH264,
//! the graphics card's), best ranked first. WebKitGTK already needs GStreamer itself; the decoder is a plugin that may
//! be missing (`install.rs`).

use super::screen::Frame;
use gst::prelude::*;
use gst_video::{VideoFormat, VideoFrameRef, VideoInfo};
use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use warden_rtc::h264::AccessUnit;
use yuv::{
    yuv420_to_bgra, yuv_nv12_to_bgra, YuvBiPlanarImage, YuvConversionMode, YuvPlanarImage,
    YuvRange, YuvStandardMatrix,
};

/// Units given to a decoder that has shown nothing, after which it is taken for broken (a driver with no hardware
/// behind it, a stub library).
const SILENT: u64 = 30;
/// A unit not taken after this long: the decoder hangs.
const HUNG: Duration = Duration::from_secs(2);
/// Units inside GStreamer at once. More would hide how far behind the decoder is.
const IN_FLIGHT: u64 = 2;

fn init() -> bool {
    static READY: OnceLock<bool> = OnceLock::new();
    *READY.get_or_init(|| {
        gst::init()
            .map_err(|e| log::error!("native view: GStreamer: {e}"))
            .is_ok()
    })
}

fn candidates() -> Vec<gst::ElementFactory> {
    if !init() {
        return Vec::new();
    }
    let caps = gst::Caps::new_empty_simple("video/x-h264");
    let mut found: Vec<_> = gst::ElementFactory::factories_with_type(
        gst::ElementFactoryType::DECODER | gst::ElementFactoryType::MEDIA_VIDEO,
        gst::Rank::Marginal,
    )
    .into_iter()
    .filter(|f| f.can_sink_any_caps(&caps))
    .collect();
    found.sort_by_key(|f| std::cmp::Reverse(f.rank()));
    found
}

/// Whether this machine has an H.264 decoder, counting plugins installed since the app started.
pub fn available() -> bool {
    if init() {
        let _ = gst::update_registry();
    }
    !candidates().is_empty()
}

#[derive(Default)]
struct Progress {
    failed: AtomicBool,
    decoded: AtomicU64,
    /// when each unit still inside went in, by its number
    sent: Mutex<VecDeque<(u64, Instant)>>,
    /// the longest a unit has taken since last asked, in microseconds
    slowest: AtomicU64,
}

impl Progress {
    fn came_out(&self, number: u64) {
        self.decoded.fetch_add(1, Ordering::AcqRel);
        let mut sent = self.sent.lock().unwrap_or_else(|e| e.into_inner());
        while let Some(&(n, at)) = sent.front() {
            if n > number {
                break;
            }
            sent.pop_front();
            if n == number {
                let took = at.elapsed().as_micros() as u64;
                self.slowest.fetch_max(took, Ordering::AcqRel);
            }
        }
    }
}

/// One running decoder. Frames go to the `show` it was opened with, from GStreamer's threads.
pub struct Codec {
    name: String,
    pipeline: gst::Pipeline,
    src: gst_app::AppSrc,
    progress: Arc<Progress>,
    sent: u64,
}

impl Codec {
    /// The best decoder not in `broken`. `None`: there is none.
    pub fn open(
        broken: &[String],
        counted: impl Fn() + Send + Sync + 'static,
        show: impl Fn(Frame) + Send + Sync + 'static,
    ) -> Option<Self> {
        let (counted, show) = (Arc::new(counted), Arc::new(show));
        candidates()
            .into_iter()
            .filter(|f| !broken.iter().any(|b| *b == f.name()))
            .find_map(|factory| {
                let (counted, show) = (counted.clone(), show.clone());
                Self::with(&factory, move || counted(), move |f| show(f))
                    .map_err(|e| log::warn!("native view: {}: {e}", factory.name()))
                    .ok()
            })
    }

    fn with(
        factory: &gst::ElementFactory,
        counted: impl Fn() + Send + Sync + 'static,
        show: impl Fn(Frame) + Send + Sync + 'static,
    ) -> Result<Self, gst::glib::BoolError> {
        let progress = Arc::new(Progress::default());
        let pipeline = gst::Pipeline::new();
        let src = gst_app::AppSrc::builder()
            .format(gst::Format::Time)
            // a live source: ffmpeg then never holds frames back to decode several at once
            .is_live(true)
            .caps(
                &gst::Caps::builder("video/x-h264")
                    .field("stream-format", "byte-stream")
                    .field("alignment", "au")
                    .build(),
            )
            .build();
        let decoder = factory.create().build()?;
        let out = progress.clone();
        decoder
            .static_pad("src")
            .ok_or_else(|| gst::glib::bool_error!("no output"))?
            .add_probe(gst::PadProbeType::BUFFER, move |_, info| {
                if let Some(gst::PadProbeData::Buffer(buffer)) = &info.data {
                    out.came_out(buffer.pts().map_or(0, |t| t.nseconds()));
                    counted();
                }
                gst::PadProbeReturn::Ok
            });
        // its own thread for the colours, and the oldest goes when that falls behind: late is worse than skipped
        let queue = gst::ElementFactory::make("queue")
            .property_from_str("leaky", "downstream")
            .property("max-size-buffers", 2u32)
            .property("max-size-bytes", 0u32)
            .property("max-size-time", 0u64)
            .build()?;
        let sink = gst_app::AppSink::builder()
            .sync(false)
            .caps(
                &gst_video::VideoCapsBuilder::new()
                    .format_list([VideoFormat::I420, VideoFormat::Nv12])
                    .build(),
            )
            .callbacks(
                gst_app::AppSinkCallbacks::builder()
                    .new_sample(move |sink| {
                        let sample = sink.pull_sample().map_err(|_| gst::FlowError::Eos)?;
                        if let Some(frame) = picture(&sample) {
                            show(frame);
                        }
                        Ok(gst::FlowSuccess::Ok)
                    })
                    .build(),
            )
            .build();

        let mut chain: Vec<gst::Element> = vec![src.clone().upcast()];
        // some decoders want the profile and size in the caps, which only this reads; it comes with those decoders
        if let Ok(parse) = gst::ElementFactory::make("h264parse").build() {
            chain.push(parse);
        }
        chain.extend([decoder, queue, sink.upcast()]);
        pipeline.add_many(&chain)?;
        gst::Element::link_many(&chain)?;

        let bus = pipeline
            .bus()
            .ok_or_else(|| gst::glib::bool_error!("no bus"))?;
        let (failing, name) = (progress.clone(), factory.name().to_string());
        bus.set_sync_handler(move |_, message| {
            if let gst::MessageView::Error(e) = message.view() {
                log::warn!("native view: {name}: {}", e.error());
                failing.failed.store(true, Ordering::Release);
            }
            gst::BusSyncReply::Drop
        });
        let codec = Self {
            name: factory.name().to_string(),
            pipeline,
            src,
            progress,
            sent: 0,
        };
        codec
            .pipeline
            .set_state(gst::State::Playing)
            .map_err(|_| gst::glib::bool_error!("did not start"))?;
        log::info!("native view: decoding with {}", codec.name);
        Ok(codec)
    }

    pub fn name(&self) -> &str {
        &self.name
    }

    /// It never showed a frame: another decoder should be tried, not this one again.
    pub fn is_useless(&self) -> bool {
        self.progress.decoded.load(Ordering::Acquire) == 0
    }

    /// Decode `unit`, waiting while the decoder is still busy with earlier ones. False: this decoder has failed.
    pub fn push(&mut self, unit: AccessUnit) -> bool {
        let asked = Instant::now();
        while self.src.current_level_buffers() >= IN_FLIGHT && !self.failed() {
            if asked.elapsed() > HUNG {
                log::warn!("native view: {} hangs", self.name);
                return false;
            }
            std::thread::sleep(Duration::from_millis(1));
        }
        if self.failed() || (self.sent >= SILENT && self.is_useless()) {
            return false;
        }
        // numbers instead of times: nothing here waits for a clock
        let number = self.sent;
        self.sent += 1;
        self.progress
            .sent
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .push_back((number, Instant::now()));
        let mut buffer = gst::Buffer::from_mut_slice(unit.data);
        if let Some(b) = buffer.get_mut() {
            b.set_pts(gst::ClockTime::from_nseconds(number));
            b.set_dts(gst::ClockTime::from_nseconds(number));
            if !unit.key {
                b.set_flags(gst::BufferFlags::DELTA_UNIT);
            }
        }
        self.src.push_buffer(buffer).is_ok()
    }

    fn failed(&self) -> bool {
        self.progress.failed.load(Ordering::Acquire)
    }

    /// The longest a unit took to come out as a frame since the last call.
    pub fn slowest(&self) -> Duration {
        Duration::from_micros(self.progress.slowest.swap(0, Ordering::AcqRel))
    }
}

impl Drop for Codec {
    fn drop(&mut self) {
        let _ = self.pipeline.set_state(gst::State::Null);
    }
}

/// warden's encoders write BT.709, limited range, and do not say so in the stream, so what GStreamer guesses from the
/// picture's size is not asked.
fn picture(sample: &gst::Sample) -> Option<Frame> {
    let info = VideoInfo::from_caps(sample.caps()?).ok()?;
    let from = VideoFrameRef::from_buffer_ref_readable(sample.buffer()?, &info).ok()?;
    let (width, height) = (info.width(), info.height());
    let stride = |plane: usize| info_stride(&from, plane);
    let mut data = vec![0; width as usize * height as usize * 4];
    let (range, matrix) = (YuvRange::Limited, YuvStandardMatrix::Bt709);
    let done = if info.format() == VideoFormat::Nv12 {
        let image = YuvBiPlanarImage {
            y_plane: from.plane_data(0).ok()?,
            y_stride: stride(0),
            uv_plane: from.plane_data(1).ok()?,
            uv_stride: stride(1),
            width,
            height,
        };
        let mode = YuvConversionMode::Balanced;
        yuv_nv12_to_bgra(&image, &mut data, width * 4, range, matrix, mode)
    } else {
        let image = YuvPlanarImage {
            y_plane: from.plane_data(0).ok()?,
            y_stride: stride(0),
            u_plane: from.plane_data(1).ok()?,
            u_stride: stride(1),
            v_plane: from.plane_data(2).ok()?,
            v_stride: stride(2),
            width,
            height,
        };
        yuv420_to_bgra(&image, &mut data, width * 4, range, matrix)
    };
    done.map_err(|e| log::warn!("native view: {e}")).ok()?;
    Some(Frame {
        width: width as usize,
        height: height as usize,
        data,
    })
}

fn info_stride(frame: &VideoFrameRef<&gst::BufferRef>, plane: usize) -> u32 {
    frame.plane_stride()[plane].unsigned_abs()
}
