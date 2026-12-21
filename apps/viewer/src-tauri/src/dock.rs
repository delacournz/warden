//! Pure geometry for the Tools window docked beside a device window. All values are logical
//! pixels in one desktop coordinate space; nothing here touches a window.

/// Width of the Tools window.
pub const TOOLS_WIDTH: f64 = 300.0;
/// Space between the device window and a docked Tools window.
pub const TOOLS_GAP: f64 = 8.0;
/// How close a dropped Tools window must be to its dock spot to snap back.
pub const SNAP_DISTANCE: f64 = 24.0;
/// A user move counts as finished this long after the last one.
pub const SETTLE_MS: u64 = 200;
/// A window `Moved` within this of a position we set is our own move.
pub const OWN_MOVE_TOLERANCE: f64 = 2.0;

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Size {
    pub w: f64,
    pub h: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Side {
    Left,
    Right,
}

fn spot_x(parent: Rect, panel_w: f64, gap: f64, side: Side) -> f64 {
    match side {
        Side::Right => parent.x + parent.w + gap,
        Side::Left => parent.x - gap - panel_w,
    }
}

/// Where a docked panel sits: right of `parent` (`gap` away, top aligned), else left when the
/// right would leave the monitor, else right clamped into the monitor.
pub fn dock_origin(parent: Rect, panel: Size, monitor: Rect, gap: f64) -> (f64, f64, Side) {
    let right = spot_x(parent, panel.w, gap, Side::Right);
    if right + panel.w <= monitor.x + monitor.w {
        return (right, parent.y, Side::Right);
    }
    let left = spot_x(parent, panel.w, gap, Side::Left);
    if left >= monitor.x {
        return (left, parent.y, Side::Left);
    }
    let max_x = (monitor.x + monitor.w - panel.w).max(monitor.x);
    (right.clamp(monitor.x, max_x), parent.y, Side::Right)
}

/// True when `actual` is where we put the window (within `tol` on both axes).
pub fn is_own_move(expected: (f64, f64), actual: (f64, f64), tol: f64) -> bool {
    (expected.0 - actual.0).abs() <= tol && (expected.1 - actual.1).abs() <= tol
}

/// The panel's height for content `requested` tall: all of it, up to 90% of the monitor's height
/// (then the panel scrolls).
pub fn fit_height(requested: f64, monitor_h: f64) -> f64 {
    requested.min(monitor_h * 0.9)
}

/// True when the panel at `panel` still sits at `offset` from its parent at `parent` (within `tol`):
/// it was carried along with the parent, or placed by us, rather than dragged away on its own.
pub fn carried(offset: (f64, f64), panel: (f64, f64), parent: (f64, f64), tol: f64) -> bool {
    is_own_move(offset, (panel.0 - parent.0, panel.1 - parent.1), tol)
}

/// The side whose dock spot `panel` is within `snap` px of, while overlapping `parent`
/// vertically. The nearer side wins when both qualify.
pub fn snaps(panel: Rect, parent: Rect, gap: f64, snap: f64) -> Option<Side> {
    let overlaps = panel.y < parent.y + parent.h && panel.y + panel.h > parent.y;
    if !overlaps {
        return None;
    }
    [Side::Right, Side::Left]
        .into_iter()
        .map(|side| (side, (panel.x - spot_x(parent, panel.w, gap, side)).abs()))
        .filter(|(_, d)| *d <= snap)
        .min_by(|a, b| a.1.total_cmp(&b.1))
        .map(|(side, _)| side)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_panel_moved_with_its_parent_keeps_its_offset() {
        let offset = (393.0, 0.0);
        assert!(carried(
            offset,
            (813.0, 180.0),
            (420.0, 180.0),
            OWN_MOVE_TOLERANCE
        ));
        assert!(carried(
            offset,
            (814.5, 181.0),
            (420.0, 180.0),
            OWN_MOVE_TOLERANCE
        ));
    }

    #[test]
    fn a_panel_dragged_on_its_own_changes_its_offset() {
        let offset = (393.0, 0.0);
        assert!(!carried(
            offset,
            (1100.0, 260.0),
            (420.0, 180.0),
            OWN_MOVE_TOLERANCE
        ));
        assert!(!carried(
            offset,
            (813.0, 190.0),
            (420.0, 180.0),
            OWN_MOVE_TOLERANCE
        ));
    }

    const MONITOR: Rect = Rect {
        x: 0.0,
        y: 0.0,
        w: 1920.0,
        h: 1080.0,
    };
    const PANEL: Size = Size {
        w: TOOLS_WIDTH,
        h: 900.0,
    };

    fn parent_at(x: f64) -> Rect {
        Rect {
            x,
            y: 50.0,
            w: 420.0,
            h: 900.0,
        }
    }

    #[test]
    fn docks_right_of_the_parent_top_aligned() {
        let (x, y, side) = dock_origin(parent_at(100.0), PANEL, MONITOR, TOOLS_GAP);
        assert_eq!((x, y, side), (528.0, 50.0, Side::Right));
    }

    #[test]
    fn flips_left_when_the_right_has_no_room() {
        let (x, y, side) = dock_origin(parent_at(1400.0), PANEL, MONITOR, TOOLS_GAP);
        assert_eq!((x, y, side), (1092.0, 50.0, Side::Left));
    }

    #[test]
    fn clamps_right_into_the_monitor_when_neither_side_fits() {
        let narrow = Rect {
            x: 0.0,
            y: 0.0,
            w: 600.0,
            h: 800.0,
        };
        let parent = Rect {
            x: 100.0,
            y: 10.0,
            w: 420.0,
            h: 700.0,
        };
        let (x, y, side) = dock_origin(parent, PANEL, narrow, TOOLS_GAP);
        assert_eq!(side, Side::Right);
        assert_eq!((x, y), (300.0, 10.0));
    }

    #[test]
    fn respects_a_monitor_that_does_not_start_at_the_origin() {
        let second = Rect {
            x: -1920.0,
            y: 0.0,
            w: 1920.0,
            h: 1080.0,
        };
        let (x, _, side) = dock_origin(
            Rect {
                x: -500.0,
                y: 0.0,
                w: 420.0,
                h: 900.0,
            },
            PANEL,
            second,
            TOOLS_GAP,
        );
        assert_eq!((x, side), (-808.0, Side::Left));
    }

    #[test]
    fn our_own_move_is_within_the_tolerance() {
        assert!(is_own_move((10.0, 20.0), (11.5, 18.5), 2.0));
        assert!(!is_own_move((10.0, 20.0), (13.0, 20.0), 2.0));
        assert!(!is_own_move((10.0, 20.0), (10.0, 23.0), 2.0));
    }

    #[test]
    fn snaps_near_either_dock_spot() {
        let parent = parent_at(100.0);
        let near_right = Rect {
            x: 540.0,
            y: 70.0,
            w: 300.0,
            h: 800.0,
        };
        assert_eq!(
            snaps(near_right, parent, TOOLS_GAP, SNAP_DISTANCE),
            Some(Side::Right)
        );
        let near_left = Rect {
            x: -200.0,
            y: 40.0,
            w: 300.0,
            h: 800.0,
        };
        assert_eq!(
            snaps(near_left, parent, TOOLS_GAP, SNAP_DISTANCE),
            Some(Side::Left)
        );
    }

    #[test]
    fn does_not_snap_when_far_or_not_overlapping_vertically() {
        let parent = parent_at(100.0);
        let far = Rect {
            x: 700.0,
            y: 50.0,
            w: 300.0,
            h: 800.0,
        };
        assert_eq!(snaps(far, parent, TOOLS_GAP, SNAP_DISTANCE), None);
        let below = Rect {
            x: 528.0,
            y: 960.0,
            w: 300.0,
            h: 800.0,
        };
        assert_eq!(snaps(below, parent, TOOLS_GAP, SNAP_DISTANCE), None);
    }

    #[test]
    fn the_panel_fits_its_content_up_to_ninety_percent_of_the_monitor() {
        assert_eq!(fit_height(500.0, 1000.0), 500.0);
        assert_eq!(fit_height(950.0, 1000.0), 900.0);
    }
}
