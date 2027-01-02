import { describe, expect, test } from "bun:test";
import { createDecoderCheck, type DecoderApi, type DecoderView } from "./decoder-check.ts";

const MISSING = { ready: false, command: "sudo apt-get install -y gstreamer1.0-libav", automatic: true };
const READY = { ready: true, command: null, automatic: false };

function rig(states: Array<typeof MISSING | typeof READY>, install: () => Promise<void> = async () => undefined) {
	const asked: boolean[] = [];
	const seen: DecoderView[] = [];
	const api: DecoderApi = {
		state: async (retry) => {
			asked.push(retry);
			return states.shift() ?? READY;
		},
		install,
	};
	return { asked, seen, check: createDecoderCheck((view) => seen.push(view), api) };
}

describe("createDecoderCheck", () => {
	test("says nothing on a system that can decode", async () => {
		const { seen, asked, check } = rig([READY]);
		await check.look();
		expect(asked).toEqual([false]);
		expect(seen).toEqual([{ t: "ready" }]);
	});

	test("installs, then tries the video again", async () => {
		const { seen, asked, check } = rig([MISSING, READY]);
		await check.look();
		await check.install();
		const base = { t: "missing", command: MISSING.command, automatic: true, problem: null } as const;
		expect(seen).toEqual([{ ...base, busy: null }, { ...base, busy: "installing" }, { t: "ready" }]);
		expect(asked).toEqual([false, true]);
	});

	test("a failed or cancelled install says why and can be tried again", async () => {
		const { seen, asked, check } = rig([MISSING], () => Promise.reject(new Error("it was cancelled")));
		await check.look();
		await check.install();
		expect(seen.at(-1)).toMatchObject({
			t: "missing",
			busy: null,
			problem: "Not installed: it was cancelled. Try the command in a terminal.",
		});
		expect(asked).toEqual([false]);
	});

	test("checking again with still no decoder says so", async () => {
		const { seen, check } = rig([MISSING, MISSING]);
		await check.look();
		await check.check();
		expect(seen.at(-1)).toMatchObject({ t: "missing", busy: null, problem: "Still no H.264 decoder found." });
	});

	test("one thing at a time: a second click while installing does nothing", async () => {
		let installs = 0;
		let finish: () => void = () => undefined;
		const { check } = rig([MISSING, READY], () => {
			installs++;
			return new Promise((resolve) => {
				finish = resolve;
			});
		});
		await check.look();
		const first = check.install();
		await check.install();
		finish();
		await first;
		expect(installs).toBe(1);
	});
});
