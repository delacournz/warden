import { describe, expect, test } from "bun:test";
import {
	deviceResourceOf,
	type HostOwner,
	hostOwnerFromRelay,
	type InventoryDevice,
	isPhysicalIosId,
	isPhysicalReady,
	physicalNotReadyReason,
	resourceKey,
	sameOwner,
	sameRelayOwner,
} from "./types";

const base: InventoryDevice = {
	platform: "android",
	id: "R5CT",
	name: "Pixel 8",
	state: "booted",
	wardenCreated: false,
};

describe("deviceResourceOf", () => {
	test("a virtual device has no physical field", () => {
		expect(deviceResourceOf(base)).toEqual({ kind: "device", platform: "android", id: "R5CT", name: "Pixel 8" });
	});

	test("keeps physical transport and hwSerial for an android phone", () => {
		const phone: InventoryDevice = {
			...base,
			physical: { platform: "android", transport: "wifi", adbState: "device", hwSerial: "HW1" },
		};
		expect(deviceResourceOf(phone)).toEqual({
			kind: "device",
			platform: "android",
			id: "R5CT",
			name: "Pixel 8",
			physical: { transport: "wifi", hwSerial: "HW1" },
		});
	});

	test("an iOS device keeps its transport; the resource key is unchanged by physical", () => {
		const phone: InventoryDevice = {
			platform: "ios",
			id: "00008140-001234567890001C",
			name: "iPhone",
			state: "booted",
			wardenCreated: false,
			physical: {
				platform: "ios",
				transport: "wired",
				deviceType: "iPhone",
				osVersion: "27.2",
				developerMode: true,
				ddi: true,
			},
		};
		const resource = deviceResourceOf(phone);
		expect(resource.physical).toEqual({ transport: "wired" });
		expect(resourceKey(resource)).toBe("device:ios:00008140-001234567890001C");
	});
});

describe("isPhysicalIosId", () => {
	test("hardware UDIDs yes, simulator UUIDs and adb serials no", () => {
		expect(isPhysicalIosId("00008140-001234567890001C")).toBe(true);
		expect(isPhysicalIosId("a".repeat(40))).toBe(true);
		expect(isPhysicalIosId("5F1E9C37-2B7A-4C1D-9E0A-123456789ABC")).toBe(false);
		expect(isPhysicalIosId("emulator-5554")).toBe(false);
		expect(isPhysicalIosId("R5CT")).toBe(false);
	});
});

describe("isPhysicalReady", () => {
	test("android needs adb state device; ios needs booted", () => {
		const android = (adbState: string): InventoryDevice => ({
			...base,
			physical: { platform: "android", transport: "usb", adbState },
		});
		expect(isPhysicalReady(android("device"))).toBe(true);
		expect(isPhysicalReady(android("unauthorized"))).toBe(false);
		expect(isPhysicalReady(base)).toBe(false);
	});
});

describe("physicalNotReadyReason", () => {
	const ios = (
		physical: Partial<Extract<NonNullable<InventoryDevice["physical"]>, { platform: "ios" }>>
	): InventoryDevice => ({
		...base,
		platform: "ios",
		state: "shutdown",
		physical: {
			platform: "ios",
			transport: "localNetwork",
			deviceType: "iPad",
			osVersion: "18.0",
			developerMode: true,
			ddi: true,
			...physical,
		},
	});

	test("an unreachable iOS device is not ready and says offline", () => {
		const d = ios({ unreachable: "not connected" });
		expect(isPhysicalReady({ ...d, state: "booted" })).toBe(false);
		expect(physicalNotReadyReason(d)).toBe("offline: not connected");
	});

	test("names the fix per cause", () => {
		expect(physicalNotReadyReason(ios({ developerMode: false }))).toContain("developer mode off");
		expect(physicalNotReadyReason(ios({ pairingState: "unpaired" }))).toContain("unpaired");
		const android = (adbState: string): InventoryDevice => ({
			...base,
			physical: { platform: "android", transport: "usb", adbState },
		});
		expect(physicalNotReadyReason(android("unauthorized"))).toContain("USB debugging");
		expect(physicalNotReadyReason(android("offline"))).toContain("offline");
		expect(physicalNotReadyReason(android("device"))).toBeUndefined();
	});
});

describe("host owner identity", () => {
	const ssh: HostOwner = { kind: "host", machineId: "m1", user: "alice" };
	const relay: HostOwner = { kind: "host", machineId: "m1", user: "alice", org: "o1" };
	const cases: [string, HostOwner, HostOwner, boolean][] = [
		["same machine, user", ssh, { ...ssh }, true],
		["same machine, user and org", relay, { ...relay }, true],
		["same machineId, different user", ssh, { ...ssh, user: "bob" }, false],
		["same user, different machineId", ssh, { ...ssh, machineId: "m2" }, false],
		["same user and machine, different org", relay, { ...relay, org: "o2" }, false],
		["relay owner vs ssh-grant owner, same machine id and user", relay, ssh, false],
		["ssh-grant owner vs relay owner (either order)", ssh, relay, false],
	];
	for (const [name, a, b, same] of cases) {
		test(`sameOwner: ${name} → ${same}`, () => {
			expect(sameOwner(a, b)).toBe(same);
			expect(sameOwner(b, a)).toBe(same);
		});
	}
	test("a host owner is never an agent, user or ci owner", () => {
		expect(sameOwner(ssh, { kind: "agent", sessionId: "m1", cwd: "/" })).toBe(false);
		expect(sameOwner(ssh, { kind: "ci", runId: "m1" })).toBe(false);
	});
	test("hostOwnerFromRelay keeps every field the relay supplied, and invents none", () => {
		expect(hostOwnerFromRelay({ machineId: "m1", user: "alice", org: "o1" })).toEqual(relay);
		const old = hostOwnerFromRelay({ machineId: "m1", user: "alice" });
		expect(old).toEqual(ssh);
		expect("org" in old).toBe(false);
	});
	test("sameRelayOwner compares a stored owner with the relay's identity", () => {
		expect(sameRelayOwner(relay, { machineId: "m1", user: "alice", org: "o1" })).toBe(true);
		expect(sameRelayOwner(relay, { machineId: "m1", user: "bob", org: "o1" })).toBe(false);
		expect(sameRelayOwner(relay, { machineId: "m1", user: "alice", org: "o2" })).toBe(false);
		expect(sameRelayOwner(relay, { machineId: "m1", user: "alice" })).toBe(false);
		expect(sameRelayOwner({ kind: "agent", sessionId: "m1", cwd: "/" }, { machineId: "m1", user: "alice" })).toBe(
			false
		);
	});
});
