import { classifyClick, classifySelectionCopy, isElement, placementOf } from "./clicks";
import { type AnalyticsEvent, eventPayload } from "./events";
import { posthogCapture } from "./posthog";

/**
 * Send one event to PostHog, if it is on this page. A build without the env
 * vars, a blocker, a script still loading: each makes this a no-op rather
 * than an error. Autocapture is off, so this is the only way a click reaches
 * PostHog and nothing is counted twice. In dev, where PostHog never loads,
 * each event is logged to the console instead, for checking a new one.
 */
export function track(event: AnalyticsEvent): void {
	if (typeof window === "undefined") return;
	const { name, data } = eventPayload(event);
	if (import.meta.env.DEV) console.debug("[analytics]", name, data);
	posthogCapture(name, data);
}

/** Where a component's own button sits, for events it sends itself. */
export function placementOfTarget(target: EventTarget | null): string {
	return target && isElement(target) ? placementOf(target) : "page";
}

/**
 * One delegated listener for every link, tab and Fumadocs copy button on the
 * site, and one for copies made by hand inside code.
 *
 * Scanning the DOM once on load and tagging each link misses every link an SPA
 * renders after its first navigation. A listener on `document` sees them all
 * without knowing when they appeared. What a click means is `classifyClick`;
 * our own components (`CopyCommand`, `CopyBlock`, `InstallCommand`,
 * `ClipTabs`, the clip buttons) call `track` themselves.
 *
 * Returns the cleanup for `useEffect`.
 */
export function installClickTracking(): () => void {
	const onClick = (event: MouseEvent) => {
		if (!event.target || !isElement(event.target)) return;
		const tracked = classifyClick(event.target, window.location.href);
		if (tracked) track(tracked);
	};

	const onCopy = (event: ClipboardEvent) => {
		if (document.getSelection()?.isCollapsed !== false) return;
		const target = event.target && isElement(event.target) ? event.target : null;
		const tracked = classifySelectionCopy(target);
		if (tracked) track(tracked);
	};

	document.addEventListener("click", onClick, { capture: true });
	document.addEventListener("copy", onCopy, { capture: true });
	return () => {
		document.removeEventListener("click", onClick, { capture: true });
		document.removeEventListener("copy", onCopy, { capture: true });
	};
}
