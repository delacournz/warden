import { afterEach, describe, expect, test } from "bun:test";
import type { CommandContext } from "../context";
import { type TestContext, testContext } from "../testing";
import {
	bunSpawnViewer,
	CLOSE_GRACE_MS,
	closeChoice,
	type LaunchViewerInput,
	launchViewer as launchViewerResult,
	parseViewerEvent,
	parseViewerSignal,
} from "./launch";
import { fakeViewer } from "./launch.testing";

let ctx: TestContext | undefined;
afterEach(() => {
	ctx?.cleanup();
	ctx = undefined;
});

const FIRST = JSON.stringify({ kind: "warden", deviceId: "d1", title: "t", platform: "ios", scope: "drive" });

function setup(sleep: CommandContext["sleep"] = () => new Promise(() => undefined)) {
	const viewer = fakeViewer();
	ctx = testContext([], { spawn: viewer.spawn, sleep });
	return { ctx, viewer };
}

/** `launchViewer` of a viewer that starts. */
function launchViewer(c: CommandContext, input: LaunchViewerInput) {
	const launched = launchViewerResult(c, input);
	if (!launched.success) throw new Error(launched.error);
	return launched.data;
}

describe("parseViewerSignal", () => {
	test("a signal line's data object; anything else is undefined", () => {
		expect(parseViewerSignal('{"event":"signal","data":{"t":"answer","sdp":"x"}}')).toEqual({ t: "answer", sdp: "x" });
		for (const line of ['{"event":"signal","data":"x"}', '{"event":"ready"}', "nope", '{"event":"signal"}']) {
			expect(parseViewerSignal(line)).toBeUndefined();
		}
	});

	test("launchViewer hands each contract event to onEvent as it arrives", () => {
		const { ctx, viewer } = setup();
		const got: unknown[] = [];
		launchViewer(ctx, { binary: "/v", firstLine: FIRST, detach: false, onEvent: (e) => got.push(e) });
		viewer.say({ event: "ready" });
		viewer.say({ event: "signal", data: { t: "answer", sdp: "x" } });
		viewer.say({ event: "streaming" });
		expect(got).toEqual([{ event: "ready" }, { event: "streaming" }]);
	});

	test("launchViewer hands signals to onSignal and keeps them out of events", () => {
		const { ctx, viewer } = setup();
		const got: unknown[] = [];
		const launched = launchViewer(ctx, { binary: "/v", firstLine: FIRST, detach: false, onSignal: (d) => got.push(d) });
		viewer.say({ event: "ready" });
		viewer.say({ event: "signal", data: { t: "answer", sdp: "x" } });
		expect(got).toEqual([{ t: "answer", sdp: "x" }]);
		expect(launched.events).toEqual([{ event: "ready" }]);
	});
});

describe("parseViewerEvent", () => {
	test("reads the four contract events", () => {
		expect(parseViewerEvent('{"event":"ready"}')).toEqual({ event: "ready" });
		expect(parseViewerEvent('{"event":"streaming"}')).toEqual({ event: "streaming" });
		expect(parseViewerEvent('{"event":"error","message":"boom"}')).toEqual({ event: "error", message: "boom" });
		expect(parseViewerEvent('{"event":"close","release":true}')).toEqual({ event: "close", release: true });
		expect(parseViewerEvent('{"event":"close"}')).toEqual({ event: "close", release: false });
		expect(parseViewerEvent('{"event":"closed","reason":"window"}')).toEqual({ event: "closed", reason: "window" });
	});

	test("anything else is not a protocol line", () => {
		for (const line of ["", "not json", "[]", "null", '{"event":"nope"}', '{"t":"ready"}']) {
			expect(parseViewerEvent(line)).toBeUndefined();
		}
	});
});

