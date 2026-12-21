import { afterEach, describe, expect, test } from "bun:test";
import { activeConditions } from "@delacour/warden-core/conditions/conditions";
import type { OwnedProcess } from "@delacour/warden-core/conditions/conditions.types";
import { fakeDriver, snapshotOf } from "@delacour/warden-e2e/driver/driver.testing";
import { ok } from "@delacour/warden-types/result";
import type { ConditionsDeps, ConditionsPort } from "../agent-ui/conditions-types";
import type { UiDevice } from "../agent-ui/device";
import { writeState } from "../agent-ui/state";
import { type TestContext, testContext } from "../testing";
import { type ConditionsLine, createViewerConditions, parseConditionFrame } from "./conditions";
import { liveInput } from "./input";

const ctxs: TestContext[] = [];
afterEach(() => {
	for (const ctx of ctxs.splice(0)) ctx.cleanup();
});

const ME = { kind: "agent", sessionId: "me", cwd: "/" } as const;

function rig(platform: "ios" | "android" = "ios") {
	const ctx = testContext([]);
	ctxs.push(ctx);
	const lease = ctx.db.insertLease(
		{ resource: { kind: "device", platform, id: "SIM-1", name: "warden-phone" }, owner: ME, ttlMs: 60_000 },
		ctx.now()
	);
	const device: UiDevice = {
		udid: "SIM-1",
		platform,
		name: "warden-phone",
		lease,
		action: "own",
		source: "lease",
	};
	const driver = fakeDriver({ screens: [snapshotOf([], { platform })], platform, id: "SIM-1" });
	const port: ConditionsPort = Object.create(driver, { close: { value: async () => undefined } });
	const tickers: string[] = [];
	const killed: number[] = [];
	const deps = {
		open: async () => ok(port),
		spawnTicker: (config: { points: unknown[] }): { success: true; data: OwnedProcess } => {
			tickers.push(`ticker ${config.points.length}`);
			return ok({ kind: "pid", pid: 4242 });
		},
		kill: (pid: number) => void killed.push(pid),
		command: () => undefined,
		proxyPid: () => undefined,
		adb: () => "adb",
	} as unknown as Required<ConditionsDeps>;
	const lines: ConditionsLine[] = [];
	const handler = createViewerConditions({
		ctx,
		device,
		driver,
		deps,
		env: {
			timeoutMs: 1000,
			record: false,
			deps: {
				driver: async () => ({ success: false, error: { code: "failed", message: "unused" } }),
				sleep: async () => undefined,
			},
			driver: async () => ok(driver),
		},
		reply: (line) => lines.push(line),
		log: () => undefined,
	});
	const send = async (frame: object) => {
		const type = String(Reflect.get(frame, "type"));
		const parsed = parseConditionFrame(type, frame);
		if (!parsed.success) throw new Error(parsed.error.message);
		await handler.run(parsed.data);
		return lines[lines.length - 1] as ConditionsLine;
	};
	const recorded = () => activeConditions(ctx.store(), lease.id).map((r) => r.area);
	return { ctx, device, driver, handler, lines, send, recorded, tickers, killed };
}

describe("parseConditionFrame", () => {
	test("good frames parse; bad ones say why and keep the id", () => {
		expect(parseConditionFrame("conditionsQuery", { id: "q" }).success).toBe(true);
		const noId = parseConditionFrame("conditionsQuery", {});
		expect(noId.success).toBe(false);
		const cases: [object, string][] = [
			[{ id: "a", set: { area: "appearance", value: "pink" } }, "appearance is light or dark"],
			[{ id: "a", set: { area: "a11y", op: {} } }, "a11y needs at least one setting"],
			[{ id: "a", set: { area: "a11y", op: { highContrastText: "yes" } } }, "highContrastText is true or false"],
			[{ id: "a", set: { area: "a11y", op: { bold: true } } }, "a11y has no setting bold"],
			[{ id: "a", set: { area: "permissions", grants: { gps: "granted" } } }, "gps is not a permission"],
			[
				{ id: "a", set: { area: "location", op: { kind: "gpx", path: "/etc/passwd" } } },
				"a gpx file is not taken from the viewer",
			],
			[
				{ id: "a", set: { area: "location", op: { kind: "point", lat: 99, lon: 0 } } },
				"lat is -90..90 and lon is -180..180",
			],
			[{ id: "a", set: { area: "nope" } }, "area is appearance, a11y, permissions or location"],
		];
		for (const [frame, message] of cases) {
			const parsed = parseConditionFrame("condition", frame);
			expect(parsed.success).toBe(false);
			if (!parsed.success) expect(parsed.error).toEqual({ id: "a", message });
		}
	});
	test("a reset takes a bundle id only with area permissions", () => {
		expect(parseConditionFrame("conditionsReset", { id: "r", area: "permissions", bundleId: "com.a" })).toEqual({
			success: true,
			data: { type: "conditionsReset", id: "r", area: "permissions", bundleId: "com.a" },
		});
		const cases: [object, string][] = [
			[{ id: "r", area: "a11y", bundleId: "com.a" }, "bundleId goes with area permissions"],
			[{ id: "r", bundleId: "com.a" }, "bundleId goes with area permissions"],
			[{ id: "r", area: "permissions", bundleId: "../x" }, "bundleId is not a bundle id"],
		];
		for (const [frame, message] of cases) {
			expect(parseConditionFrame("conditionsReset", frame)).toEqual({ success: false, error: { id: "r", message } });
		}
	});
});

