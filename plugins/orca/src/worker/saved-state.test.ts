import { expect, test } from "bun:test";
import { EMPTY_STATE, parseSavedState } from "./saved-state";

const open = {
	leaseId: "l_1",
	deviceId: "UDID-1",
	platform: "ios",
	name: "warden-iphone-17-1",
	workspaceId: "a",
	workspacePath: "/w/a",
	input: "ready",
	expiry: { kind: "held", by: "terminal" },
};

test("reads back what was saved", () => {
	expect(parseSavedState({ open: [open], ended: [] })).toMatchObject({ open: [open], ended: [] });
});

test("one unreadable entry does not lose the others, which still have to be detached", () => {
	expect(parseSavedState({ open: [{ leaseId: 1 }, open], ended: "?" })).toMatchObject({ open: [open], ended: [] });
	expect(parseSavedState(null)).toEqual(EMPTY_STATE);
});

test("a state saved before devices could be started still loads", () => {
	const old = { ...open, expiry: { kind: "held" } };
	expect(parseSavedState({ open: [old], ended: [] })).toEqual({
		...EMPTY_STATE,
		open: [{ ...open, platform: "ios", input: "ready", expiry: { kind: "held", by: "command" } }],
	});
});

test("started devices and claims under way are read back", () => {
	const started = { leaseId: "l_1", deviceId: "UDID-1", platform: "ios", name: "x", workspaceId: "a" };
	const starting = { label: "orca-1", platform: "android", workspaceId: "a", pid: 7 };
	expect(parseSavedState({ started: [started], starting: [starting, {}] })).toMatchObject({
		started: [started],
		starting: [starting],
	});
});
