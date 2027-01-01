import { describe, expect, test } from "bun:test";
import { matchLeases, type WorkspaceScope } from "./match";
import { lease } from "./testing";

/** `/tmp` is a link to `/private/tmp`, as on macOS. */
const realpath = (path: string) => path.replace(/^\/tmp(?=\/|$)/, "/private/tmp");
const scope = (over: Partial<WorkspaceScope> = {}): WorkspaceScope => ({
	path: "/w/app",
	allPaths: ["/w/app", "/w/other"],
	sessionIds: ["s1"],
	...over,
});
const how = (l: ReturnType<typeof lease>, s = scope()) => matchLeases([l], s, realpath).map((m) => m.matchedBy);
const folder = (cwd: string) => lease({ owner: { kind: "folder", cwd } });

describe("matchLeases", () => {
	test("by the session id of an agent in the workspace", () => {
		expect(how(lease())).toEqual(["session"]);
	});

	test("an identified session of another workspace is left out", () => {
		expect(how(lease({ owner: { kind: "session", sessionId: "s2" } }))).toEqual([]);
	});

	test("without a session id, by the folder it was claimed in", () => {
		expect(how(folder("/w/app"))).toEqual(["cwd"]);
		expect(how(folder("/w/app/packages/x"))).toEqual(["cwd"]);
	});

	test("a folder outside, above or merely named alike is no match", () => {
		for (const cwd of ["/elsewhere", "/w", "/w/app-two", "/w/other"]) expect(how(folder(cwd))).toEqual([]);
	});

	test("a workspace nested in this one takes its own leases", () => {
		const nested = "/w/app/.worktrees/fix";
		const allPaths = ["/w/app", nested];
		expect(how(folder(`${nested}/src`), scope({ allPaths }))).toEqual([]);
		expect(how(folder(`${nested}/src`), scope({ allPaths, path: nested }))).toEqual(["cwd"]);
	});

	test("links are resolved on both sides", () => {
		expect(how(folder("/private/tmp/app"), scope({ path: "/tmp/app", allPaths: ["/tmp/app"] }))).toEqual(["cwd"]);
	});

	test("an owner with neither (CI, a remote laptop) is never shown", () => {
		expect(how(lease({ owner: { kind: "other" } }))).toEqual([]);
	});
});
