import { describe, expect, test } from "bun:test";
import { el, snapshotOf } from "../driver.testing";
import {
	alertButtonsDataSchema,
	createLineSplitter,
	elementAtPointDataSchema,
	encodeRequest,
	frontmostDataSchema,
	healthDataSchema,
	launchDataSchema,
	MAX_LINE_BYTES,
	mapWireError,
	orientationDataSchema,
	parseLine,
	protocolVersion,
	rebindDataSchema,
	settleDataSchema,
	snapshotDataSchema,
	terminateDataSchema,
} from "./simd-protocol";

const bytes = (text: string) => new TextEncoder().encode(text);

describe("parseLine", () => {
	test("ready, log and fatal events", () => {
		const ready = parseLine(
			JSON.stringify({
				event: "ready",
				protocol: protocolVersion,
				version: "1",
				udid: "U",
				hid: { transport: "indigo" },
				ax: { default: "axbridge", bridge: "available" },
				screen: { width: 390, height: 844, scale: 3 },
			})
		);
		expect(ready.success && ready.message.kind === "event" && ready.message.event.event).toBe("ready");
		const log = parseLine('{"event":"log","level":"warn","message":"fell back","op":"snapshot","id":"4"}');
		expect(log.success && log.message.kind === "event" && log.message.event).toMatchObject({ level: "warn", id: "4" });
		const fatal = parseLine('{"event":"fatal","error":{"code":"E_NOT_BOOTED","message":"sim is shut down"}}');
		expect(fatal.success && fatal.message.kind === "event" && fatal.message.event.event).toBe("fatal");
	});

	test("ok and error responses", () => {
		const ok = parseLine('{"id":"1","ok":true,"data":{"a":1}}');
		expect(ok.success && ok.message.kind === "response" && ok.message.response).toEqual({
			id: "1",
			ok: true,
			data: { a: 1 },
		});
		const bad = parseLine('{"id":"2","ok":false,"error":{"code":"E_HID","message":"x","retryable":true}}');
		expect(bad.success && bad.message.kind === "response" && bad.message.response.ok).toBe(false);
	});

	test("garbage is rejected with a reason", () => {
		expect(parseLine("not json")).toEqual({ success: false, reason: "not JSON" });
		expect(parseLine('{"event":"nope"}').success).toBe(false);
		expect(parseLine('{"id":1}').success).toBe(false);
		expect(parseLine('"string"').success).toBe(false);
	});
});

describe("createLineSplitter", () => {
	test("splits lines, keeps partial tails, drops blanks and CR", () => {
		const splitter = createLineSplitter();
		expect(splitter.push(bytes('{"a":1}\n{"b"'))).toEqual(['{"a":1}']);
		expect(splitter.push(bytes(":2}\r\n\n\n"))).toEqual(['{"b":2}']);
		expect(splitter.rest()).toBe("");
		expect(splitter.push(bytes("tail"))).toEqual([]);
		expect(splitter.rest()).toBe("tail");
	});

	test("a UTF-8 sequence split across chunks survives", () => {
		const splitter = createLineSplitter();
		const all = bytes("é\n");
		expect(splitter.push(all.slice(0, 1))).toEqual([]);
		expect(splitter.push(all.slice(1))).toEqual(["é"]);
	});

	test("past the line cap it reports an error and drops the line instead of growing", () => {
		const errors: Error[] = [];
		const splitter = createLineSplitter({ maxLineBytes: 8, onOverflow: (e) => errors.push(e) });
		expect(splitter.push(bytes("12345"))).toEqual([]);
		expect(splitter.push(bytes("6789"))).toEqual([]);
		expect(errors).toHaveLength(1);
		expect(splitter.overflowed()).toBe(true);
		expect(splitter.rest()).toBe("");
		expect(splitter.push(bytes("more-of-the-same-line"))).toEqual([]);
		expect(splitter.rest()).toBe("");
		expect(splitter.push(bytes("tail\nok\n"))).toEqual(["ok"]);
		expect(errors).toHaveLength(1);
	});

	test("a complete line over the cap in one chunk is dropped and reported", () => {
		const errors: Error[] = [];
		const splitter = createLineSplitter({ maxLineBytes: 4, onOverflow: (e) => errors.push(e) });
		expect(splitter.push(bytes("toolong\nok\n"))).toEqual(["ok"]);
		expect(errors).toHaveLength(1);
	});

	test("unbounded by default: a line past MAX_LINE_BYTES is kept unless a cap is asked for", () => {
		const big = "x".repeat(MAX_LINE_BYTES + 1);
		const splitter = createLineSplitter();
		expect(splitter.push(bytes(`${big}\nok\n`))).toEqual([big, "ok"]);
		expect(splitter.overflowed()).toBe(false);
	});

	test("MAX_LINE_BYTES is 8 MiB, and a cap counts UTF-8 bytes", () => {
		expect(MAX_LINE_BYTES).toBe(8 * 1024 * 1024);
		const errors: Error[] = [];
		const splitter = createLineSplitter({ maxLineBytes: 4, onOverflow: (e) => errors.push(e) });
		expect(splitter.push(bytes("éé\n"))).toEqual(["éé"]);
		expect(splitter.push(bytes("ééé\n"))).toEqual([]);
		expect(errors).toHaveLength(1);
	});

	test("many lines in one chunk", () => {
		expect(createLineSplitter().push(bytes("a\nb\nc\n"))).toEqual(["a", "b", "c"]);
	});
});

