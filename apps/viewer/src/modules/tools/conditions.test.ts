import { describe, expect, test } from "bun:test";
import type { DeviceConditions } from "../../core/api/conditions.types.ts";
import {
	changeSummary,
	frameFor,
	isPending,
	locationSummary,
	parseConditions,
	pendingKeys,
	permissionsFor,
	textSizeIndex,
	textSizeLabel,
	textSizeSteps,
	toggleOn,
	toggleOp,
	togglesFor,
	withOptimistic,
	withOverlay,
} from "./conditions.ts";

const base: DeviceConditions = {
	platform: "ios",
	a11y: {},
	permissions: {},
	changed: [],
	skipped: [],
};

describe("parseConditions", () => {
	test("reads a full line", () => {
		const line = {
			t: "conditions",
			id: "vt-1",
			platform: "ios",
			bundleId: "com.example.app",
			appearance: "dark",
			a11y: { textSize: "extra-large", reduceMotion: true, contrast: "increased" },
			permissions: { camera: "granted", photos: "denied", bogus: "granted" },
			location: { kind: "scenario", name: "city-run" },
			changed: ["appearance", "a11y", "nope"],
			skipped: [{ setting: "camera", reason: "no service" }],
			error: { code: "E_NO_APP", message: "Open an app first" },
		};
		expect(parseConditions(line)).toEqual({
			id: "vt-1",
			platform: "ios",
			bundleId: "com.example.app",
			appearance: "dark",
			a11y: { textSize: "extra-large", reduceMotion: true, contrast: "increased" },
			permissions: { camera: "granted", photos: "denied" },
			location: { kind: "scenario", name: "city-run" },
			changed: ["appearance", "a11y"],
			skipped: [{ setting: "camera", reason: "no service" }],
			error: { code: "E_NO_APP", message: "Open an app first" },
		});
	});

	test("defaults the collections and drops bad fields", () => {
		expect(
			parseConditions({ t: "conditions", platform: "android", appearance: "sepia", a11y: { textSize: -1 } })
		).toEqual({
			platform: "android",
			a11y: {},
			permissions: {},
			changed: [],
			skipped: [],
		});
	});

	test("refuses a line without a platform", () => {
		expect(parseConditions({ t: "conditions" })).toBeUndefined();
		expect(parseConditions(null)).toBeUndefined();
	});
});

describe("frameFor", () => {
	test("maps each intent to its frame with the id", () => {
		expect(frameFor({ kind: "set", set: { area: "appearance", value: "dark" } }, "vt-2")).toEqual({
			type: "condition",
			id: "vt-2",
			set: { area: "appearance", value: "dark" },
		});
		expect(frameFor({ kind: "query" }, "vt-3")).toEqual({ type: "conditionsQuery", id: "vt-3" });
		expect(frameFor({ kind: "reset" }, "vt-4")).toEqual({ type: "conditionsReset", id: "vt-4" });
		expect(frameFor({ kind: "reset", area: "a11y" }, "vt-5")).toEqual({
			type: "conditionsReset",
			id: "vt-5",
			area: "a11y",
		});
		expect(frameFor({ kind: "resetPermissions", bundleId: "com.a" }, "vt-6")).toEqual({
			type: "conditionsReset",
			id: "vt-6",
			area: "permissions",
			bundleId: "com.a",
		});
	});
});

describe("toggles", () => {
	test("each platform gets only the switches its driver applies", () => {
		expect(togglesFor("ios").map((t) => t.key)).toEqual([
			"contrast",
			"reduceMotion",
			"reduceTransparency",
			"screenReader",
		]);
		expect(togglesFor("android").map((t) => t.key)).toEqual([
			"highContrastText",
			"reduceMotion",
			"colorInversion",
			"screenReader",
		]);
	});

	test("screen reader is VoiceOver on iOS and TalkBack on Android", () => {
		expect(togglesFor("ios").find((t) => t.key === "screenReader")?.label).toBe("VoiceOver");
		expect(togglesFor("android").find((t) => t.key === "screenReader")?.label).toBe("TalkBack");
	});

	test("contrast reads and writes increased / normal", () => {
		expect(toggleOn({ contrast: "increased" }, "contrast")).toBe(true);
		expect(toggleOn({ contrast: "normal" }, "contrast")).toBe(false);
		expect(toggleOn({}, "reduceMotion")).toBe(false);
		expect(toggleOp("contrast", true)).toEqual({ contrast: "increased" });
		expect(toggleOp("contrast", false)).toEqual({ contrast: "normal" });
		expect(toggleOp("reduceMotion", true)).toEqual({ reduceMotion: true });
	});
});

describe("text size", () => {
	test("iOS steps are the 12 content size categories, default large", () => {
		const steps = textSizeSteps("ios");
		expect(steps).toHaveLength(12);
		expect(textSizeIndex("ios", undefined)).toBe(3);
		expect(textSizeIndex("ios", "accessibility-medium")).toBe(7);
		expect(textSizeLabel("large")).toBe("Default");
		expect(textSizeLabel("extra-extra-extra-large")).toBe("XXXL");
		expect(textSizeLabel("accessibility-large")).toBe("AX L");
	});

	test("Android steps are font scales, default 1, nearest for an odd value", () => {
		expect(textSizeSteps("android")).toEqual([0.85, 1, 1.15, 1.3, 1.5, 1.75, 2]);
		expect(textSizeIndex("android", undefined)).toBe(1);
		expect(textSizeIndex("android", 1.32)).toBe(3);
		expect(textSizeIndex("android", "extra-large")).toBe(2);
		expect(textSizeLabel(1)).toBe("Default");
		expect(textSizeLabel(1.3)).toBe("130%");
	});
});

