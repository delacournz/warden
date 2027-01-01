import type { LiveOffer } from "../../live-protocol";

/** Whether the person can see this page: a page out of sight may still call itself visible, but draws nothing. */
export async function onScreen(deps: {
	visible: () => boolean;
	nextFrame: (run: () => void) => void;
	waitMs: number;
}): Promise<boolean> {
	if (!deps.visible()) return false;
	return new Promise((resolve) => {
		setTimeout(() => resolve(false), deps.waitMs);
		deps.nextFrame(() => resolve(true));
	});
}

/** A device that was started here is up and Orca's tab could not pass taps on: shows it live, if this is the page to. */
export async function takeOffer(
	offer: LiveOffer,
	page: {
		workspaceId: () => string | undefined;
		/** A click here is opening a device in the tab right now. */
		opening: () => boolean;
		seen: () => Promise<boolean>;
		take: (offer: LiveOffer) => Promise<boolean>;
		show: (offer: LiveOffer) => void;
	}
): Promise<void> {
	const here = () => page.workspaceId() === offer.workspaceId;
	if (!here() || page.opening() || !(await page.seen())) return;
	// Without an answer the worker puts the device in the tab.
	const taken = await page.take(offer).catch(() => false);
	if (taken && here()) page.show(offer);
}
