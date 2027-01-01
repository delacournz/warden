import { describe, expect, test } from "bun:test";
import type { DriverResult, Point } from "@delacour/warden-e2e/driver/driver.types";
import { driverError } from "@delacour/warden-e2e/driver/errors";
import type { LiveTouch, TouchPointer } from "@delacour/warden-e2e/driver/live-touch";
import { liveInput, type ScreenshotLine, screenshotLines, touchScreenOf } from "./input";

type Call = string;

function target() {
	const calls: Call[] = [];
	const done = (call: Call): DriverResult<void> => {
		calls.push(call);
		return Promise.resolve({ success: true, data: undefined });
	};
	const at = (p?: Point, pointer?: TouchPointer) => (p ? `${p.x},${p.y}#${pointer ?? 0}` : "-");
	const live: LiveTouch = {
		touchDown: (p, pointer) => done(`down ${at(p, pointer)}`),
		touchMove: (p, pointer) => done(`move ${at(p, pointer)}`),
		touchUp: (p, pointer) => done(`up ${at(p, pointer)}`),
		touchCancel: () => done("cancel"),
	};
	const driver = {
		pressButton: (button: string) => done(`button ${button}`),
		openUrl: (url: string) => done(`openUrl ${url}`),
		typeText: (text: string) => done(`type ${text}`),
		key: (key: string) => done(`key ${key}`),
		location: (op: { kind: string; lat?: number; lon?: number }) => done(`location ${op.lat},${op.lon}`),
		orientation: (set?: string) => done(`orientation ${set}`),
	};
	return { calls, live, driver };
}

const portrait = { width: 390, height: 844, scale: 1, rotation: 0 as const };

describe("touchScreenOf", () => {
	test("iOS reads points as given; Android turns pixels back into points with the density", () => {
		expect(touchScreenOf("ios", { width: 390, height: 844, scale: 3 })).toEqual(portrait);
		expect(touchScreenOf("android", { width: 1080, height: 2400, scale: 2.625 })).toEqual({
			width: 1080 / 2.625,
			height: 2400 / 2.625,
			scale: 2.625,
			rotation: 0,
		});
	});
});

