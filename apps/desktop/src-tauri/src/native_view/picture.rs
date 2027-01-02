//! Where the picture goes and which frame is next: the parts of the native view with no GTK in them.

use serde::Deserialize;
use std::collections::VecDeque;

/// Frames held between decoding and drawing. Frames arrive at the device's pace and are drawn at the
/// monitor's, so two can land between two redraws; holding one back shows both instead of dropping one.
const QUEUE: usize = 2;

/// Decoded frames waiting to be drawn, oldest first. Past `QUEUE` the oldest goes: late is worse than skipped.
pub struct Queue<T>(VecDeque<T>);

impl<T> Default for Queue<T> {
    fn default() -> Self {
        Self(VecDeque::with_capacity(QUEUE + 1))
    }
}

impl<T> Queue<T> {
    pub fn push(&mut self, frame: T) {
        self.0.push_back(frame);
        while self.0.len() > QUEUE {
            self.0.pop_front();
        }
    }

    pub fn next(&mut self) -> Option<T> {
        self.0.pop_front()
    }

    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    pub fn clear(&mut self) {
        self.0.clear();
    }
}

/// The screen box in the page, in CSS pixels, as `native_view_place` sends it. `turned`: the picture is a
/// portrait frame of a device in landscape, shown a quarter turn anticlockwise (`picture-style.ts`).
#[derive(Debug, Clone, Copy, PartialEq, Deserialize)]
pub struct Place {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    pub turned: bool,
}

impl Place {
    /// A box that can be drawn in; the page may send a collapsed one while the window is being laid out.
    pub fn usable(&self) -> bool {
        [self.x, self.y, self.width, self.height]
            .iter()
            .all(|v| v.is_finite())
            && self.width >= 1.0
            && self.height >= 1.0
    }

    /// The largest `frame` (pixels) that fits the box: its scale and centre.
    pub fn fit(&self, frame: (usize, usize)) -> Fit {
        let (w, h) = (frame.0.max(1) as f64, frame.1.max(1) as f64);
        let (bw, bh) = if self.turned {
            (self.height, self.width)
        } else {
            (self.width, self.height)
        };
        Fit {
            scale: (bw / w).min(bh / h),
            centre: (self.x + self.width / 2.0, self.y + self.height / 2.0),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Fit {
    pub scale: f64,
    pub centre: (f64, f64),
}

#[cfg(test)]
mod tests {
    use super::*;

    const BOX: Place = Place {
        x: 10.0,
        y: 40.0,
        width: 294.0,
        height: 640.0,
        turned: false,
    };

    #[test]
    fn two_frames_between_redraws_are_both_shown() {
        let mut q = Queue::default();
        q.push(1);
        q.push(2);
        assert_eq!((q.next(), q.next(), q.next()), (Some(1), Some(2), None));
    }

    #[test]
    fn a_stalled_window_resumes_near_the_newest_frame() {
        let mut q = Queue::default();
        (1..=50).for_each(|n| q.push(n));
        assert_eq!((q.next(), q.next(), q.next()), (Some(49), Some(50), None));
        q.push(51);
        q.clear();
        assert!(q.is_empty());
    }

    #[test]
    fn the_picture_fills_its_box_and_is_centred() {
        let fit = BOX.fit((588, 1280));
        assert_eq!(fit.scale, 0.5);
        assert_eq!(fit.centre, (157.0, 360.0));
    }

    #[test]
    fn a_picture_of_another_shape_is_never_cropped() {
        let fit = BOX.fit((588, 2560));
        assert_eq!(fit.scale, 0.25);
    }

    #[test]
    fn a_turned_picture_fits_its_long_side_to_the_boxs_width() {
        let wide = Place {
            width: 640.0,
            height: 294.0,
            turned: true,
            ..BOX
        };
        let fit = wide.fit((588, 1280));
        assert_eq!(fit.scale, 0.5);
        assert_eq!(fit.centre, (330.0, 187.0));
    }

    #[test]
    fn a_collapsed_or_broken_box_is_not_drawn_in() {
        assert!(BOX.usable());
        assert!(!Place { width: 0.0, ..BOX }.usable());
        assert!(!Place { x: f64::NAN, ..BOX }.usable());
    }
}
