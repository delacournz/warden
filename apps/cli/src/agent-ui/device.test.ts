import { afterEach, describe, expect, test } from "bun:test";
import { CLAIM_ERRORS } from "@delacour/warden-core/claim-errors";
import { recordCondition } from "@delacour/warden-core/conditions/conditions";
import type { Exec } from "@delacour/warden-core/exec";
import { PHONE_PROBE_SCRIPT } from "@delacour/warden-core/providers/android";
import { ADB_DEVICES_STATES, EMULATOR_PROPS, PHONE_PROPS } from "@delacour/warden-core/providers/android.fixtures";
import { Store } from "@delacour/warden-core/store";
import type { HostDeviceResource, Owner, RemoteDeviceResource } from "@delacour/warden-core/types";
import { pickDevice } from "../commands/app";
import { leaseAliveBeat } from "../hosts/view-run";
import { OWNER_ENV } from "../simctl.testing";
import { fakeExec, type TestContext, testContext } from "../testing";
import { claimError, resolveUiDevice } from "./device";
import { UI_ERROR_EXIT } from "./output";

let ctx: TestContext | undefined;
afterEach(() => ctx?.cleanup());

function setup(): TestContext {
	ctx = testContext([]);
	ctx.env = { ...ctx.env, ...OWNER_ENV };
	return ctx;
}

describe("resolveUiDevice platform from the id", () => {
	test("an id that is no device says simulator, emulator or physical device", async () => {
		const result = await resolveUiDevice(setup(), { udid: "chromium-cdp-9222" });
		expect(result.success).toBe(false);
		if (!result.success) expect(result.error.message).toContain("is not a simulator, emulator or physical device");
	});

	test("a physical iOS UDID is ios, so an unleased one asks for a lease rather than failing on its shape", async () => {
		const result = await resolveUiDevice(setup(), { udid: "00008140-001234567890001C" });
		expect(result.success).toBe(false);
		if (!result.success) expect(result.error.message).toContain("is not leased");
	});

	test("a lease on a physical device gives its platform and is reused", async () => {
		const c = setup();
		const lease = c.db.insertLease(
			{
				resource: { kind: "device", platform: "android", id: "R5CT", name: "Pixel", physical: { transport: "usb" } },
				owner: { kind: "agent", sessionId: "me", cwd: "/" },
				ttlMs: 60_000,
			},
			c.now()
		);
		const result = await resolveUiDevice(c, { serial: "R5CT" });
		expect(result.success && result.data.lease.id).toBe(lease.id);
		expect(result.success && result.data.platform).toBe("android");
	});
});

describe("a lease from before the machine restarted is not a held device", () => {
	const owner: Owner = { kind: "agent", sessionId: "me", cwd: "/" };
	const device = (id: string) => ({
		resource: { kind: "device", platform: "ios", id, name: id } as const,
		owner,
		ttlMs: 60_000,
	});

	function withOld(): TestContext {
		const c = setup();
		new Store(c.db.db, () => "bootsession:before").insertLease(device("OLD"), c.now());
		return c;
	}

	test("warden ui: nothing leased, or the one leased since", async () => {
		const c = withOld();
		const none = await resolveUiDevice(c, {});
		expect(!none.success && none.error.code).toBe("no_device_leased");
		const lease = c.db.insertLease(device("0A1B2C3D-4E5F-6A7B-8C9D-0E1F2A3B4C5D"), c.now());
		const found = await resolveUiDevice(c, {});
		expect(found.success && found.data.lease.id).toBe(lease.id);
	});

	test("warden app: not picked, and refused by id", () => {
		const c = withOld();
		const flags = { noInstall: false };
		const none = pickDevice(c, owner, "ios", flags);
		expect(none.success ? "" : none.error).toContain("you hold no ios device lease");
		const id = c.db.listLeases()[0]?.id ?? "";
		const byId = pickDevice(c, owner, "ios", { ...flags, lease: id });
		expect(byId.success ? "" : byId.error).toBe(`lease ${id} ended when this machine restarted: claim again`);
	});

	test("warden view: ends", () => {
		const c = withOld();
		const lease = c.db.listLeases()[0];
		if (lease?.resource.kind !== "device") throw new Error("no lease");
		expect(leaseAliveBeat(c, { ...lease, resource: lease.resource })).toBe(false);
	});
});

