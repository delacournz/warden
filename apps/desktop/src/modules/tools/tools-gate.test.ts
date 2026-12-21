import { describe, expect, test } from "bun:test";
import {
	canQueryConditions,
	NO_CONDITIONS_REASON,
	NO_LIVE_REASON,
	REFUSED_REASON,
	type ToolsGate,
	toolsDisabledReason,
	VIEW_ONLY_REASON,
} from "./tools-gate.ts";

const live: ToolsGate = { scope: "drive", refused: false, unavailable: null, liveReady: true, hasConditions: true };

describe("toolsDisabledReason", () => {
	test("a live drive session with conditions can change them", () => {
		expect(toolsDisabledReason(live)).toBeNull();
	});

	test("a session kind without conditions says so instead of waiting for a reading", () => {
		expect(toolsDisabledReason({ ...live, hasConditions: false })).toBe(NO_CONDITIONS_REASON);
		expect(toolsDisabledReason({ ...live, hasConditions: false, liveReady: false })).toBe(NO_CONDITIONS_REASON);
	});

	test("view scope, a refusing warden, an unavailable stream and no live input keep their reasons, in that order", () => {
		expect(toolsDisabledReason({ ...live, scope: "view", refused: true })).toBe(VIEW_ONLY_REASON);
		expect(toolsDisabledReason({ ...live, refused: true, unavailable: "Reconnecting." })).toBe(REFUSED_REASON);
		expect(toolsDisabledReason({ ...live, unavailable: "Reconnecting.", liveReady: false })).toBe("Reconnecting.");
		expect(toolsDisabledReason({ ...live, liveReady: false })).toBe(NO_LIVE_REASON);
	});
});

describe("canQueryConditions", () => {
	test("asks a live drive session that has conditions", () => {
		expect(canQueryConditions(live)).toBe(true);
	});

	test("never asks a session kind without conditions", () => {
		expect(canQueryConditions({ ...live, hasConditions: false })).toBe(false);
	});

	test("never asks before live input, in view scope or after a refusal", () => {
		expect(canQueryConditions({ ...live, liveReady: false })).toBe(false);
		expect(canQueryConditions({ ...live, scope: "view" })).toBe(false);
		expect(canQueryConditions({ ...live, refused: true })).toBe(false);
	});
});