describe("launchViewer", () => {
	test("spawns the binary alone, writes the first line verbatim and collects what it prints", async () => {
		const { ctx: c, viewer } = setup();
		const launched = launchViewer(c, { binary: "/bin/viewer", firstLine: FIRST, detach: false });
		expect(launched.detached).toBe(false);
		expect(viewer.spawns).toEqual([{ cmd: ["/bin/viewer"], env: c.env, detached: false }]);
		expect(viewer.stdin).toEqual([JSON.parse(FIRST)]);
		viewer.say({ event: "ready" });
		viewer.say({ event: "close", release: true });
		viewer.exit(0);
		if (launched.detached) throw new Error("expected an attached viewer");
		expect(await launched.exited).toBe(0);
		expect(launched.isOpen()).toBe(false);
		expect(launched.events).toEqual([{ event: "ready" }, { event: "close", release: true }]);
		expect(closeChoice(launched.events)).toBe("shutdown");
	});

	test("a binary that cannot be started is an error, not a throw", () => {
		const { ctx: c } = setup();
		c.spawn = () => {
			throw new Error("ENOENT: posix_spawn '/v'");
		};
		expect(launchViewerResult(c, { binary: "/v", firstLine: FIRST, detach: false })).toEqual({
			success: false,
			error: "the viewer could not open: ENOENT: posix_spawn '/v'",
		});
	});

	test("a later line goes to the same stdin", async () => {
		const { ctx: c, viewer } = setup();
		const launched = launchViewer(c, { binary: "v", firstLine: FIRST, detach: false });
		if (launched.detached) throw new Error("expected an attached viewer");
		expect(launched.isOpen()).toBe(true);
		launched.writeLine('{"next":1}');
		expect(viewer.stdin[1]).toEqual({ next: 1 });
		viewer.exit(0);
		await launched.exited;
	});

	test("env replaces ctx.env when given", () => {
		const { ctx: c, viewer } = setup();
		launchViewer(c, { binary: "v", firstLine: FIRST, detach: false, env: { ONLY: "1" } });
		expect(viewer.spawns[0]?.env).toEqual({ ONLY: "1" });
	});

	test("detach: one line, stdin closed, the process released", () => {
		const { ctx: c, viewer } = setup();
		const launched = launchViewer(c, { binary: "v", firstLine: FIRST, detach: true });
		expect(launched).toEqual({ detached: true, pid: 4242, events: [] });
		expect(viewer.spawns[0]?.detached).toBe(true);
		expect(viewer.stdin).toHaveLength(1);
		expect(viewer.stdinClosed()).toBe(true);
		expect(viewer.released()).toBe(true);
	});

	test("an abort closes stdin, then kills a viewer that ignores it after the grace period", async () => {
		const graces: number[] = [];
		const { ctx: c, viewer } = setup(async (ms) => {
			graces.push(ms);
		});
		const abort = new AbortController();
		const launched = launchViewer(c, { binary: "v", firstLine: FIRST, detach: false, signal: abort.signal });
		if (launched.detached) throw new Error("expected an attached viewer");
		abort.abort();
		expect(viewer.stdinClosed()).toBe(true);
		expect(await launched.exited).toBe(137);
		expect(viewer.killed()).toBe(true);
		expect(graces).toEqual([CLOSE_GRACE_MS]);
	});

	test("a viewer that exits within the grace period is not killed", async () => {
		const { ctx: c, viewer } = setup();
		const abort = new AbortController();
		const launched = launchViewer(c, { binary: "v", firstLine: FIRST, detach: false, signal: abort.signal });
		if (launched.detached) throw new Error("expected an attached viewer");
		abort.abort();
		viewer.exit(0);
		expect(await launched.exited).toBe(0);
		await Bun.sleep(1);
		expect(viewer.killed()).toBe(false);
	});

	test("an already-aborted signal closes at once", async () => {
		const { ctx: c, viewer } = setup(async () => undefined);
		const abort = new AbortController();
		abort.abort();
		const launched = launchViewer(c, { binary: "v", firstLine: FIRST, detach: false, signal: abort.signal });
		if (launched.detached) throw new Error("expected an attached viewer");
		expect(viewer.stdinClosed()).toBe(true);
		expect(await launched.exited).toBe(137);
	});
});

describe("bunSpawnViewer", () => {
	test("exited resolves only after the last stdout line, even one written just before a fast exit", async () => {
		for (let i = 0; i < 20; i++) {
			const proc = bunSpawnViewer(
				["sh", "-c", 'printf \'{"event":"ready"}\\n{"event":"closed","reason":"window"}\''],
				process.env,
				{ detached: false }
			);
			const lines: string[] = [];
			proc.onLine((line) => lines.push(line));
			expect(await proc.exited).toBe(0);
			expect(lines).toEqual(['{"event":"ready"}', '{"event":"closed","reason":"window"}']);
		}
	});
});
