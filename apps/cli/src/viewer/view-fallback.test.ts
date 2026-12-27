import { afterEach, describe, expect, test } from "bun:test";
import { putHost } from "@delacour/warden-core/hosts/registry";
import { createViewCommand } from "../commands/view";
import { LINUX_UNAVAILABLE } from "../stream/publisher";
import { type TestContext, testContext } from "../testing";
import { fakeViewer } from "./launch.testing";
import { runWardenSession, type SpawnStream } from "./warden-session";

/** `warden view` on a Linux host: whatever is wrong with the publisher, screenshots, one line, the lease kept. */

const ctxs: TestContext[] = [];
afterEach(() => {
	for (const ctx of ctxs.splice(0)) ctx.cleanup();
});

type Publisher = "absent" | "exits" | "silent";

function fakeStream(mode: Publisher, say: (answer: () => void) => void): SpawnStream {
	return () => {
		let listener: (line: string) => void = () => undefined;
		let exit: (code: number) => void = () => undefined;
		const exited = new Promise<number>((resolve) => {
			exit = resolve;
		});
		const line = (message: object) => listener(JSON.stringify(message));
		setTimeout(() => {
			if (mode === "absent") {
				line({ t: "error", code: "UNSUPPORTED", message: LINUX_UNAVAILABLE });
				exit(2);
				return;
			}
			if (mode === "exits") {
				exit(1);
				return;
			}
			say(() => line({ t: "state", state: "connected" }));
		}, 10);
		return {
			writeLine: () => undefined,
			closeStdin: () => exit(0),
			onLine: (next) => {
				listener = next;
			},
			stderrTail: () => "",
			exited,
			kill: () => exit(143),
		};
	};
}

async function view(mode: Publisher) {
	const viewer = fakeViewer();
	const ctx = testContext(["--keep"], { spawn: viewer.spawn, sleep: () => Promise.resolve() });
	ctxs.push(ctx);
	ctx.env.WARDEN_SESSION_ID = "me";
	putHost(ctx.db, { name: "tux", ssh: { hostname: "tux.tail" }, addedAt: 1 });
	const lease = ctx.db.insertLease(
		{
			resource: {
				kind: "host-device",
				host: "tux",
				remoteLeaseId: "R1",
				platform: "android",
				id: "emulator-5554",
				name: "Pixel 8",
			},
			owner: { kind: "agent", sessionId: "me", cwd: ctx.cwd },
			ttlMs: 60_000,
		},
		ctx.now()
	);
	const released: string[] = [];
	let pages = 0;
	const command = createViewCommand({
		config: async () => undefined,
		release: async (_ctx, held) => {
			released.push(held.id);
			return "";
		},
		page: async () => {
			pages++;
			return 0;
		},
		live: {
			ensure: async () => ({ success: true, data: { path: "/viewer", fresh: false } }),
			self: () => ["warden"],
			run: (context, input) =>
				runWardenSession(context, {
					...input,
					firstFrameTimeoutMs: 40,
					spawnStream: fakeStream(mode, (connect) => {
						viewer.say({ event: "signal", data: { t: "answer", sdp: "a" } });
						connect();
					}),
				}),
		},
	});
	const code = await command.run(ctx);
	const lines = ctx.stderr.filter((line) => line.includes("showing screenshots instead"));
	return { code, pages, released, lines, held: ctx.db.getLease(lease.id) !== undefined };
}

describe("warden view: a Linux host falls back to screenshots and keeps the lease", () => {
	test.each<[Publisher, RegExp]>([
		["absent", /live video is not available on a Linux host yet; showing screenshots instead$/],
		["exits", /ended before it connected \(exit 1\) \(tried: .*\); showing screenshots instead$/],
		["silent", /no video from tux in 0\.04 s \(tried: .*\); showing screenshots instead$/],
	])("the publisher is %s", async (mode, line) => {
		const r = await view(mode);
		expect(r).toMatchObject({ code: 0, pages: 1, released: [], held: true });
		expect(r.lines).toHaveLength(1);
		expect(r.lines[0]).toMatch(line);
	});
});
