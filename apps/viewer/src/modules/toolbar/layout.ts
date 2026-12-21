/** Logical pixels. The window is resized from these, so they must match the markup. */
export const TITLEBAR_HEIGHT = 36;
export const SCREEN_INSET = 6;

/** The dock's glass capsules. */
export const CAPSULE_HEIGHT = 34;

/** Space between the dock's capsules and the screen above them, and the same to the window's bottom edge. */
const DOCK_GAP = 10;

/**
 * The dock band's own padding around its capsules. The screen's bottom padding (`SCREEN_INSET`) already gives part
 * of the gap above, so the band adds only the rest: the capsules read centred between the screen and the edge.
 */
export const DOCK_PADDING = { top: DOCK_GAP - SCREEN_INSET, bottom: DOCK_GAP } as const;

/** The dock under the screen: its capsules plus `DOCK_PADDING`. */
export const ACTIONBAR_HEIGHT = DOCK_PADDING.top + CAPSULE_HEIGHT + DOCK_PADDING.bottom;

/**
 * Padding around the screen box between the titlebar and the action bar: none on top (the titlebar
 * sits right on the screen), the inset on the sides and below (above the action bar). The markup
 * (`screenPadding`) and the window fit (`CHROME_*`) both read it, so the screen box always has the
 * stream's aspect and never letterboxes.
 */
export const SCREEN_PADDING = { top: 0, x: SCREEN_INSET, bottom: SCREEN_INSET } as const;

/** Vertical space around the video: both bars plus the screen padding above and below. */
export const CHROME_HEIGHT = TITLEBAR_HEIGHT + ACTIONBAR_HEIGHT + SCREEN_PADDING.top + SCREEN_PADDING.bottom;

/** Horizontal space around the video: the side padding on both sides. */
export const CHROME_WIDTH = SCREEN_PADDING.x * 2;

/** `SCREEN_PADDING` as a CSS `padding` value. */
export function screenPadding(): string {
	const { top, x, bottom } = SCREEN_PADDING;
	return `${top}px ${x}px ${bottom}px`;
}
