//! Where a new device window opens when others are already up. Without a position macOS centres
//! every window and Windows steps each one by a title bar's height, so a second device lands on top
//! of the first and looks like the only one. Pure geometry in logical pixels, like `dock.rs`.

use crate::dock::{Rect, Size};

/// Space between two device windows.
pub const WINDOW_GAP: f64 = 16.0;
/// How far a window is stepped aside when the monitor has no free room for it. Sideways only:
/// `fit_window` clamps a tall window's `y` to the monitor, which would undo a step down.
pub const CASCADE_STEP: f64 = 64.0;

fn overlaps(a: Rect, b: Rect) -> bool {
    a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h
}

/// Whether a window at `spot` covers any of the `others`.
pub fn covers(spot: Rect, others: &[Rect]) -> bool {
    others.iter().any(|o| overlaps(spot, *o))
}

fn rightmost(devices: &[Rect]) -> Option<Rect> {
    devices.iter().copied().max_by(|a, b| a.x.total_cmp(&b.x))
}

/// Centred on a device window, never on a Tools panel, which hangs from the top of its own:
/// `fit_window` resizes about the centre, so they end up level.
fn level(anchor: Rect, size: Size, monitor: Rect) -> f64 {
    (anchor.y + (anchor.h - size.h) / 2.0).max(monitor.y)
}

fn max_x(size: Size, monitor: Rect) -> f64 {
    (monitor.x + monitor.w - size.w).max(monitor.x)
}

/// The top-left for a window of `size` on `monitor` beside one of the open `devices` windows and
/// Tools `panels`, the rightmost's right first, where it covers none. `None` when the monitor has
/// no such room, or no device window is open.
pub fn free_beside(
    devices: &[Rect],
    panels: &[Rect],
    size: Size,
    monitor: Rect,
) -> Option<(f64, f64)> {
    let y = level(rightmost(devices)?, size, monitor);
    let mut open = [devices, panels].concat();
    open.sort_by(|a, b| b.x.total_cmp(&a.x));
    open.iter()
        .flat_map(|a| [(a.x + a.w + WINDOW_GAP, y), (a.x - WINDOW_GAP - size.w, y)])
        .find(|&(x, y)| {
            let spot = Rect {
                x,
                y,
                w: size.w,
                h: size.h,
            };
            x >= monitor.x && x <= max_x(size, monitor) && !covers(spot, &open)
        })
}

/// `free_beside`, else stepped aside so that every window still shows an edge. `None` with no
/// device window open: the platform's own spot.
pub fn beside(devices: &[Rect], panels: &[Rect], size: Size, monitor: Rect) -> Option<(f64, f64)> {
    let anchor = rightmost(devices)?;
    if let Some(free) = free_beside(devices, panels, size, monitor) {
        return Some(free);
    }
    let open = [devices, panels].concat();
    let max_x = max_x(size, monitor);
    let taken = |x: f64| open.iter().any(|o| (o.x - x).abs() < CASCADE_STEP / 2.0);
    let steps = ((max_x - monitor.x) / CASCADE_STEP) as usize + 1;
    let start = anchor.x.clamp(monitor.x, max_x);
    (1..=steps)
        .map(|n| start + n as f64 * CASCADE_STEP)
        .filter(|x| *x <= max_x)
        .chain((0..steps).map(|n| monitor.x + n as f64 * CASCADE_STEP))
        .find(|x| !taken(*x))
        .or(Some(start))
        .map(|x| (x, level(anchor, size, monitor)))
}

#[cfg(test)]
mod tests {
    use super::*;

    const MONITOR: Rect = Rect {
        x: 0.0,
        y: 0.0,
        w: 1920.0,
        h: 1080.0,
    };
    const SIZE: Size = Size { w: 420.0, h: 900.0 };

    fn at(x: f64, y: f64) -> Rect {
        Rect {
            x,
            y,
            w: SIZE.w,
            h: SIZE.h,
        }
    }

    /// Open `count` windows one after another, the first at `first`.
    fn fill(first: Rect, count: usize, monitor: Rect) -> Vec<Rect> {
        let mut open = vec![first];
        while open.len() < count {
            let (x, y) = beside(&open, &[], SIZE, monitor).unwrap();
            open.push(at(x, y));
        }
        open
    }

    #[test]
    fn the_first_window_keeps_the_platform_s_spot() {
        assert_eq!(beside(&[], &[], SIZE, MONITOR), None);
    }