describe("mapWireError", () => {
	test("known codes pass through with the wire retryable flag", () => {
		expect(mapWireError({ code: "E_HID", message: "boom", retryable: true })).toMatchObject({
			code: "E_HID",
			retryable: true,
		});
		expect(mapWireError({ code: "E_TIMEOUT", message: "slow" }).retryable).toBe(true);
	});

	test("E_UNKNOWN_UDID is E_UNKNOWN_DEVICE", () => {
		expect(mapWireError({ code: "E_UNKNOWN_UDID", message: "no such sim" }).code).toBe("E_UNKNOWN_DEVICE");
	});

	test("unknown codes become E_INTERNAL and keep the original", () => {
		const error = mapWireError({ code: "E_WEIRD", message: "?", detail: { a: 1 } });
		expect(error.code).toBe("E_INTERNAL");
		expect(error.detail).toEqual({ wireCode: "E_WEIRD", wireDetail: { a: 1 } });
	});

	test("a locked phone and a refused request keep their codes (the runner host's fatal events)", () => {
		expect(mapWireError({ code: "E_DEVICE_LOCKED", message: "Unlock the phone" }).code).toBe("E_DEVICE_LOCKED");
		expect(mapWireError({ code: "E_REFUSED", message: "not warden's" }).code).toBe("E_REFUSED");
	});

	test("detail is kept for E_UNSUPPORTED_TEXT", () => {
		expect(mapWireError({ code: "E_UNSUPPORTED_TEXT", message: "é", detail: { rest: "é" } }).detail).toEqual({
			rest: "é",
		});
	});
});

