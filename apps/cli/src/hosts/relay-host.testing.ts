/**
 * The warden a relayed runner runs in `relay-channels.test.ts`: the real CLI (so `__host-serve`'s allowlist, the lease
 * rules and `__host-recv` are the real ones), with only the device side of `__driver-serve` and `__device-stream`
 * faked. `__host-serve` re-runs this file for the served command. `WARDEN_TEST_EVENTS` names a file each fake appends
 * what happened to, one line each.
 */
import { appendFileSync } from "node:fs";
import { el, fakeDriver, snapshotOf } from "@delacour/warden-e2e/driver/driver.testing";
import { ok } from "@delacour/warden-types/result";
import { main } from "../cli";
import { COMMANDS } from "../commands/registry";
import { defaultContext, STDERR, STDOUT } from "../context";
import type { PublisherProcess } from "../stream/relay";

/** ticks the fake publisher sends, and the gap between them: 2 s of stream */
export const TICKS = 100;
export const TICK_MS = 20;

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
		controller.close();
		resolve(code);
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
		return async () => createDriverServeCommand({ openDriver: async () => ok(driver()) });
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