describe("resolveUiDevice on Android phones", () => {
	const PHONE = "R5CT1234ABC";
	const probe = (serial: string) => `adb -s ${serial} shell ${PHONE_PROBE_SCRIPT}`;

	function phoneSetup(calls: string[][] = []): TestContext {
		ctx = testContext([], {
			exec: fakeExec(
				[
					["adb devices -l", { stdout: ADB_DEVICES_STATES }],
					[probe(PHONE), { stdout: PHONE_PROPS }],
					[probe("localhost:5555"), { stdout: EMULATOR_PROPS }],
					["adb -s R5CT1234ABC shell getprop sys.boot_completed", { stdout: "1\n" }],
				],
				calls
			),
		});
		ctx.env = { ...ctx.env, ...OWNER_ENV };
		return ctx;
	}

	test("--claim on a phone stamps physical on the new lease", async () => {
		const result = await resolveUiDevice(phoneSetup(), { serial: PHONE, claim: true });
		expect(result.success).toBe(true);
		const lease = ctx?.db.listLeases()[0];
		expect(lease?.resource).toMatchObject({
			kind: "device",
			id: PHONE,
			physical: { transport: "usb", hwSerial: PHONE },
		});
	});

	test("a qemu network emulator is not stamped physical", async () => {
		const result = await resolveUiDevice(phoneSetup(), { serial: "localhost:5555", claim: true });
		expect(result.success).toBe(true);
		const resource = ctx?.db.listLeases()[0]?.resource;
		expect(resource?.kind === "device" && resource.physical).toBeUndefined();
	});

	test("an emulator serial never asks adb what it is", async () => {
		const calls: string[][] = [];
		const result = await resolveUiDevice(phoneSetup(calls), { serial: "emulator-5554", claim: true });
		expect(result.success).toBe(true);
		expect(calls).toEqual([]);
	});

	test("unauthorized phone: device_unauthorized (exit 2), the lease is kept", async () => {
		const result = await resolveUiDevice(phoneSetup(), { serial: "0123456789ABCDEF", claim: true });
		expect(!result.success && result.error.code).toBe("device_unauthorized");
		expect(!result.success && result.error.message).toContain("USB debugging");
		expect(ctx?.db.listLeases()).toHaveLength(1);
	});

	test("offline phone: device_offline", async () => {
		const result = await resolveUiDevice(phoneSetup(), { serial: "ZY22OFFLINE", claim: true });
		expect(!result.success && result.error.code).toBe("device_offline");
		expect(ctx?.db.listLeases()).toHaveLength(1);
	});

	test("--claim --physical with no device named claims a connected phone", async () => {
		const c = phoneSetup();
		c.env = { ...c.env, WARDEN_PHYSICAL_IDS: PHONE };
		const result = await resolveUiDevice(c, { claim: true, physical: true, platform: "android" });
		expect(result.success && result.data.udid).toBe(PHONE);
		const resource = ctx?.db.listLeases()[0]?.resource;
		expect(resource?.kind === "device" && resource.physical?.transport).toBe("usb");
	});

	test("--claim --physical with several ready phones is ambiguous_device with the candidates, and leases nothing", async () => {
		const result = await resolveUiDevice(phoneSetup(), { claim: true, physical: true, platform: "android" });
		expect(!result.success && result.error.code).toBe("ambiguous_device");
		if (result.success) return;
		expect(result.error.hint).toContain("WARDEN_PHYSICAL_IDS");
		const candidates = result.error.details?.candidates as Array<{ id: string }>;
		expect(candidates.map((c) => c.id)).toContain(PHONE);
		expect(candidates.length).toBeGreaterThan(1);
		expect(ctx?.db.listLeases()).toEqual([]);
	});
});

const UDID = "0A1B2C3D-4E5F-6A7B-8C9D-0E1F2A3B4C5D";
const other: Owner = { kind: "agent", sessionId: "other", cwd: "/" };

describe("resolveUiDevice --claim: leftover conditions", () => {
	test("taking over a stale lease undoes the conditions it left behind", async () => {
		const calls: string[][] = [];
		const exec: Exec = async (cmd) => {
			calls.push([...cmd]);
			return { exitCode: 0, stdout: "", stderr: "" };
		};
		ctx = testContext([], { exec, env: { WARDEN_HOME: "", WARDEN_SESSION_ID: "me" } });
		ctx.env.WARDEN_HOME = ctx.cwd;
		const stale = ctx.db.insertLease(
			{ resource: { kind: "device", platform: "ios", id: UDID, name: "sim" }, owner: other, ttlMs: 1 },
			0
		);
		recordCondition(ctx.db, stale.id, "battery", { level: 5, charging: false, cosmetic: true }, 1);
		const device = await resolveUiDevice(ctx, { udid: UDID, claim: true }, { exclusive: false, pidAlive: () => false });
		expect(device.success && device.data.action).toBe("reclaimed");
		expect(calls).toContainEqual(["xcrun", "simctl", "status_bar", UDID, "clear"]);
		expect(ctx.db.db.query("SELECT COUNT(*) AS n FROM orphan_conditions").get()).toEqual({ n: 0 });
	});

	test("a plain lease-less call with nothing orphaned runs no resets", async () => {
		const calls: string[][] = [];
		ctx = testContext([], {
			exec: async (cmd) => {
				calls.push([...cmd]);
				return { exitCode: 0, stdout: "", stderr: "" };
			},
			env: { WARDEN_SESSION_ID: "me" },
		});
		await resolveUiDevice(ctx, { udid: UDID, claim: true }, { exclusive: false, pidAlive: () => false });
		expect(calls).toEqual([]);
	});
});

