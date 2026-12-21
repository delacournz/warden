/**
 * Whether the Tools panel scrolls: only when its window was capped below the content's height (`tools_fit` answers
 * the height it set). Otherwise the window fits the content exactly and the scroller never shows a scrollbar: one that
 * comes and goes narrows the content, re-wraps the chips, changes the height and re-fits the window, in a loop.
 */
export function needsScroll(requested: number, applied: number): boolean {
	return applied < requested - 0.5;
}