describe("liveInput", () => {
	test("touch frames become live touch ops in the driver's space", async () => {
		const t = target();
		const input = liveInput({ driver: t.driver, live: t.live, screen: portrait, log: () => undefined });
		await input.apply('{"type":"touch","phase":"down","x":10,"y":20}');
		await input.apply('{"type":"touch","phase":"move","x":11,"y":21}');
		await input.apply('{"type":"touch","phase":"up","x":12,"y":22}');
		expect(t.calls).toEqual(["down 10,20#0", "move 11,21#0", "up 12,22#0"]);
	});

	test("a turned screen is asked for at each press and stays the same until the finger is up", async () => {
		const t = target();
		let rotation: 0 | 90 | 180 | 270 = 90;
		const upright = { width: 400, height: 900, scale: 2 };
		const turned = () => ({ ...upright, rotation });
		const screen = turned();
		const input = liveInput({ driver: t.driver, live: t.live, screen, turned, log: () => undefined });
		await input.apply('{"type":"touch","phase":"down","x":100,"y":300}');
		rotation = 0;
		await input.apply('{"type":"touch","phase":"move","x":100,"y":310}');
		await input.apply('{"type":"touch","phase":"up","x":100,"y":310}');
		await input.apply('{"type":"touch","phase":"down","x":100,"y":300}');
		expect(t.calls).toEqual(["down 600,600#0", "move 620,600#0", "up 620,600#0", "down 200,600#0"]);
	});

	test("a finger refused because another viewer holds it stays that viewer's: no move, up or cancel from here", async () => {
		const t = target();
		const refused: string[] = [];
		const live: LiveTouch = {
			...t.live,
			touchDown: () =>
				Promise.resolve({ success: false, error: driverError("E_BAD_REQUEST", "pointer 0 is already down") }),
		};
		const input = liveInput({
			driver: t.driver,
			live,
			screen: portrait,
			log: () => undefined,
			refuse: (type) => refused.push(type),
		});
		await input.apply('{"type":"touch","phase":"down","x":10,"y":20}');
		await input.apply('{"type":"touch","phase":"move","x":11,"y":21}');
		await input.apply('{"type":"touch","phase":"up","x":12,"y":22}');
		await input.end();
		expect(t.calls).toEqual([]);
		expect(refused).toEqual(["touch"]);
	});

	test("home, url, shake, keys, typing, location and orientation are driver calls", async () => {
		const t = target();
		const refused: string[] = [];
		const input = liveInput({
			driver: t.driver,
			live: t.live,
			screen: portrait,
			log: () => undefined,
			refuse: (type, message) => refused.push(`${type}: ${message}`),
		});
		await input.apply('{"type":"goHome"}');
		await input.apply('{"type":"openUrl","url":"myapp://x"}');
		await input.apply('{"type":"shake"}');
		await input.apply('{"type":"key","key":"ENTER"}');
		await input.apply('{"type":"key","key":"BACKSPACE"}');
		await input.apply('{"type":"input","text":"hi"}');
		await input.apply('{"type":"input","text":"pasted","paste":true}');
		await input.apply('{"type":"location","latitude":-36.8,"longitude":174.7}');
		await input.apply('{"type":"orientation","orientation":"landscape"}');
		await input.apply('{"type":"orientation","orientation":"portrait"}');
		expect(t.calls).toEqual([
			"button home",
			"openUrl myapp://x",
			"button shake",
			"key Enter",
			"key Backspace",
			"type hi",
			"type pasted",
			"location -36.8,174.7",
			"orientation landscapeLeft",
			"orientation portrait",
		]);
		expect(refused).toEqual([]);
	});

	test("what the driver can't do is refused back to the viewer, never silently dropped, and never echoes text", async () => {
		const t = target();
		const refused: Array<[string, string]> = [];
		const logs: string[] = [];
		const input = liveInput({
			driver: t.driver,
			live: t.live,
			screen: portrait,
			log: (l) => logs.push(l),
			refuse: (type, message) => refused.push([type, message]),
		});
		await input.apply('{"type":"input","text":"secret","clearFirst":true}');
		await input.apply('{"type":"key","key":"F13"}');
		await input.apply('{"type":"teleport"}');
		await input.apply('{"type":"touch","phase":"sideways","x":1,"y":1}');
		await input.apply("not json");
		expect(t.calls).toEqual([]);
		expect(refused.map(([type]) => type)).toEqual(["input", "key", "teleport", "invalid", "invalid"]);
		expect(JSON.stringify([refused, logs])).not.toContain("secret");
	});

	test("a failing driver call is refused with the driver's message", async () => {
		const t = target();
		const refused: string[] = [];
		const input = liveInput({
			driver: {
				...t.driver,
				pressButton: () =>
					Promise.resolve({ success: false as const, error: driverError("E_UNSUPPORTED", "no shake here") }),
			},
			live: t.live,
			screen: portrait,
			log: () => undefined,
			refuse: (type, message) => refused.push(`${type}: ${message}`),
		});
		await input.apply('{"type":"shake"}');
		expect(refused).toEqual(["shake: no shake here"]);
	});

	test("watch mode refuses every frame but moves, and sends nothing", async () => {
		const t = target();
		const refused: string[] = [];
		const input = liveInput({
			driver: t.driver,
			live: t.live,
			screen: portrait,
			log: () => undefined,
			refuse: (type) => refused.push(type),
			watch: true,
		});
		await input.apply('{"type":"touch","phase":"down","x":1,"y":1}');
		await input.apply('{"type":"touch","phase":"move","x":2,"y":2}');
		await input.apply('{"type":"goHome"}');
		expect(t.calls).toEqual([]);
		expect(refused).toEqual(["touch", "goHome"]);
	});

	test("a move or up for a finger that is not down is dropped quietly (moves ride an unordered channel)", async () => {
		const t = target();
		const logs: string[] = [];
		const input = liveInput({ driver: t.driver, live: t.live, screen: portrait, log: (l) => logs.push(l) });
		await input.apply('{"type":"touch","phase":"move","x":5,"y":5}');
		await input.apply('{"type":"touch","phase":"down","x":1,"y":1}');
		await input.apply('{"type":"touch","phase":"move","x":2,"y":2}');
		await input.apply('{"type":"touch","phase":"up","x":3,"y":3}');
		await input.apply('{"type":"touch","phase":"move","x":4,"y":4}');
		await input.apply('{"type":"touch","phase":"up","x":4,"y":4}');
		expect(t.calls).toEqual(["down 1,1#0", "move 2,2#0", "up 3,3#0"]);
		expect(logs).toEqual([]);
	});

	test("end() lifts a finger still down, and nothing when none is", async () => {
		const t = target();
		const input = liveInput({ driver: t.driver, live: t.live, screen: portrait, log: () => undefined });
		await input.end();
		await input.apply('{"type":"touch","phase":"down","x":1,"y":1}');
		await input.end();
		expect(t.calls).toEqual(["down 1,1#0", "cancel"]);
	});

	test("a driver without live touch logs once and drops touches", async () => {
		const t = target();
		const logs: string[] = [];
		const input = liveInput({ driver: t.driver, live: undefined, screen: portrait, log: (l) => logs.push(l) });
		await input.apply('{"type":"touch","phase":"down","x":1,"y":1}');
		await input.apply('{"type":"touch","phase":"up","x":1,"y":1}');
		expect(t.calls).toEqual([]);
		expect(logs.length).toBe(1);
	});

	test("a screenshot frame replies with the device's PNG as numbered base64 lines, even in watch mode", async () => {
		const t = target();
		const replies: ScreenshotLine[] = [];
		const png = new Uint8Array(40_000).map((_, i) => i % 251);
		const input = liveInput({
			driver: t.driver,
			live: t.live,
			screen: portrait,
			log: () => undefined,
			watch: true,
			screenshot: async () => ({ success: true, data: png }),
			reply: (line) => replies.push(line),
		});
		await input.apply('{"type":"screenshot","id":"s1"}');
		await Bun.sleep(0);
		expect(replies.length).toBe(2);
		expect(replies.map((r) => ("seq" in r ? [r.id, r.seq, r.last] : r))).toEqual([
			["s1", 0, false],
			["s1", 1, true],
		]);
		const data = replies.map((r) => ("data" in r ? r.data : "")).join("");
		expect(new Uint8Array(Buffer.from(data, "base64"))).toEqual(png);
		expect(t.calls).toEqual([]);
	});

	test("a slow screenshot never holds up the input after it", async () => {
		const t = target();
		const replies: ScreenshotLine[] = [];
		let finish: () => void = () => undefined;
		const input = liveInput({
			driver: t.driver,
			live: t.live,
			screen: portrait,
			log: () => undefined,
			screenshot: () =>
				new Promise((resolve) => {
					finish = () => resolve({ success: true, data: new Uint8Array([1]) });
				}),
			reply: (line) => replies.push(line),
		});
		await input.apply('{"type":"screenshot","id":"s1"}');
		await input.apply('{"type":"goHome"}');
		expect(t.calls).toEqual(["button home"]);
		expect(replies).toEqual([]);
		finish();
		await Bun.sleep(0);
		expect(replies).toEqual([{ t: "screenshot", id: "s1", seq: 0, last: true, data: "AQ==" }]);
	});

	test("a slow condition frame never holds up the input after it; condition frames stay in order", async () => {
		const t = target();
		const started: string[] = [];
		const finish: Array<() => void> = [];
		const input = liveInput({
			driver: t.driver,
			live: t.live,
			screen: portrait,
			log: () => undefined,
			conditions: {
				run: (frame) =>
					new Promise<void>((resolve) => {
						started.push(frame.id);
						finish.push(resolve);
					}),
				reject: async () => undefined,
			},
		});
		await input.apply('{"type":"conditionsQuery","id":"c1"}');
		await input.apply('{"type":"conditionsQuery","id":"c2"}');
		await input.apply('{"type":"touch","phase":"down","x":10,"y":20}');
		await input.apply('{"type":"goHome"}');
		expect(t.calls).toEqual(["down 10,20#0", "button home"]);
		expect(started).toEqual(["c1"]);
		finish[0]?.();
		await Bun.sleep(0);
		expect(started).toEqual(["c1", "c2"]);
		finish[1]?.();
	});

	test("a condition frame that throws is logged and the next one still runs", async () => {
		const t = target();
		const logs: string[] = [];
		const ran: string[] = [];
		const input = liveInput({
			driver: t.driver,
			live: t.live,
			screen: portrait,
			log: (line) => logs.push(line),
			conditions: {
				run: async (frame) => {
					ran.push(frame.id);
					if (frame.id === "c1") throw new Error("boom");
				},
				reject: async () => undefined,
			},
		});
		await input.apply('{"type":"conditionsQuery","id":"c1"}');
		await input.apply('{"type":"conditionsQuery","id":"c2"}');
		await Bun.sleep(0);
		expect(ran).toEqual(["c1", "c2"]);
		expect(logs.some((line) => line.includes("conditionsQuery") && line.includes("threw"))).toBe(true);
	});

	test("a failed screenshot replies with the error; no id or no source never reaches the driver", async () => {
		const t = target();
		const replies: ScreenshotLine[] = [];
		const refused: string[] = [];
		const failing = liveInput({
			driver: t.driver,
			live: t.live,
			screen: portrait,
			log: () => undefined,
			refuse: (type, message) => refused.push(`${type}: ${message}`),
			screenshot: async () => ({ success: false, error: driverError("E_INTERNAL", "simctl failed") }),
			reply: (line) => replies.push(line),
		});
		await failing.apply('{"type":"screenshot","id":"s2"}');
		await failing.apply('{"type":"screenshot","id":"no spaces allowed"}');
		await Bun.sleep(0);
		const sourceless = liveInput({
			driver: t.driver,
			live: t.live,
			screen: portrait,
			log: () => undefined,
			reply: (line) => replies.push(line),
		});
		await sourceless.apply('{"type":"screenshot","id":"s3"}');
		await Bun.sleep(0);
		expect(replies).toEqual([
			{ t: "screenshot", id: "s2", error: "simctl failed" },
			{ t: "screenshot", id: "s3", error: "this device can't take a screenshot here" },
		]);
		expect(refused).toEqual(["screenshot: screenshot needs a plain id"]);
	});
});

describe("screenshotLines", () => {
	test("an empty or small PNG is one last line; chunks split the base64 exactly", () => {
		expect(screenshotLines("a", new Uint8Array(0))).toEqual([
			{ t: "screenshot", id: "a", seq: 0, last: true, data: "" },
		]);
		const lines = screenshotLines("b", new Uint8Array([1, 2, 3, 4, 5, 6]), 4);
		expect(lines.map((l) => ("data" in l ? l.data : ""))).toEqual(["AQID", "BAUG"]);
		expect(lines.map((l) => ("last" in l ? l.last : undefined))).toEqual([false, true]);
	});
});
