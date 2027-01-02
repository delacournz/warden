import { describe, expect, test } from "bun:test";
import {
	consentReplay,
	holdPending,
	isAutomatedBrowser,
	MAX_PENDING,
	posthogOptions,
	SUPER_PROPERTIES,
	willLoad,
} from "./posthog";

const posthog = { kind: "on", token: "phc_test", host: "https://i.delacour.co.nz" } as const;

describe("posthogOptions", () => {
	const options = posthogOptions(posthog);

	test("sends through the reverse proxy and links to the US app", () => {
		expect(options.api_host).toBe("https://i.delacour.co.nz");
		expect(options.ui_host).toBe("https://us.posthog.com");
	});

	/**
	 * `on_reject` alone captures nothing while the banner is unanswered. With
	 * `opt_out_capturing_by_default` an unanswered visitor counts as rejected, so
	 * they are counted cookieless until they Accept. That is what the banner
	 * promises: visits are counted without cookies either way.
	 */
	test("counts without cookies until the visitor accepts", () => {
		expect(options.cookieless_mode).toBe("on_reject");
		expect(options.opt_out_capturing_by_default).toBe(true);
	});

	test("captures page views, page leaves, heatmaps, replay and the site's own events", () => {
		expect(options.autocapture).toBe(false);
		expect(options.capture_pageview).toBe("history_change");
		expect(options.capture_heatmaps).toBe(true);
		expect(options.session_recording.maskAllInputs).toBe(true);
		expect(options.rageclick).toBe(false);
		expect(options.capture_dead_clicks).toBe(false);
		expect(options.capture_exceptions).toBe(false);
		expect(options.capture_performance).toBe(false);
	});

	/**
	 * Replay takes its settings from remote config, so that stays on. What a
	 * switch in the PostHog project must not be able to turn on is pinned off
	 * here, and no script is ever loaded beyond what this bundle ships.
	 */
	test("pins surveys off and loads nothing from outside the bundle", () => {
		expect(options.disable_surveys).toBe(true);
		expect(options.disable_external_dependency_loading).toBe(true);
		expect(options.person_profiles).toBe("identified_only");
		expect("disable_session_recording" in options).toBe(false);
		expect("advanced_disable_flags" in options).toBe(false);
	});
});

/**
 * The token is shared with every Delacour site, so one PostHog project holds
 * them all; `site` is what tells warden's events apart.
 */
describe("SUPER_PROPERTIES", () => {
	test("tags every browser event as warden's, from the web", () => {
		expect(SUPER_PROPERTIES).toEqual({ site: "warden", surface: "web" });
	});
});

describe("consentReplay", () => {
	test("tells PostHog about a choice it has not stored", () => {
		expect(consentReplay("granted", "pending")).toBe("opt_in");
		expect(consentReplay("granted", "denied")).toBe("opt_in");
		expect(consentReplay("denied", "pending")).toBe("opt_out");
		expect(consentReplay("denied", "granted")).toBe("opt_out");
	});

	/** `opt_in_capturing` sends an `$opt_in` event, so replaying a choice PostHog already holds would send one per page. */
	test("does nothing when PostHog already agrees, or there is no choice yet", () => {
		expect(consentReplay("granted", "granted")).toBeNull();
		expect(consentReplay("denied", "denied")).toBeNull();
		expect(consentReplay(null, "pending")).toBeNull();
		expect(consentReplay(null, "granted")).toBeNull();
	});
});

describe("isAutomatedBrowser", () => {
	test("is true when WebDriver, Playwright or Puppeteer drive the page", () => {
		expect(isAutomatedBrowser({ webdriver: true })).toBe(true);
	});

	test("is false for a person's browser, and where there is no navigator", () => {
		expect(isAutomatedBrowser({ webdriver: false })).toBe(false);
		expect(isAutomatedBrowser(undefined)).toBe(false);
	});
});

describe("holdPending", () => {
	test("queues while the SDK loads, up to the cap", () => {
		const queue: Array<[string, Record<string, string | number>]> = [];
		for (let i = 0; i < MAX_PENDING + 5; i++) holdPending(queue, true, ["not-found", { path: `/${i}` }]);
		expect(queue).toHaveLength(MAX_PENDING);
		expect(queue[0]).toEqual(["not-found", { path: "/0" }]);
	});

	test("PostHog will load only for an on build, a counted host and a person", () => {
		expect(willLoad(posthog, "warden.co.nz", { webdriver: false })).toBe(true);
		expect(willLoad({ kind: "off" }, "warden.co.nz", { webdriver: false })).toBe(false);
		expect(willLoad(posthog, "localhost:3210", { webdriver: false })).toBe(false);
		expect(willLoad(posthog, "warden.co.nz", { webdriver: true })).toBe(false);
	});

	test("queues nothing when PostHog will not load", () => {
		const queue: Array<[string, Record<string, string | number>]> = [];
		expect(holdPending(queue, false, ["copy", { what: "markdown" }])).toBe(false);
		expect(queue).toHaveLength(0);
	});
});