describe("viewer conditions", () => {
	test("a11y applies, records on the lease and answers one line with the id", async () => {
		const t = rig();
		const line = await t.send({
			type: "condition",
			id: "c1",
			set: { area: "a11y", op: { reduceMotion: true, textSize: "large", highContrastText: true } },
		});
		expect(line).toMatchObject({ t: "conditions", id: "c1", platform: "ios", changed: ["a11y"], skipped: [] });
		expect(line.a11y).toEqual({ textSize: "large", reduceMotion: true, highContrastText: true });
		expect(line.error).toBeUndefined();
		expect(t.recorded()).toEqual(["a11y"]);
		expect(t.lines).toHaveLength(1);
	});

	test("permissions use the frame's bundle id, else the last opened app, else E_NO_APP", async () => {
		const t = rig();
		const none = await t.send({
			type: "condition",
			id: "p0",
			set: { area: "permissions", grants: { camera: "granted" } },
		});
		expect(none.error).toEqual({ code: "E_NO_APP", message: "Open an app first (warden ui open <bundleId>)" });
		expect(t.recorded()).toEqual([]);

		const explicit = await t.send({
			type: "condition",
			id: "p1",
			set: { area: "permissions", grants: { camera: "denied" }, bundleId: "com.a" },
		});
		expect(explicit).toMatchObject({ bundleId: "com.a", permissions: { camera: "denied" }, changed: ["permissions"] });

		writeState(t.ctx, "SIM-1", { generation: 0, updatedAt: 0, app: "com.b" });
		const fallback = await t.send({
			type: "condition",
			id: "p2",
			set: { area: "permissions", grants: { photos: "granted" } },
		});
		expect(fallback).toMatchObject({ bundleId: "com.b", permissions: { photos: "granted" } });
		expect(t.driver.calls.some((c) => c.method === "permissions" && c.opts?.bundleId === "com.b")).toBe(true);
	});

	test("the line's app follows the app the agent opened last, not the one the panel last set", async () => {
		const t = rig();
		writeState(t.ctx, "SIM-1", { generation: 0, updatedAt: 0, app: "com.a" });
		await t.send({ type: "condition", id: "p1", set: { area: "permissions", grants: { camera: "denied" } } });
		writeState(t.ctx, "SIM-1", { generation: 1, updatedAt: 1, app: "com.b" });
		const query = await t.send({ type: "conditionsQuery", id: "q" });
		expect(query.bundleId).toBe("com.b");
		expect(query.permissions).toEqual({});
		expect(query.changed).toEqual(["permissions"]);
	});
	test("a permissions reset with a bundle id resets only that app's grants", async () => {
		const t = rig();
		await t.send({
			type: "condition",
			id: "1",
			set: { area: "permissions", grants: { camera: "denied" }, bundleId: "com.a" },
		});
		await t.send({
			type: "condition",
			id: "2",
			set: { area: "permissions", grants: { photos: "granted" }, bundleId: "com.b" },
		});
		const reset = await t.send({ type: "conditionsReset", id: "r", area: "permissions", bundleId: "com.a" });
		expect(reset).toMatchObject({ bundleId: "com.a", permissions: {}, changed: ["permissions"] });
		writeState(t.ctx, "SIM-1", { generation: 0, updatedAt: 0, app: "com.b" });
		const query = await t.send({ type: "conditionsQuery", id: "q" });
		expect(query.permissions).toEqual({ photos: "granted" });
	});

	test("appearance is recorded with its first previous value and reset puts that back", async () => {
		const t = rig();
		const before = (await t.send({ type: "conditionsQuery", id: "q0" })).appearance;
		const set = await t.send({
			type: "condition",
			id: "ap",
			set: { area: "appearance", value: before === "dark" ? "light" : "dark" },
		});
		expect(set.appearance).not.toBe(before);
		expect(set.changed).toEqual(["appearance"]);
		const other = before === "dark" ? "light" : "dark";
		await t.send({ type: "condition", id: "ap2", set: { area: "appearance", value: before ?? "light" } });
		expect(activeConditions(t.ctx.store(), t.device.lease.id)[0]?.value).toEqual({
			value: before ?? "light",
			previous: before ?? "light",
		});
		await t.send({ type: "condition", id: "ap3", set: { area: "appearance", value: other } });
		expect(activeConditions(t.ctx.store(), t.device.lease.id)[0]?.value).toEqual({
			value: other,
			previous: before ?? "light",
		});
		const reset = await t.send({ type: "conditionsReset", id: "r" });
		expect(reset.appearance).toBe(before);
		expect(reset.changed).toEqual([]);
		expect(t.recorded()).toEqual([]);
	});

	test("location point records; route on android starts a ticker the lease owns; clear stops it", async () => {
		const t = rig("android");
		const point = await t.send({
			type: "condition",
			id: "l1",
			set: { area: "location", op: { kind: "point", lat: 1, lon: 2 } },
		});
		expect(point.location).toEqual({ kind: "point", lat: 1, lon: 2 });
		const route = await t.send({
			type: "condition",
			id: "l2",
			set: {
				area: "location",
				op: {
					kind: "route",
					points: [
						{ lat: 1, lon: 2 },
						{ lat: 1.1, lon: 2.1 },
					],
					speedMps: 5,
					loop: true,
				},
			},
		});
		expect(route.location).toEqual({ kind: "route", points: 2 });
		expect(t.tickers).toEqual(["ticker 2"]);
		expect(activeConditions(t.ctx.store(), t.device.lease.id)[0]?.owned).toEqual([{ kind: "pid", pid: 4242 }]);
		const cleared = await t.send({ type: "conditionsReset", id: "l3", area: "location" });
		expect(cleared.location).toBeUndefined();
		expect(cleared.changed).toEqual([]);
		expect(t.recorded()).toEqual([]);
	});

	test("query changes nothing; reset undoes every viewer area; reset with an area undoes only it", async () => {
		const t = rig();
		await t.send({ type: "condition", id: "1", set: { area: "a11y", op: { reduceMotion: true } } });
		await t.send({ type: "condition", id: "2", set: { area: "location", op: { kind: "scenario", name: "freeway" } } });
		const callsBefore = t.driver.calls.length;
		const query = await t.send({ type: "conditionsQuery", id: "q" });
		expect(query.changed).toEqual(["a11y", "location"]);
		expect(t.driver.calls.slice(callsBefore).every((c) => c.method === "appearance")).toBe(true);

		const one = await t.send({ type: "conditionsReset", id: "r1", area: "a11y" });
		expect(one.changed).toEqual(["location"]);
		const all = await t.send({ type: "conditionsReset", id: "r2" });
		expect(all.changed).toEqual([]);
		expect(t.recorded()).toEqual([]);
		expect(t.lines.map((l) => l.id)).toEqual(["1", "2", "q", "r1", "r2"]);
	});

	test("a driver failure is the line's error, state stays current", async () => {
		const t = rig();
		t.driver.permissions = async () => ({
			success: false,
			error: { code: "E_UNSUPPORTED", message: "nope", retryable: false },
		});
		const line = await t.send({
			type: "condition",
			id: "f",
			set: { area: "permissions", grants: { camera: "granted" }, bundleId: "com.a" },
		});
		expect(line.error?.message).toContain("nope");
		expect(line.changed).toEqual([]);
	});

	test("reject answers a bad frame's id with E_BAD_FRAME", async () => {
		const t = rig();
		await t.handler.reject("x", "area is appearance, a11y, permissions or location");
		expect(t.lines[0]).toMatchObject({ id: "x", error: { code: "E_BAD_FRAME" } });
	});
});