describe("permissionsFor", () => {
	test("hides the names a platform has no service for", () => {
		const ios = permissionsFor("ios").map((p) => p.name);
		expect(ios).not.toContain("camera");
		expect(ios).not.toContain("notifications");
		expect(ios).toContain("reminders");
		const android = permissionsFor("android").map((p) => p.name);
		expect(android).toContain("camera");
		expect(android).toContain("notifications");
		expect(android).not.toContain("reminders");
		expect(android).not.toContain("siri");
	});
});

describe("changeSummary", () => {
	test("says what release will undo", () => {
		expect(changeSummary([])).toBe("Device as leased");
		expect(changeSummary(["a11y"])).toBe("1 change · undone on release");
		expect(changeSummary(["a11y", "appearance", "location"])).toBe("3 changes · undone on release");
	});
});

describe("withOptimistic", () => {
	test("shows what was asked for until the device answers", () => {
		expect(withOptimistic(base, { area: "appearance", value: "dark" }).appearance).toBe("dark");
		expect(withOptimistic(base, { area: "a11y", op: { reduceMotion: true } }).a11y).toEqual({ reduceMotion: true });
		expect(
			withOptimistic(
				{ ...base, permissions: { photos: "denied" } },
				{ area: "permissions", grants: { camera: "granted" } }
			).permissions
		).toEqual({ photos: "denied", camera: "granted" });
		expect(withOptimistic(base, { area: "location", op: { kind: "point", lat: 1, lon: 2 } }).location).toEqual({
			kind: "point",
			lat: 1,
			lon: 2,
		});
		expect(
			withOptimistic({ ...base, location: { kind: "route", points: 4 } }, { area: "location", op: { kind: "clear" } })
				.location
		).toBeUndefined();
	});

	test("marks the area changed", () => {
		expect(withOptimistic(base, { area: "appearance", value: "dark" }).changed).toEqual(["appearance"]);
		expect(
			withOptimistic({ ...base, changed: ["appearance"] }, { area: "appearance", value: "light" }).changed
		).toEqual(["appearance"]);
	});
});

describe("pendingKeys / isPending", () => {
	test("names the a11y keys, permissions and areas an intent touches", () => {
		expect(
			pendingKeys([
				{ kind: "set", set: { area: "a11y", op: { reduceMotion: true, textSize: "large" } } },
				{ kind: "set", set: { area: "permissions", grants: { camera: "granted" } } },
				{ kind: "set", set: { area: "appearance", value: "dark" } },
				{ kind: "query" },
			])
		).toEqual(["a11y.reduceMotion", "a11y.textSize", "permissions.camera", "appearance"]);
	});

	test("a reset covers its area, or every area", () => {
		expect(pendingKeys([{ kind: "reset", area: "location" }])).toEqual(["location"]);
		expect(pendingKeys([{ kind: "reset" }])).toEqual(["appearance", "a11y", "permissions", "location"]);
		expect(pendingKeys([{ kind: "resetPermissions", bundleId: "com.a" }])).toEqual(["permissions"]);
	});

	test("an area key covers its sub-keys", () => {
		expect(isPending(["a11y"], "a11y.reduceMotion")).toBe(true);
		expect(isPending(["a11y.reduceMotion"], "a11y.reduceMotion")).toBe(true);
		expect(isPending(["a11y.reduceMotion"], "a11y.screenReader")).toBe(false);
		expect(isPending(["a11y.reduceMotion"], "a11y")).toBe(true);
		expect(isPending(["appearance"], "a11y")).toBe(false);
	});
});

describe("withOverlay", () => {
	test("applies every in-flight set in order", () => {
		const state = withOverlay(base, [
			{ kind: "set", set: { area: "appearance", value: "dark" } },
			{ kind: "query" },
			{ kind: "set", set: { area: "appearance", value: "light" } },
		]);
		expect(state.appearance).toBe("light");
		expect(state.changed).toEqual(["appearance"]);
	});

	test("leaves the state alone with nothing in flight", () => {
		expect(withOverlay(base, [])).toBe(base);
	});
});

describe("locationSummary", () => {
	test("names what the device simulates", () => {
		expect(locationSummary(undefined)).toBe("Not simulated");
		expect(locationSummary({ kind: "scenario", name: "city-bike" })).toBe("Bike route");
		expect(locationSummary({ kind: "scenario", name: "elsewhere" })).toBe("elsewhere");
		expect(locationSummary({ kind: "route", points: 3 })).toBe("Route · 3 points");
		expect(locationSummary({ kind: "point", lat: 51.5074, lon: -0.1278 })).toBe("London");
		expect(locationSummary({ kind: "point", lat: -36.8485, lon: 174.7633 })).toBe("-36.8485, 174.7633");
	});
});
