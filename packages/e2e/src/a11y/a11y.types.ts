import type { Platform, Role } from "../driver/driver.types";

/** Where a spoken line or issue came from: warden's own model, or a real platform engine. */
export type A11ySource = "simulated" | "talkback" | "xcuitest" | "atf" | "warden";

/** What a screen reader says for one element, split so matchers can check each part. */
export type Announcement = {
	/** element id in the snapshot it came from */
	id: string;
	identifier?: string;
	/** the full phrase, parts joined in the platform's order */
	text: string;
	role: Role;
	platform: Platform;
	source: A11ySource;
	parts: {
		label?: string;
		value?: string;
		/** spoken role word: "button", "heading", "switch button" */
		role?: string;
		/** spoken states: "selected", "dimmed", "on", "not checked" */
		state: readonly string[];
		hint?: string;
	};
};

export type A11yRuleId =
	| "missing-name"
	| "image-no-name"
	| "target-size"
	| "target-size-platform"
	| "duplicate-name"
	| "role-in-name"
	| "label-in-name"
	| "hidden-focusable"
	| "text-clipped"
	| "native";

export type A11ySeverity = "error" | "warning";

export type A11yIssue = {
	rule: A11yRuleId;
	severity: A11ySeverity;
	/** WCAG 2.2 success criterion, e.g. "2.5.8" */
	wcag?: string;
	source: Exclude<A11ySource, "simulated" | "talkback">;
	elementId?: string;
	identifier?: string;
	message: string;
};

export type A11yIgnore = { rule: A11yRuleId; identifier?: string };

export type A11yAuditOptions = {
	rules?: readonly A11yRuleId[];
	ignore?: readonly A11yIgnore[];
	/** lowest severity that fails `toPassA11yAudit` / `warden ui a11y audit`; default "error" */
	minSeverity?: A11ySeverity;
};

export type A11yAuditResult = {
	issues: readonly A11yIssue[];
	checked: number;
	/** the engines that found at least one issue (kept for compatibility; see `ran`) */
	sources: readonly A11yIssue["source"][];
	/** every engine that ran, clean or not: `warden` always, `xcuitest` / `atf` when the native audit ran and was not skipped */
	ran: readonly A11yIssue["source"][];
	skipped: readonly { source: A11yIssue["source"]; reason: string }[];
};

export type ScreenReaderState =
	| { mode: "real"; engine: "talkback" }
	| { mode: "simulated"; engine: "voiceover" }
	| { mode: "off" };

export type SpokenLine = { text: string; at: number; source: A11ySource };

/** Where an {@link A11yEvent} was observed: the Android `warden-uiad` event stream, or the iOS injected library. */
export type A11yEventSource = "uiad" | "inject";

export type A11yEventKind = "announcement" | "live-region" | "screen-changed" | "layout-changed";

/**
 * How urgently the app asked for it to be spoken: `polite` waits for current speech, `assertive` interrupts it. iOS
 * sets it on announcements (`queue: true` = polite, anything else assertive); Android on live-region changes (the
 * node's `accessibilityLiveRegion`). Android's `TYPE_ANNOUNCEMENT` and screen/layout changes carry none.
 */
export type A11yPoliteness = "polite" | "assertive";

/**
 * Something the app told assistive technology, in the order it happened (WDN-A11Y, A11Y-8). `text` is the announced
 * string (announcements and live regions); screen/layout changes carry none. `at` is epoch ms on the device.
 */
export type A11yEvent = {
	kind: A11yEventKind;
	text?: string;
	at: number;
	source: A11yEventSource;
	politeness?: A11yPoliteness;
};