/** Condition frames answer off the input chain: wait (bounded) until `done` holds. */
async function until(done: () => boolean): Promise<void> {
	for (let i = 0; i < 200 && !done(); i++) await Bun.sleep(1);
}

describe("liveInput with conditions", () => {
	const base = {
		driver: {} as never,
		live: undefined,
		screen: { width: 1, height: 1, scale: 1, rotation: 0 as const },
	};

	test("answers through the handler; a bad frame with an id gets an error line, without one an input-error", async () => {
		const t = rig();
		const refused: string[] = [];
		const input = liveInput({
			...base,
			log: () => undefined,
			conditions: t.handler,
			refuse: (type, m) => refused.push(`${type}: ${m}`),
		});
		await input.apply('{"type":"conditionsQuery","id":"a"}');
		await input.apply('{"type":"condition","id":"b","set":{"area":"x"}}');
		await input.apply('{"type":"conditionsQuery"}');
		await until(() => t.lines.length === 2);
		expect(t.lines.map((l) => [l.id, l.error?.code])).toEqual([
			["a", undefined],
			["b", "E_BAD_FRAME"],
		]);
		expect(refused).toEqual(["conditionsQuery: conditionsQuery needs an id"]);
	});

	test("watch mode refuses condition frames; no handler refuses too", async () => {
		const t = rig();
		const refused: string[] = [];
		const watching = liveInput({
			...base,
			log: () => undefined,
			conditions: t.handler,
			watch: true,
			refuse: (type) => refused.push(type),
		});
		await watching.apply('{"type":"conditionsQuery","id":"a"}');
		const bare = liveInput({ ...base, log: () => undefined, refuse: (type, m) => refused.push(`${type}: ${m}`) });
		await bare.apply('{"type":"conditionsQuery","id":"a"}');
		expect(t.lines).toEqual([]);
		expect(refused).toEqual(["conditionsQuery", "conditionsQuery: conditions are not available on this device"]);
	});
});