    #[test]
    fn a_second_window_opens_right_of_the_first() {
        assert_eq!(
            beside(&[at(750.0, 90.0)], &[], SIZE, MONITOR),
            Some((750.0 + 420.0 + WINDOW_GAP, 90.0))
        );
    }

    #[test]
    fn it_opens_left_when_the_right_has_no_room() {
        assert_eq!(
            beside(&[at(1450.0, 90.0)], &[], SIZE, MONITOR),
            Some((1450.0 - WINDOW_GAP - 420.0, 90.0))
        );
    }

    #[test]
    fn windows_never_cover_each_other_while_the_monitor_has_room() {
        let open = fill(at(740.0, 90.0), 3, MONITOR);
        for (i, a) in open.iter().enumerate() {
            assert!(open[i + 1..].iter().all(|b| !overlaps(*a, *b)), "{open:?}");
        }
    }

    #[test]
    fn a_full_monitor_steps_aside_so_every_window_shows_an_edge() {
        let laptop = Rect {
            w: 1280.0,
            h: 800.0,
            ..MONITOR
        };
        let open = fill(at(430.0, 0.0), 8, laptop);
        for (i, a) in open.iter().enumerate() {
            assert!(a.x >= 0.0 && a.x + a.w <= laptop.w, "{open:?}");
            assert!(
                open[i + 1..]
                    .iter()
                    .all(|b| (a.x - b.x).abs() >= CASCADE_STEP / 2.0),
                "{open:?}"
            );
        }
    }

    #[test]
    fn a_monitor_left_of_the_main_one_is_filled_within_its_own_bounds() {
        let left = Rect {
            x: -1920.0,
            ..MONITOR
        };
        let (x, _) = beside(&[at(-430.0, 90.0)], &[], SIZE, left).unwrap();
        assert_eq!(x, -430.0 - WINDOW_GAP - 420.0);
    }

    #[test]
    fn it_lines_up_with_a_shorter_neighbour_s_centre_and_stays_on_the_monitor() {
        let short = Rect {
            x: 700.0,
            y: 300.0,
            w: 300.0,
            h: 640.0,
        };
        assert_eq!(beside(&[short], &[], SIZE, MONITOR).unwrap().1, 170.0);
        let high = Rect { y: 0.0, ..short };
        assert_eq!(beside(&[high], &[], SIZE, MONITOR).unwrap().1, 0.0);
    }

    #[test]
    fn a_tools_panel_is_kept_clear_and_never_sets_the_height() {
        let panel = Rect {
            x: 500.0 + 420.0 + 12.0,
            y: 90.0,
            w: 320.0,
            h: 500.0,
        };
        assert_eq!(
            beside(&[at(500.0, 90.0)], &[panel], SIZE, MONITOR),
            Some((panel.x + panel.w + WINDOW_GAP, 90.0))
        );
    }

    #[test]
    fn a_tablet_is_placed_clear_at_its_own_width() {
        let phone = at(740.0, 90.0);
        let tablet = Size { w: 620.0, h: 860.0 };
        let (x, y) = beside(&[phone], &[], tablet, MONITOR).unwrap();
        let spot = Rect {
            x,
            y,
            w: tablet.w,
            h: tablet.h,
        };
        assert!(!covers(spot, &[phone]));
        assert!(covers(phone, &[phone]));
    }

    /// Stepping aside would hide most of the phone, where growing in place hides a strip of it.
    #[test]
    fn a_tablet_with_no_free_room_has_no_free_spot() {
        let laptop = Rect {
            w: 1512.0,
            h: 982.0,
            ..MONITOR
        };
        let phone = Rect {
            x: 567.0,
            y: 41.0,
            w: 377.0,
            h: 884.0,
        };
        let tablet = Size { w: 620.0, h: 884.0 };
        assert_eq!(free_beside(&[phone], &[], tablet, laptop), None);
        assert!(beside(&[phone], &[], tablet, laptop).is_some());
        assert!(free_beside(&[phone], &[], tablet, MONITOR).is_some());
    }

    #[test]
    fn a_monitor_narrower_than_the_window_still_gives_a_spot() {
        let tiny = Rect {
            w: 400.0,
            ..MONITOR
        };
        assert_eq!(beside(&[at(0.0, 0.0)], &[], SIZE, tiny), Some((0.0, 0.0)));
    }
}
