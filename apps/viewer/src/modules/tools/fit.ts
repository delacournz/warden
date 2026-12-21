/**
 * Whether the Tools panel scrolls: only when its window was capped below the content's height (`tools_fit` answers
 * the height it set). Otherwise the window fits the content exactly and the scroller never shows a scrollbar: one that
 * comes and goes narrows the content, re-wraps the chips, changes the height and re-fits the window, in a loop.
 */
export function needsScroll(requested: number, applied: number): boolean {
	return applied < requested - 0.5;
}

/**
 * Whether something other than the fit resized the window (the OS, on a display change), so the fit is asked again:
 * Rust re-caps it for the window's monitor and answers the height the window really has. A window at the answered
 * height (within a pixel of rounding) is the fit's own resize. Before the first answer there is nothing to compare.
 */
export function resizedElsewhere(innerHeight: number, applied: number): boolean {
	return applied > 0 && Math.abs(innerHeight - applied) > 1;
}
