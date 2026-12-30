import { describe, expect, test } from "bun:test";
import { hostOwnerFromRelay, type InventoryDevice, type Lease, type Owner } from "@delacour/warden-core/types";
import { STAT_DEVICES_MAX } from "./relay-protocol";
import { modelOf, osOf, statDevices } from "./stat-devices";

const NOW = 10 * 60_000;
const member = hostOwnerFromRelay({ machineId: "m1", user: "user-a", org: "org-1" });
const agent: Owner = { kind: "agent", sessionId: "s1", cwd: "/x" };

const sim = (id: string, over: Partial<InventoryDevice> = {}): InventoryDevice => ({
	platform: "ios",
	id,
	name: `name-${id}`,
	state: "booted",
	wardenCreated: true,
	profile: "iphone-17",
	runtime: "iOS-26-5",
	...over,
});

const lease = (id: string, owner: Owner, over: Partial<Lease> = {}): Lease => ({
	id: `l-${id}`,
	resource: { kind: "device", platform: "ios", id, name: id },
	owner,
	acquiredAt: NOW - 1000,
	heartbeatAt: NOW,
	ttlMs: 60_000,
	...over,
});

const list = (devices: InventoryDevice[], leases: Lease[] = []) => statDevices(devices, leases, NOW, () => true);

describe("modelOf", () => {
	test.each([
		["ios", "iphone-17-pro", "iphone-17-pro"],
		["ios", "ipad-pro-13-inch-m4", "ipad-pro-13-inch-m4"],
		["ios", "iphone-17+bio", "iphone-17"],
		["ios", "ipad-pro-11-inch-3rd-generation", "ipad-pro-11-inch-3rd-generation"],
		["ios", "acme-client", null],
		["ios", "iphone-acme-corp", null],
		["android", "pixel-9-pro-xl", "pixel-9-pro-xl"],
		["android", "pixel-8a-api-35", "pixel-8a"],
		["android", "medium-phone-api-36-0", "medium-phone"],
		["android", "pixel-10+bio", "pixel-10"],
		["android", "pixel-9+cam", "pixel-9"],
		["android", "pixel-9+bio+cam", "pixel-9"],
		["android", "acme-client-pixel", null],
		["android", "pixel-9-acme", null],
		["android", undefined, null],
	] as const)("%s %s → %s", (platform, profile, expected) => {
		expect(modelOf({ platform, ...(profile === undefined ? {} : { profile }) })).toBe(expected);
	});
});

test("osOf reads both platforms' runtimes and nothing else", () => {
	expect(osOf("iOS-26-5")).toBe("26.5");
	expect(osOf("android-35")).toBe("35");
	expect(osOf("custom")).toBeNull();
	expect(osOf(undefined)).toBeNull();
});

describe("statDevices", () => {
	test("running simulators and emulators only: no phone, nothing shut down", () => {
		const phone = sim("P", {
			platform: "android",
			physical: { platform: "android", transport: "usb", adbState: "device" },
		});
		expect(list([sim("a"), sim("b", { state: "shutdown" }), sim("c", { state: "booting" }), phone])).toEqual([
			{ platform: "ios", model: "iphone-17", os: "26.5", state: "booted", held: null },
			{ platform: "ios", model: "iphone-17", os: "26.5", state: "booting", held: null },
		]);
	});

	test("says what kind of session holds each, longest held first, free ones last", () => {
		const devices = ["free", "a", "b", "c", "d", "e"].map((id) => sim(id));
		const at = (acquiredAt: number) => ({ acquiredAt });
		const leases = [
			lease("a", member, at(5)),
			lease("b", { kind: "host", machineId: "m2", user: "u" }, at(4)),
			lease("c", agent, at(3)),
			lease("d", { kind: "user", pid: 1, cwd: "/x" }, at(2)),
			lease("e", { kind: "ci", runId: "r" }, at(1)),
		];
		expect(list(devices, leases).map((d) => d.held)).toEqual([
			{ by: "ci", since: 1 },
			{ by: "user", since: 2 },
			{ by: "agent", since: 3 },
			{ by: "ssh", since: 4 },
			{ by: "member", since: 5 },
			null,
		]);
	});

	test("names a member by user id, only when it is one, and nobody else", () => {
		const id = "0b8f7c1e-3d52-4c8a-9f10-2a6b7c8d9e0f";
		const relay = (user: string) => hostOwnerFromRelay({ machineId: "m1", user, org: "org-1" });
		const held = (owner: Owner) => list([sim("a")], [lease("a", owner)])[0]?.held;
		expect(held(relay(id))).toEqual({ by: "member", since: NOW - 1000, user: id });
		expect(held(relay("ana@example.com"))).toEqual({ by: "member", since: NOW - 1000 });
		expect(held({ kind: "host", machineId: "m2", user: id })).toEqual({ by: "ssh", since: NOW - 1000 });
	});

	test("an ended lease and this machine's own gc hold nothing", () => {
		const ended = lease("a", member, { heartbeatAt: NOW - 10 * 60_000 });
		const gc = lease("b", agent, { label: "gc-shutdown" });
		expect(list([sim("a"), sim("b")], [ended, gc]).map((d) => d.held)).toEqual([null, null]);
	});

	test("is cut to the most the relay takes, held ones kept", () => {
		const devices = Array.from({ length: STAT_DEVICES_MAX + 5 }, (_, i) => sim(`d${i}`));
		const rows = list(devices, [lease(`d${STAT_DEVICES_MAX + 4}`, member)]);
		expect(rows).toHaveLength(STAT_DEVICES_MAX);
		expect(rows[0]?.held?.by).toBe("member");
	});
});
