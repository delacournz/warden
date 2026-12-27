/**
 * The warden a relayed runner runs in `relay-channels.test.ts`: the real CLI (so `__host-serve`'s allowlist, the lease
 * rules and `__host-recv` are the real ones), with only the device side of `__driver-serve` and `__device-stream`
 * faked. `__host-serve` re-runs this file for the served command. `WARDEN_TEST_EVENTS` names a file each fake appends
 * what happened to, one line each.
 */
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type NativeLogDeps, realNativeFs } from "@delacour/warden-e2e/devtools/native-log";
import { el, fakeDriver, snapshotOf } from "@delacour/warden-e2e/driver/driver.testing";
import { ok } from "@delacour/warden-types/result";
import { main } from "../cli";
import { COMMANDS } from "../commands/registry";
import { defaultContext, STDERR, STDOUT } from "../context";
import type { PublisherProcess } from "../stream/relay";

/** ticks the fake publisher sends, and the gap between them: 2 s of stream */
export const TICKS = 100;
export const TICK_MS = 20;

/**
 * How long the fake publisher takes to exit, and the fake driver to close, once asked, as the real ones do. A dropped laptop gets the host's process
 * group two SIGTERMs in a row (the drop, then `__host-serve` having exited); the second lands inside this.
 */
const STOP_MS = 300;

const event = (line: string) => {
	const file = process.env.WARDEN_TEST_EVENTS;
	if (file !== undefined) appendFileSync(file, `${line}\n`);
};

const driver = () =>
	fakeDriver({
		screens: [snapshotOf([el("button", { id: "go" })], { platform: "ios" })],
		platform: "ios",
		id: "SIM-1",
	});

/** The clipboard text the fake driver never finishes writing within a test. */
export const STUCK_TEXT = "stuck";

/** A driver that takes {@link STOP_MS} to close and says when it has; writing {@link STUCK_TEXT} takes 15 s. */
function servedDriver() {
	const served = driver();
	const close = served.close.bind(served);
	const clipboard = served.clipboard.bind(served);
	served.clipboard = async (text) => {
		if (text === STUCK_TEXT) {
			event("op stuck");
			await Bun.sleep(15_000);
		}
		return clipboard(text);
	};
	served.close = async () => {
		await Bun.sleep(STOP_MS);
		event("driver closed");
		await close();
	};
	return served;
}

/** Bytes the fake device's log and its one crash report hold: each over the cap, so the reply is as large as it gets. */
export const HOST_LOG_BYTES = 3_000_000;

/** A device log and a crash report of SIM-1, as `simctl` and the reports directory would give them. */
function fakeNativeLog(): NativeLogDeps {
	const reportsDir = join(process.env.WARDEN_HOME ?? "", "reports");
	mkdirSync(reportsDir, { recursive: true });
	const line = `${"x".repeat(99)}\n`;
	writeFileSync(
		join(reportsDir, "Demo-1.ips"),
		`{"coalitionName":"com.apple.CoreSimulator.SimDevice.SIM-1"}\n${line.repeat(HOST_LOG_BYTES / 100)}`
	);
	return {
		exec: async (cmd) => {
			const joined = cmd.join(" ");
			if (joined.includes("get_app_container")) return { exitCode: 0, stdout: "/data/Demo.app\n", stderr: "" };
			if (cmd[0] === "plutil") return { exitCode: 0, stdout: "Demo\n", stderr: "" };
			return { exitCode: 0, stdout: line.repeat(HOST_LOG_BYTES / 100), stderr: "" };
		},
		adb: "adb",
		fs: realNativeFs(),
		reportsDir,
	};
}

/** Prints {@link TICKS} numbered lines, echoes each stdin line back inside one, and runs until its stdin ends. */
function fakePublisher(): PublisherProcess {
	const encoder = new TextEncoder();
	let controller!: ReadableStreamDefaultController<Uint8Array>;
	const stdout = new ReadableStream<Uint8Array>({
		start: (c) => {
			controller = c;
		},
	});
	const send = (message: object) => controller.enqueue(encoder.encode(`${JSON.stringify(message)}\n`));
	let seq = 0;
	const timer = setInterval(() => {
		send({ t: "tick", seq: seq++ });
		if (seq === TICKS) clearInterval(timer);
	}, TICK_MS);
	let resolve!: (code: number) => void;
	const exited = new Promise<number>((r) => {
		resolve = r;
	});
	let ended = false;
	const end = (code: number) => {
		if (ended) return;
		ended = true;
		clearInterval(timer);
		setTimeout(() => {
			controller.close();
			resolve(code);
		}, STOP_MS);
	};
	return {
		stdin: {
			write: (chunk) => {
				const text = typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk);
				send({ t: "echo", line: text.trim() });
			},
			end: () => end(0),
		},
		stdout,
		exited,
		kill: () => end(143),
	};
}

const fakes: Record<string, () => Promise<(typeof COMMANDS)[number]["load"]>> = {
	"__driver-serve": async () => {
		const { createDriverServeCommand } = await import("../commands/driver-serve");
		return async () =>
			createDriverServeCommand({ openDriver: async () => ok(servedDriver()), nativeLog: fakeNativeLog() });
	},
	"__device-stream": async () => {
		const { createDeviceStreamCommand } = await import("../commands/device-stream");
		return async () =>
			createDeviceStreamCommand({
				openDriver: async () => ok(driver()),
				openStream: async () =>
					ok({
						service: {
							start: async () => ok({ path: "/nonexistent/au.sock", width: 390, height: 844 }),
							keyframe: async () => ok({}),
							stats: async () => ok({}),
							stop: async () => {
								event("stream stopped");
								return ok({ stopped: true });
							},
						},
						close: async () => undefined,
					}),
				locatePublisher: () => ok({ path: "/nonexistent/warden-stream", source: "helper" }),
				spawnPublisher: () => fakePublisher(),
				config: async () => undefined,
			});
	},
};

async function run(argv: string[]): Promise<number> {
	const name = argv[0] ?? "";
	event(`pid ${name} ${process.pid}`);
	const load = await fakes[name]?.();
	const entries = load === undefined ? COMMANDS : COMMANDS.map((e) => (e.name === name ? { ...e, load } : e));
	return main(argv, defaultContext, entries);
}

if (import.meta.main) {
	run(process.argv.slice(2)).then(async (code) => {
		await Promise.all([STDOUT.drained(), STDERR.drained()]);
		process.exit(code);
	});
}
