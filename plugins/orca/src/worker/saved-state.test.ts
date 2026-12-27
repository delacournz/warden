import { expect, test } from "bun:test";
import { parseSavedState } from "./saved-state";

const open = {
	leaseId: "l_1",
	deviceId: "UDID-1",
	platform: "ios",
	name: "warden-iphone-17-1",
	workspaceId: "a",
	workspacePath: "/w/a",
	input: "ready",
	expiry: { kind: "held" },
};

test("reads back what was saved", () => {
	expect(parseSavedState({ open: [open], ended: [] })).toMatchObject({ open: [open], ended: [] });
});

test("one unreadable entry does not lose the others, which still have to be detached", () => {
	expect(parseSavedState({ open: [{ leaseId: 1 }, open], ended: "?" })).toMatchObject({ open: [open], ended: [] });
	expect(parseSavedState(null)).toEqual({ open: [], ended: [] });
});