describe("claimError", () => {
	test("a coded claim error keeps its code, hint and exit code", () => {
		const error = claimError("NO_CAPACITY[memory-pressure]: memory pressure warn");
		expect(error).toEqual({
			code: "NO_CAPACITY",
			message: "memory pressure warn",
			hint: CLAIM_ERRORS.NO_CAPACITY.hint,
			details: { capacityReason: "memory-pressure" },
		});
	});

	test("every claim code exits as the claim table says", () => {
		for (const [code, entry] of Object.entries(CLAIM_ERRORS)) {
			const exit: number = UI_ERROR_EXIT[code as keyof typeof CLAIM_ERRORS];
			expect(exit).toBe(entry.exit);
		}
	});

	test("an uncoded failure is failed", () => {
		expect(claimError("simctl exploded").code).toBe("failed");
	});
});

/** A hosted or host device's id is a UUID like a simulator udid, but no simulator on this Mac has it. */
describe("resolveUiDevice --claim on a device that is on another machine", () => {
	const ELSEWHERE = "7B1E6C2A-9D4F-4E0B-8A55-3C2F1D0E9B77";
	const SIMCTL = JSON.stringify({ devices: {} });
	const mine: Owner = { kind: "agent", sessionId: OWNER_ENV.WARDEN_SESSION_ID ?? "", cwd: "/" };
	const theirs: Owner = { kind: "agent", sessionId: "other", cwd: "/" };

	function elsewhere(resource: HostDeviceResource | RemoteDeviceResource, owner: Owner) {
		ctx = testContext([], { exec: fakeExec([["xcrun simctl list -j devices", { stdout: SIMCTL }]]) });
		ctx.env = { ...ctx.env, ...OWNER_ENV };
		const lease = ctx.db.insertLease({ resource, owner, ttlMs: 60_000 }, ctx.now());
		return { c: ctx, lease };
	}

	const hosted: RemoteDeviceResource = { kind: "remote-device", platform: "ios", id: ELSEWHERE, name: "iPhone 17" };
	const onHost: HostDeviceResource = {
		kind: "host-device",
		host: "mac",
		remoteLeaseId: "R1",
		platform: "ios",
		id: ELSEWHERE,
		name: "iPhone 17",
	};

	test("the caller's hosted lease: refused naming it, no lease made here", async () => {
		const { c, lease } = elsewhere(hosted, mine);
		for (const flags of [{ udid: ELSEWHERE }, { serial: ELSEWHERE }]) {
			const r = await resolveUiDevice(c, { ...flags, claim: true });
			expect(r.success).toBe(false);
			if (r.success) return;
			expect(r.error.message).toContain("is not a device on this Mac");
			expect(r.error.message).toContain(lease.id);
		}
		expect(c.db.listLeases().map((l) => l.resource.kind)).toEqual(["remote-device"]);
	});

	test("another owner's hosted lease is device_foreign: no lease made here", async () => {
		const { c } = elsewhere(hosted, theirs);
		const r = await resolveUiDevice(c, { udid: ELSEWHERE, claim: true });
		expect(!r.success && r.error.code).toBe("device_foreign");
		expect(!r.success && r.error.message).toContain("is not a device on this Mac");
		expect(c.db.listLeases().map((l) => l.resource.kind)).toEqual(["remote-device"]);
	});

	test("the caller's host lease is the device: no local lease beside it", async () => {
		const { c, lease } = elsewhere(onHost, mine);
		const r = await resolveUiDevice(c, { udid: ELSEWHERE, claim: true });
		expect(r.success && r.data.lease.id).toBe(lease.id);
		expect(c.db.listLeases().map((l) => l.resource.kind)).toEqual(["host-device"]);
	});

	test("another owner's host lease is device_foreign: no local lease", async () => {
		const { c } = elsewhere(onHost, theirs);
		const r = await resolveUiDevice(c, { udid: ELSEWHERE, claim: true });
		expect(!r.success && r.error.code).toBe("device_foreign");
		expect(c.db.listLeases().map((l) => l.resource.kind)).toEqual(["host-device"]);
	});
});