describe("data schemas", () => {
	test("orientation data keeps whether the screen settled after a rotation", () => {
		const parsed = orientationDataSchema.parse({ orientation: "landscapeLeft", source: "device", settled: true });
		expect(parsed.settled).toBe(true);
		expect(orientationDataSchema.parse({ orientation: "portrait" }).settled).toBeUndefined();
	});

	test("snapshot data accepts a normalized element tree", () => {
		const snap = snapshotOf([el("window", { children: [el("button", { id: "go", label: "Go" })] })]);
		const parsed = snapshotDataSchema.safeParse({
			backend: "axbridge",
			screen: snap.screen,
			truncated: false,
			elements: JSON.parse(JSON.stringify(snap.elements)),
			ms: 31,
		});
		expect(parsed.success).toBe(true);
		expect(parsed.success && parsed.data.elements[0]?.children?.[0]?.identifier).toBe("go");
	});

	test("snapshot data rejects an unknown role", () => {
		const snap = snapshotOf([el("button")]);
		const elements = JSON.parse(JSON.stringify(snap.elements));
		elements[0].role = "frobnicator";
		expect(
			snapshotDataSchema.safeParse({ backend: "ax", screen: snap.screen, truncated: false, elements, ms: 1 }).success
		).toBe(false);
	});

	test("elementAtPoint may be null; settle and health shapes", () => {
		expect(elementAtPointDataSchema.safeParse(null).success).toBe(true);
		expect(settleDataSchema.safeParse({ quiet: true, waitedMs: 12 }).success).toBe(true);
		expect(settleDataSchema.safeParse({ quiet: "yes" }).success).toBe(false);
		expect(settleDataSchema.parse({ quiet: true, waitedMs: 5, via: "stream", frontmostPid: 9 })).toMatchObject({
			via: "stream",
			frontmostPid: 9,
		});
		expect(
			settleDataSchema.parse({ quiet: false, waitedMs: 5, via: "snapshot", reason: "frontmost_mismatch" })
		).toMatchObject({
			via: "snapshot",
			reason: "frontmost_mismatch",
		});
	});

	test("rebind data: bound with its pid and restarts, or unbound with a reason", () => {
		expect(rebindDataSchema.parse({ bound: true, waitedMs: 700, pid: 4242, restarts: 0 })).toMatchObject({
			bound: true,
			pid: 4242,
		});
		expect(rebindDataSchema.parse({ bound: false, waitedMs: 3000, reason: "timeout" })).toMatchObject({
			bound: false,
			reason: "timeout",
		});
		expect(rebindDataSchema.parse({ bound: true, waitedMs: 1500, recycled: true })).toMatchObject({ recycled: true });
		expect(rebindDataSchema.safeParse({ waitedMs: 5 }).success).toBe(false);
		expect(rebindDataSchema.safeParse(null).success).toBe(false);
	});

	test("a settle via this client does not know is read as no via, not as a protocol error", () => {
		const parsed = settleDataSchema.safeParse({ quiet: true, waitedMs: 5, via: "a-future-mode" });
		expect(parsed.success).toBe(true);
		expect(parsed.success && parsed.data.via).toBeUndefined();
		expect(
			healthDataSchema.safeParse({
				version: "1",
				udid: "U",
				hid: { transport: "dtuhid" },
				ax: { default: "axbridge", bridge: "available" },
				screen: { width: 1, height: 2, scale: 3 },
				extra: "kept",
			}).success
		).toBe(true);
	});

	test("frontmost: the verdict with the pids it compared, extra keys allowed", () => {
		expect(frontmostDataSchema.parse({ frontmost: true, pid: 12, frontmostPid: 12 })).toEqual({
			frontmost: true,
			pid: 12,
			frontmostPid: 12,
		});
		expect(frontmostDataSchema.parse({ frontmost: false, extra: 1 }).frontmost).toBe(false);
		expect(frontmostDataSchema.safeParse({ pid: 1 }).success).toBe(false);
	});

	test("launch: the pid of the started app, extra keys allowed, null is not an answer", () => {
		expect(launchDataSchema.parse({ pid: 4242, extra: 1 })).toMatchObject({ pid: 4242 });
		expect(launchDataSchema.safeParse({}).success).toBe(false);
		expect(launchDataSchema.safeParse(null).success).toBe(false);
	});

	test("terminate: whether anything was running", () => {
		expect(terminateDataSchema.parse({ terminated: false })).toEqual({ terminated: false });
		expect(terminateDataSchema.safeParse({}).success).toBe(false);
	});

	test("alertButtons: null, an alert, and a modal with no readable buttons yet", () => {
		expect(alertButtonsDataSchema.parse(null)).toBeNull();
		expect(alertButtonsDataSchema.parse({ title: "Open in “app”?", buttons: [] })).toEqual({
			title: "Open in “app”?",
			buttons: [],
		});
	});

	test("health reports a degraded bridge with the last read failure", () => {
		const parsed = healthDataSchema.safeParse({
			version: "1",
			udid: "U",
			hid: { transport: "dtuhid" },
			ax: {
				default: "axbridge",
				bridge: "degraded",
				lastError: { message: "pid 7 did not respond", agoMs: 2000 },
			},
			screen: { width: 1, height: 2, scale: 3 },
		});
		expect(parsed.success).toBe(true);
		if (parsed.success) expect(parsed.data.ax.lastError?.agoMs).toBe(2000);
	});
});

test("encodeRequest is one JSON line", () => {
	expect(encodeRequest({ id: "1", op: "tap", x: 1, y: 2 })).toBe('{"id":"1","op":"tap","x":1,"y":2}\n');
});
