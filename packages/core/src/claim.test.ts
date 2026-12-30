import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type AsyncResult, err, ok } from "@delacour/warden-types/result";
import {
	type AdmissionView,
	CLAIM_ABORTED,
	type ClaimInput,
	claimDevices,
	PENDING_PREFIX,
	QUARANTINE_TTL_MS,
	WARM_QUARANTINE_PREFIX,
} from "./claim";
import { parseClaimError } from "./claim-errors";
import { recordCondition } from "./conditions/conditions";
import type { Exec, ExecResult } from "./exec";
import type { MemoryPressure } from "./host";
import { createIosProvider } from "./providers/ios";
import { simctlDevicesJson } from "./providers/ios.fixture";
import type { BootReady, DeviceProvider } from "./providers/provider.types";
import { PRIORITY } from "./queue";
import { openStore, ownerKey as ownerKeyOf, Store } from "./store";
import { type DeviceRequest, type InventoryDevice, type Owner, resourceKey } from "./types";
import { saveWarmSet } from "./warm-pool";

let dir: string;
let store: Store;
const NOW = 1_000_000;
const owner: Owner = { kind: "agent", sessionId: "s1", cwd: "/w" };
const other: Owner = { kind: "agent", sessionId: "s2", cwd: "/x" };

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "warden-claim-"));
	store = new Store(openStore(join(dir, "warden.db")).db, () => "bootsession:now");
});

afterEach(() => {
	store.close();
	rmSync(dir, { recursive: true, force: true });
});

function sim(id: string, overrides: Partial<InventoryDevice> = {}): InventoryDevice {
	return {
		platform: "ios",
		id,
		name: `warden-iphone-17-${id}`,
		state: "shutdown",
		wardenCreated: false,
		runtime: "iOS-26-5",
		...overrides,
	};
}

type FakeProvider = DeviceProvider & { devices: InventoryDevice[]; calls: string[] };

function fakeProvider(devices: InventoryDevice[], failures: { boot?: string; create?: string } = {}): FakeProvider {
	const calls: string[] = [];
	let created = 0;
	const p: FakeProvider = {
		platform: "ios",
		devices,
		calls,
		inventory: async () => ok(p.devices.map((d) => ({ ...d }))),
		async create(name, profile, runtime): AsyncResult<InventoryDevice> {
			calls.push(`create ${name} ${profile} ${runtime ?? "-"}`);
			if (failures.create) return err(failures.create);
			created++;
			const device: InventoryDevice = {
				platform: "ios",
				id: `NEW${created}`,
				name,
				state: "shutdown",
				wardenCreated: true,
				profile,
				runtime: "iOS-26-5",
			};
			p.devices.push(device);
			store.recordDevice({ platform: "ios", id: device.id, name, profile }, NOW);
			return ok(device);
		},
		async boot(id) {
			calls.push(`boot ${id}`);
			if (failures.boot === id) return err(`boot ${id} failed`);
			const d = p.devices.find((x) => x.id === id);
			if (d) d.state = "booted";
			return ok(undefined);
		},
		async waitReady(id) {
			calls.push(`ready ${id}`);
			return ok(undefined);
		},
		async shutdown(id) {
			calls.push(`shutdown ${id}`);
			return ok(undefined);
		},
	};
	return p;
}

function request(overrides: Partial<DeviceRequest> = {}): DeviceRequest {
	return { platform: "ios", profile: "iphone-17", count: 1, max: 2, ...overrides };
}

function input(provider: DeviceProvider, overrides: Partial<ClaimInput> = {}): ClaimInput {
	return {
		store,
		provider,
		owner,
		request: request(),
		ttlMs: 60_000,
		now: () => NOW,
		pidAlive: () => false,
		waitMs: 0,
		sleep: async () => {},
		...overrides,
	};
}

describe("claimDevices", () => {
	test("reuses a booted free warden device without booting", async () => {
		const provider = fakeProvider([sim("1", { state: "booted" })]);
		const result = await claimDevices(input(provider, { label: "e2e" }));
		expect(result.success).toBe(true);
		if (!result.success) return;
		expect(result.data.claimed).toHaveLength(1);
		const [c] = result.data.claimed;
		expect(c?.action).toBe("reuse");
		expect(c?.device.id).toBe("1");
		expect(c?.lease.label).toBe("e2e");
		expect(provider.calls).toEqual(["ready 1"]);
		expect(store.listLeases().map((l) => l.id)).toEqual([c?.lease.id ?? ""]);
		expect(store.listLeases()[0]?.bootedByOwner).toBeUndefined();
	});

	test("boots a shutdown warden device", async () => {
		const provider = fakeProvider([sim("1")]);
		const result = await claimDevices(input(provider));
		expect(result.success && result.data.claimed[0]?.action).toBe("boot");
		expect(provider.calls).toEqual(["boot 1", "ready 1"]);
		expect(result.success && result.data.claimed[0]?.device.state).toBe("booted");
		expect(store.listLeases()[0]?.bootedByOwner).toBe(true);
		expect(result.success && result.data.claimed[0]?.lease.bootedByOwner).toBe(true);
	});

	test("says what it is doing while a device boots: booting, then waiting until it is ready", async () => {
		const provider = fakeProvider([sim("1")]);
		const logs: string[] = [];
		await claimDevices(input(provider, { log: (l) => logs.push(l) }));
		expect(logs).toEqual(["warden-iphone-17-1 (1): booting", "warden-iphone-17-1 (1): waiting until it is ready"]);
	});

	test("says it is creating a device before the create, then boots it", async () => {
		const provider = fakeProvider([]);
		const logs: string[] = [];
		await claimDevices(input(provider, { log: (l) => logs.push(l) }));
		expect(logs[0]).toBe("creating warden-iphone-17-1 (iphone-17)");
		expect(logs).toContain("warden-iphone-17-1 (NEW1): booting");
	});

	test("a warm booted device is claimed without a progress line", async () => {
		const provider = fakeProvider([sim("1", { state: "booted" })]);
		provider.verifyWarm = async () => ok(undefined);
		const logs: string[] = [];
		await claimDevices(input(provider, { log: (l) => logs.push(l) }));
		expect(logs).toEqual([]);
	});

	test("boots every claimed device at once, not one by one", async () => {
		const provider = fakeProvider([sim("1"), sim("2"), sim("3")]);
		let inFlight = 0;
		let peak = 0;
		const boot = provider.boot;
		provider.boot = async (id) => {
			inFlight++;
			peak = Math.max(peak, inFlight);
			await Bun.sleep(5);
			inFlight--;
			return boot(id);
		};
		const result = await claimDevices(input(provider, { request: request({ count: 3, max: 3 }) }));
		expect(result.success).toBe(true);
		expect(peak).toBe(3);
	});

	test("creates when pool has room; lease is on the real udid, not the placeholder", async () => {
		const provider = fakeProvider([]);
		const result = await claimDevices(input(provider, { request: request({ runtime: "latest" }) }));
		expect(result.success).toBe(true);
		if (!result.success) return;
		expect(result.data.claimed[0]?.action).toBe("create");
		expect(provider.calls).toEqual(["create warden-iphone-17-1 iphone-17 latest", "boot NEW1", "ready NEW1"]);
		const leases = store.listLeases();
		expect(leases).toHaveLength(1);
		expect(leases[0]?.resource).toEqual({ kind: "device", platform: "ios", id: "NEW1", name: "warden-iphone-17-1" });
		expect(leases[0]?.bootedByOwner).toBe(true);
	});

	test("never hands out a device leased by someone else", async () => {
		const provider = fakeProvider([sim("1", { state: "booted" }), sim("2", { state: "booted" })]);
		const first = await claimDevices(input(provider, { owner: other }));
		const second = await claimDevices(input(provider));
		expect(first.success && second.success).toBe(true);
		if (!first.success || !second.success) return;
		expect(first.data.claimed[0]?.device.id).not.toBe(second.data.claimed[0]?.device.id);
	});

	test("foreign devices are skipped unless adopt", async () => {
		const foreign = sim("F", { name: "iPhone 17", profile: "iphone-17", state: "booted" });
		const provider = fakeProvider([foreign]);
		const noAdopt = await claimDevices(input(provider, { request: request({ max: 0 }) }));
		expect(noAdopt.success).toBe(false);
		const adopt = await claimDevices(input(provider, { request: request({ max: 0, adopt: true }) }));
		expect(adopt.success && adopt.data.claimed[0]?.device.id).toBe("F");
	});

	test("pool full + no wait → clear err", async () => {
		const provider = fakeProvider([sim("1", { state: "booted" }), sim("2", { state: "booted" })]);
		await claimDevices(input(provider, { owner: other, request: request({ count: 2 }) }));
		const result = await claimDevices(input(provider));
		expect(result.success).toBe(false);
		if (!result.success) {
			expect(result.error).toBe("NO_DEVICE: all 2 warden-iphone-17 devices leased; max 2 — use --wait or --max");
			expect(parseClaimError(result.error)?.exit).toBe(5);
		}
	});

	test("waits (polling) until a lease is released", async () => {
		const provider = fakeProvider([sim("1", { state: "booted" })]);
		const held = await claimDevices(input(provider, { owner: other, request: request({ max: 1 }) }));
		expect(held.success).toBe(true);
		let clock = NOW;
		const sleeps: number[] = [];
		const result = await claimDevices(
			input(provider, {
				request: request({ max: 1 }),
				now: () => clock,
				waitMs: 10_000,
				pollMs: 1_000,
				sleep: async (ms) => {
					sleeps.push(ms);
					clock += ms;
					if (sleeps.length === 3 && held.success) store.deleteLeases(held.data.claimed.map((c) => c.lease.id));
				},
			})
		);
		expect(result.success).toBe(true);
		expect(sleeps).toEqual([1_000, 1_000, 1_000]);
	});

	test("wait gives up after waitMs", async () => {
		const provider = fakeProvider([sim("1", { state: "booted" })]);
		await claimDevices(input(provider, { owner: other, request: request({ max: 1 }) }));
		let clock = NOW;
		const result = await claimDevices(
			input(provider, {
				request: request({ max: 1 }),
				now: () => clock,
				waitMs: 3_000,
				pollMs: 1_000,
				sleep: async (ms) => {
					clock += ms;
				},
			})
		);
		expect(result.success).toBe(false);
		expect(clock).toBe(NOW + 3_000);
	});

	test("stale leases are reclaimed", async () => {
		const provider = fakeProvider([sim("1", { state: "booted" })]);
		store.insertLease(
			{ resource: { kind: "device", platform: "ios", id: "1", name: "warden-iphone-17-1" }, owner: other, ttlMs: 1 },
			0
		);
		const result = await claimDevices(input(provider, { request: request({ max: 1 }) }));
		expect(result.success).toBe(true);
		if (result.success) expect(result.data.reclaimed).toHaveLength(1);
	});

	test("right after a reboot the previous boot's lease does not hold its simulator: it is booted, none is created", async () => {
		const before = new Store(store.db, () => "bootsession:before");
		const old = before.insertLease(
			{
				resource: { kind: "device", platform: "ios", id: "1", name: "warden-iphone-17-1" },
				owner: other,
				ttlMs: 60_000,
			},
			NOW
		);
		const provider = fakeProvider([sim("1")]);
		const result = await claimDevices(input(provider, { pidAlive: () => true }));
		expect(result.success && result.data.claimed.map((c) => [c.device.id, c.action])).toEqual([["1", "boot"]]);
		expect(result.success && result.data.reclaimed).toEqual([old.id]);
		expect(provider.calls).toEqual(["boot 1", "ready 1"]);
	});

	test("boot failure → all leases from this claim released, err returned", async () => {
		const provider = fakeProvider([sim("1"), sim("2")], { boot: "2" });
		const result = await claimDevices(input(provider, { request: request({ count: 2 }) }));
		expect(result.success).toBe(false);
		if (!result.success) expect(result.error).toContain("boot 2 failed");
		expect(store.listLeases()).toEqual([]);
	});

	test("a missing runtime fails RUNTIME_MISSING", async () => {
		const provider = fakeProvider([], { create: 'no available iOS runtime matching "iOS-99" (available: none)' });
		const result = await claimDevices(input(provider));
		expect(!result.success && parseClaimError(result.error)?.code).toBe("RUNTIME_MISSING");
		expect(store.listLeases()).toEqual([]);
	});

	test("create failure → placeholder removed", async () => {
		const provider = fakeProvider([], { create: "no runtime" });
		const result = await claimDevices(input(provider));
		expect(result.success).toBe(false);
		expect(store.listLeases()).toEqual([]);
	});

	test("in-flight create (placeholder) blocks the name and counts toward max", async () => {
		const provider = fakeProvider([sim("1", { state: "booted" })]);
		store.insertLease(
			{
				resource: {
					kind: "device",
					platform: "ios",
					id: `${PENDING_PREFIX}warden-iphone-17-2`,
					name: "warden-iphone-17-2",
				},
				owner: other,
				ttlMs: 60_000,
			},
			NOW
		);
		provider.devices.push(sim("2", { name: "warden-iphone-17-2" }));
		const held = await claimDevices(input(provider, { owner: other }));
		expect(held.success && held.data.claimed[0]?.device.id).toBe("1");
		const result = await claimDevices(input(provider));
		expect(result.success).toBe(false);
		expect(provider.calls.filter((c) => c.startsWith("create"))).toEqual([]);
	});

	test("touches devices on success and sets lease pid", async () => {
		const provider = fakeProvider([sim("1", { state: "booted" })]);
		store.recordDevice({ platform: "ios", id: "1", name: "warden-iphone-17-1", profile: "iphone-17" }, 5);
		const result = await claimDevices(input(provider, { pid: 4242 }));
		expect(result.success && result.data.claimed[0]?.lease.pid).toBe(4242);
		expect(store.listDevices("ios")[0]?.lastUsedAt).toBe(NOW);
	});

	test("heartbeat refreshed once devices are ready (boot can be slow)", async () => {
		let clock = NOW;
		const provider = fakeProvider([sim("1")]);
		const boot = provider.boot.bind(provider);
		provider.boot = async (id) => {
			clock += 120_000;
			return boot(id);
		};
		const result = await claimDevices(input(provider, { now: () => clock }));
		expect(result.success && result.data.claimed[0]?.lease.heartbeatAt).toBe(NOW + 120_000);
		expect(store.listLeases()[0]?.heartbeatAt).toBe(NOW + 120_000);
	});

	test("inventory failure → err", async () => {
		const provider = fakeProvider([]);
		provider.inventory = async () => err("simctl missing");
		const result = await claimDevices(input(provider));
		expect(result).toEqual({ success: false, error: "simctl missing" });
	});
});

describe("claim health probe", () => {
	function withProbe(provider: FakeProvider, bad: Set<string>): FakeProvider {
		provider.probe = async (id) => {
			provider.calls.push(`probe ${id}`);
			return bad.has(id) ? err(`${id}: hung`) : ok(undefined);
		};
		return provider;
	}

	test("quarantines an unhealthy warden device, releases its lease and claims another", async () => {
		const provider = withProbe(fakeProvider([sim("1", { state: "booted" }), sim("2")]), new Set(["1"]));
		const logs: string[] = [];
		const result = await claimDevices(input(provider, { log: (l) => logs.push(l) }));
		expect(result.success && result.data.claimed.map((c) => c.device.id)).toEqual(["2"]);
		expect(store.listDevices().find((d) => d.id === "1")).toMatchObject({ quarantineReason: "claim: 1: hung" });
		expect(store.listLeases().map((l) => l.resource.kind === "device" && l.resource.id)).toEqual(["2"]);
		expect(logs.join("\n")).toContain("quarantined");
	});

	test("a quarantined device is not offered to the next claim", async () => {
		const provider = withProbe(fakeProvider([sim("1", { state: "booted" })]), new Set(["1"]));
		const result = await claimDevices(input(provider, { request: request({ max: 1 }) }));
		expect(result.success && result.data.claimed[0]?.action).toBe("create");
		expect(result.success && result.data.claimed[0]?.device.id).toBe("NEW1");
	});

	test("foreign unhealthy device is skipped, never quarantined or shut down", async () => {
		const provider = withProbe(
			fakeProvider([
				sim("F", { name: "Chris iPhone", wardenCreated: false, profile: "iphone-17", state: "booted" }),
				sim("2", { state: "booted" }),
			]),
			new Set(["F"])
		);
		const result = await claimDevices(input(provider, { request: request({ adopt: true }) }));
		expect(result.success && result.data.claimed[0]?.device.id).toBe("2");
		expect(store.listDevices().find((d) => d.id === "F")).toBeUndefined();
		expect(provider.calls).not.toContain("shutdown F");
	});

	test("gives up with a clear error after bounded retries and leaves no leases", async () => {
		const provider = withProbe(
			fakeProvider([sim("1", { state: "booted" })]),
			new Set(["1", "NEW1", "NEW2", "NEW3", "NEW4"])
		);
		const result = await claimDevices(input(provider, { request: request({ max: 9 }) }));
		expect(result.success).toBe(false);
		if (!result.success) expect(result.error).toContain("failed the health probe");
		expect(!result.success && parseClaimError(result.error)?.code).toBe("HEALTH_FAILED");
		expect(store.listLeases()).toEqual([]);
		expect(provider.calls.filter((c) => c.startsWith("probe")).length).toBe(3);
	});

	test("healthy devices are unaffected", async () => {
		const provider = withProbe(fakeProvider([sim("1", { state: "booted" })]), new Set());
		const result = await claimDevices(input(provider));
		expect(result.success && result.data.claimed[0]?.device.id).toBe("1");
		expect(store.listDevices()).toEqual([]);
	});
});

describe("claim readiness timeout (16-2)", () => {
	function stuck(provider: FakeProvider, bad: Set<string>): FakeProvider {
		provider.waitReady = async (id, timeoutMs) => {
			provider.calls.push(`ready ${id}`);
			return bad.has(id) ? err(`${id} not ready within ${timeoutMs / 1000}s: bootstatus timed out`) : ok(undefined);
		};
		return provider;
	}

	test("a warden device that never gets ready is quarantined, shut down, and another one claimed", async () => {
		const provider = stuck(fakeProvider([sim("1", { state: "booted" }), sim("2")]), new Set(["1"]));
		const logs: string[] = [];
		const result = await claimDevices(input(provider, { readyTimeoutMs: 300_000, log: (l) => logs.push(l) }));
		expect(result.success && result.data.claimed.map((c) => c.device.id)).toEqual(["2"]);
		expect(store.listDevices().find((d) => d.id === "1")?.quarantineReason).toContain("not ready within 300s");
		expect(provider.calls).toContain("shutdown 1");
		expect(store.listLeases().map((l) => l.resource.kind === "device" && l.resource.id)).toEqual(["2"]);
		expect(logs.join("\n")).toContain("quarantined");
	});

	test("the stuck device is not offered to the next claim", async () => {
		const provider = stuck(fakeProvider([sim("1", { state: "booted" })]), new Set(["1"]));
		const first = await claimDevices(input(provider, { request: request({ max: 1 }) }));
		expect(first.success && first.data.claimed[0]?.device.id).toBe("NEW1");
		provider.calls.length = 0;
		const second = await claimDevices(input(provider, { owner: other, request: request({ max: 1 }) }));
		expect(second.success).toBe(false);
		expect(provider.calls).not.toContain("ready 1");
	});

	test("a foreign device that never gets ready is skipped, not quarantined or shut down", async () => {
		const provider = stuck(
			fakeProvider([
				sim("F", { name: "Chris iPhone", wardenCreated: false, profile: "iphone-17", state: "booted" }),
				sim("2", { state: "booted" }),
			]),
			new Set(["F"])
		);
		const result = await claimDevices(input(provider, { request: request({ adopt: true }) }));
		expect(result.success && result.data.claimed[0]?.device.id).toBe("2");
		expect(store.listDevices().find((d) => d.id === "F")).toBeUndefined();
		expect(provider.calls).not.toContain("shutdown F");
	});
});

describe("claim warm path", () => {
	function withWarm(provider: FakeProvider, ok_: boolean): FakeProvider {
		provider.probe = async (id) => {
			provider.calls.push(`probe ${id}`);
			return ok(undefined);
		};
		provider.verifyWarm = async (id) => {
			provider.calls.push(`warm ${id}`);
			return ok_ ? ok(undefined) : err(`${id}: SpringBoard is not running`);
		};
		return provider;
	}

	test("an already-booted device passes the cheap check: no waitReady, no full probe", async () => {
		const provider = withWarm(fakeProvider([sim("1", { state: "booted" })]), true);
		const result = await claimDevices(input(provider));
		expect(result.success && result.data.claimed[0]?.action).toBe("reuse");
		expect(result.success && result.data.claimed[0]?.device.state).toBe("booted");
		expect(provider.calls).toEqual(["warm 1"]);
		expect(store.listLeases()[0]?.bootedByOwner).toBeUndefined();
	});

	test("a failed cheap check falls back to waitReady + the full probe", async () => {
		const provider = withWarm(fakeProvider([sim("1", { state: "booted" })]), false);
		const result = await claimDevices(input(provider));
		expect(result.success).toBe(true);
		expect(provider.calls).toEqual(["warm 1", "ready 1", "probe 1"]);
	});

	test("a device this claim boots still waits and probes in full", async () => {
		const provider = withWarm(fakeProvider([sim("1")]), true);
		const result = await claimDevices(input(provider));
		expect(result.success && result.data.claimed[0]?.action).toBe("boot");
		expect(provider.calls).toEqual(["boot 1", "ready 1", "probe 1"]);
	});

	test("a new device waits and probes in full", async () => {
		const provider = withWarm(fakeProvider([]), true);
		const result = await claimDevices(input(provider));
		expect(result.success && result.data.claimed[0]?.action).toBe("create");
		expect(provider.calls).toEqual(["create warden-iphone-17-1 iphone-17 -", "boot NEW1", "ready NEW1", "probe NEW1"]);
	});
});

describe("claim spawn counts (iOS provider)", () => {
	const LAUNCHCTL_LIST = "PID\tStatus\tLabel\n412\t0\tUIKitApplication:com.apple.springboard[ab][rb-legacy]";

	/** A fake simctl with one warden sim in `state`; every spawn is recorded. */
	function world(state: "Booted" | "Shutdown" | "Shutting Down", springboard = true) {
		const spawns: string[] = [];
		let statuses = 0;
		const exec: Exec = async (cmd): Promise<ExecResult> => {
			const joined = cmd.join(" ");
			spawns.push(joined);
			const ok_ = (stdout = ""): ExecResult => ({ exitCode: 0, stdout, stderr: "" });
			if (joined === "xcrun simctl bootstatus U1 -b" && state === "Shutting Down" && ++statuses === 1) {
				return { exitCode: 149, stdout: "", stderr: "Unable to boot device in current state: Shutting Down" };
			}
			if (joined === "xcrun simctl list devices available -j") {
				return ok_(simctlDevicesJson({ "iOS-26-5": [{ udid: "U1", name: "warden-iphone-17-1", state }] }));
			}
			if (joined === "xcrun simctl spawn U1 launchctl list") {
				return ok_(springboard ? LAUNCHCTL_LIST : "PID\tStatus\tLabel");
			}
			return ok_();
		};
		const provider = createIosProvider({ exec, store, env: {}, now: () => NOW, owner }, { slim: false });
		return { spawns, provider };
	}

	test("a warm claim of an already-booted sim is two spawns: simctl list and launchctl list", async () => {
		const { spawns, provider } = world("Booted");
		const result = await claimDevices(input(provider));
		expect(result.success && result.data.claimed[0]?.action).toBe("reuse");
		expect(spawns).toEqual(["xcrun simctl list devices available -j", "xcrun simctl spawn U1 launchctl list"]);
	});

	test("a sim this claim boots: bootstatus -b alone boots it, then the one-spawn probe (16-15)", async () => {
		const { spawns, provider } = world("Shutdown");
		const result = await claimDevices(input(provider));
		expect(result.success && result.data.claimed[0]?.action).toBe("boot");
		expect(spawns).toEqual([
			"xcrun simctl list devices available -j",
			"xcrun simctl bootstatus U1 -b",
			"xcrun simctl spawn U1 launchctl list",
		]);
		expect(store.listLeases()[0]?.bootedByOwner).toBe(true);
	});

	test("a sim still Shutting Down is never a reuse step: bootstatus refuses it, simctl boot waits it out (16-1, 16-15)", async () => {
		const { spawns, provider } = world("Shutting Down");
		const result = await claimDevices(input(provider));
		expect(result.success && result.data.claimed[0]?.action).toBe("boot");
		expect(spawns).toEqual([
			"xcrun simctl list devices available -j",
			"xcrun simctl bootstatus U1 -b",
			"xcrun simctl boot U1",
			"xcrun simctl bootstatus U1 -b",
			"xcrun simctl spawn U1 launchctl list",
		]);
		expect(store.listLeases()[0]?.bootedByOwner).toBe(true);
	});

	test("a booted sim whose SpringBoard is not up yet still gets bootstatus before the full probe", async () => {
		const { spawns, provider } = world("Booted", false);
		await claimDevices(input(provider));
		expect(spawns.slice(0, 3)).toEqual([
			"xcrun simctl list devices available -j",
			"xcrun simctl spawn U1 launchctl list",
			"xcrun simctl bootstatus U1 -b",
		]);
	});
});

describe("claim bootReady path (16-15)", () => {
	function withBootReady(provider: FakeProvider, outcome: (id: string) => BootReady): FakeProvider {
		provider.bootReady = async (id) => {
			provider.calls.push(`bootReady ${id}`);
			return outcome(id);
		};
		provider.probe = async (id) => {
			provider.calls.push(`probe ${id}`);
			return ok(undefined);
		};
		provider.probeBooted = async (id) => {
			provider.calls.push(`probeBooted ${id}`);
			return ok(undefined);
		};
		return provider;
	}

	test("a device this claim boots: one bootReady and the post-boot probe, no boot/waitReady/full probe", async () => {
		const provider = withBootReady(fakeProvider([sim("1")]), () => ({ kind: "ready" }));
		const result = await claimDevices(input(provider));
		expect(result.success && result.data.claimed[0]?.action).toBe("boot");
		expect(provider.calls).toEqual(["bootReady 1", "probeBooted 1"]);
		expect(store.listLeases()[0]?.bootedByOwner).toBe(true);
		expect(result.success && result.data.claimed[0]?.device.state).toBe("booted");
	});

	test("a reused booted device is untouched by bootReady", async () => {
		const provider = withBootReady(fakeProvider([sim("1", { state: "booted" })]), () => ({ kind: "ready" }));
		await claimDevices(input(provider));
		expect(provider.calls).toEqual(["ready 1", "probe 1"]);
	});

	test("boot-failed is a plain claim error: leases released, nothing quarantined", async () => {
		const provider = withBootReady(fakeProvider([sim("1")]), (id) => ({
			kind: "boot-failed",
			error: `${id}: Invalid device`,
		}));
		const result = await claimDevices(input(provider));
		expect(result).toEqual({ success: false, error: "1: Invalid device" });
		expect(store.listLeases()).toEqual([]);
		expect(store.listDevices()).toEqual([]);
	});

	test("not-ready is unhealthy: quarantined and another device claimed", async () => {
		const provider = withBootReady(fakeProvider([sim("1"), sim("2")]), (id) =>
			id === "1" ? { kind: "not-ready", error: "1 not ready within 300s: timed out" } : { kind: "ready" }
		);
		const result = await claimDevices(input(provider, { readyTimeoutMs: 300_000 }));
		expect(result.success && result.data.claimed.map((c) => c.device.id)).toEqual(["2"]);
		expect(store.listDevices().find((d) => d.id === "1")?.quarantineReason).toContain("not ready within 300s");
	});
});

describe("claim probe under host load (16-10)", () => {
	const TIMEOUT = (id: string) => `${id}: launchctl print system did not answer within 15s`;

	function probing(provider: FakeProvider, answers: Record<string, string[]>): FakeProvider {
		provider.probe = async (id) => {
			provider.calls.push(`probe ${id}`);
			const next = answers[id]?.shift();
			return next === undefined || next === "ok" ? ok(undefined) : err(next);
		};
		return provider;
	}
	const overloaded = () => ({ load1: 30, cores: 8 });
	const idle = () => ({ load1: 2, cores: 8 });

	test("a probe timeout on an overloaded host is re-probed once after 5 s; a healthy answer keeps the device", async () => {
		const provider = probing(fakeProvider([sim("1", { state: "booted" })]), { "1": [TIMEOUT("1"), "ok"] });
		const slept: number[] = [];
		const result = await claimDevices(input(provider, { load: overloaded, sleep: async (ms) => void slept.push(ms) }));
		expect(result.success && result.data.claimed[0]?.device.id).toBe("1");
		expect(provider.calls).toEqual(["ready 1", "probe 1", "probe 1"]);
		expect(slept).toEqual([5_000]);
		expect(store.listDevices()).toEqual([]);
	});

	test("a second timeout on an overloaded host skips the device this round: not quarantined, not shut down", async () => {
		const provider = probing(fakeProvider([sim("1", { state: "booted" }), sim("2")]), {
			"1": [TIMEOUT("1"), TIMEOUT("1")],
		});
		const logs: string[] = [];
		const result = await claimDevices(input(provider, { load: overloaded, log: (l) => logs.push(l) }));
		expect(result.success && result.data.claimed.map((c) => c.device.id)).toEqual(["2"]);
		expect(store.listDevices().find((d) => d.id === "1")?.quarantinedAt).toBeUndefined();
		expect(provider.calls).not.toContain("shutdown 1");
		expect(logs.join("\n")).toContain("host overloaded");
	});

	test("a probe timeout on an idle host still quarantines (a hung sim, not a busy host)", async () => {
		const provider = probing(fakeProvider([sim("1", { state: "booted" }), sim("2")]), { "1": [TIMEOUT("1")] });
		const result = await claimDevices(input(provider, { load: idle }));
		expect(result.success && result.data.claimed.map((c) => c.device.id)).toEqual(["2"]);
		expect(store.listDevices().find((d) => d.id === "1")?.quarantinedAt).toBe(NOW);
		expect(provider.calls.filter((c) => c === "probe 1")).toHaveLength(1);
	});

	test("SpringBoard not running quarantines even on an overloaded host, with no re-probe", async () => {
		const provider = probing(fakeProvider([sim("1", { state: "booted" }), sim("2")]), {
			"1": ["1: SpringBoard is not running"],
		});
		await claimDevices(input(provider, { load: overloaded }));
		expect(store.listDevices().find((d) => d.id === "1")?.quarantinedAt).toBe(NOW);
		expect(provider.calls.filter((c) => c === "probe 1")).toHaveLength(1);
	});
});

describe("claim quarantine expiry (16-10)", () => {
	function quarantined(id: string, reason: string, at: number) {
		store.recordDevice({ platform: "ios", id, name: `warden-iphone-17-${id}`, profile: "iphone-17" }, at);
		store.quarantineDevice({ platform: "ios", id, name: `warden-iphone-17-${id}`, profile: "iphone-17" }, reason, at);
	}

	test("a claim quarantine older than 24 h is lifted: the device is offered again and the record cleared", async () => {
		quarantined("1", "claim: 1: launchctl list did not answer within 15s", NOW - QUARANTINE_TTL_MS);
		const provider = fakeProvider([sim("1", { profile: "iphone-17" })]);
		const logs: string[] = [];
		const result = await claimDevices(input(provider, { request: request({ max: 1 }), log: (l) => logs.push(l) }));
		expect(result.success && result.data.claimed[0]?.device.id).toBe("1");
		expect(store.listDevices().find((d) => d.id === "1")?.quarantinedAt).toBeUndefined();
		expect(logs.join("\n")).toContain("quarantine expired");
		expect(QUARANTINE_TTL_MS).toBe(24 * 60 * 60_000);
	});

	test("a younger claim quarantine still holds", async () => {
		quarantined("1", "claim: 1: hung", NOW - QUARANTINE_TTL_MS + 1);
		const provider = fakeProvider([sim("1", { profile: "iphone-17" })]);
		const result = await claimDevices(input(provider, { request: request({ max: 1 }) }));
		expect(result.success && result.data.claimed[0]?.device.id).toBe("NEW1");
		expect(store.listDevices().find((d) => d.id === "1")?.quarantinedAt).toBe(NOW - QUARANTINE_TTL_MS + 1);
	});

	test("a warm-up quarantine (wedged accessibility service) expires after 24 h too: a reboot clears the wedge", async () => {
		quarantined(
			"1",
			`${WARM_QUARANTINE_PREFIX}accessibility service wedged, recovery failed: x`,
			NOW - QUARANTINE_TTL_MS
		);
		const provider = fakeProvider([sim("1", { profile: "iphone-17" })]);
		const result = await claimDevices(input(provider, { request: request({ max: 1 }) }));
		expect(result.success && result.data.claimed[0]?.device.id).toBe("1");
		expect(store.listDevices().find((d) => d.id === "1")?.quarantinedAt).toBeUndefined();
	});

	test("a quarantine a person set (release --bad) never expires", async () => {
		quarantined("1", "flaky keyboard", NOW - 7 * QUARANTINE_TTL_MS);
		const provider = fakeProvider([sim("1", { profile: "iphone-17" })]);
		const result = await claimDevices(input(provider, { request: request({ max: 1 }) }));
		expect(result.success && result.data.claimed[0]?.device.id).toBe("NEW1");
		expect(store.listDevices().find((d) => d.id === "1")?.quarantineReason).toBe("flaky keyboard");
	});
});

describe("claim under host load: pool of one (ios-claim-path-R1, R2)", () => {
	const TIMEOUT = (id: string) => `${id}: launchctl list did not answer within 15s`;
	const overloaded = () => ({ load1: 30, cores: 8 });

	function poolOfOne(answers: string[]): FakeProvider {
		const device = sim("1", { wardenCreated: true, profile: "iphone-17" });
		store.recordDevice({ platform: "ios", id: "1", name: device.name, profile: "iphone-17" }, NOW);
		const provider = fakeProvider([device]);
		provider.bootReady = async (id) => {
			provider.calls.push(`bootReady ${id}`);
			return { kind: "ready" };
		};
		provider.probeBooted = async (id) => {
			provider.calls.push(`probe ${id}`);
			const next = answers.shift();
			return next === undefined || next === "ok" ? ok(undefined) : err(next);
		};
		return provider;
	}

	test("no wait: a specific host-overloaded error, not 'all leased'; nothing leased or quarantined", async () => {
		const provider = poolOfOne([TIMEOUT("1"), TIMEOUT("1")]);
		const result = await claimDevices(input(provider, { request: request({ max: 1 }), load: overloaded }));
		expect(result.success).toBe(false);
		if (result.success) return;
		expect(result.error).toContain("host overloaded (load 30.0 ≥ 8 cores); retry later");
		expect(result.error).not.toContain("leased");
		expect(parseClaimError(result.error)).toMatchObject({ code: "NO_CAPACITY", capacityReason: "host-load", exit: 7 });
		expect(store.listLeases()).toEqual([]);
		expect(store.listDevices().find((d) => d.id === "1")?.quarantinedAt).toBeUndefined();
	});

	test("a device this claim booted and then skipped is shut down again (not quarantined)", async () => {
		const provider = poolOfOne([TIMEOUT("1"), TIMEOUT("1")]);
		await claimDevices(input(provider, { request: request({ max: 1 }), load: overloaded }));
		expect(provider.calls).toContain("shutdown 1");
		expect(store.listDevices().find((d) => d.id === "1")?.quarantinedAt).toBeUndefined();
	});

	test("the skipped device is shut down while this claim still holds its lease (ios-claim-path-S1)", async () => {
		const provider = poolOfOne([TIMEOUT("1"), TIMEOUT("1")]);
		const leasedAtShutdown: string[][] = [];
		provider.shutdown = async (id) => {
			provider.calls.push(`shutdown ${id}`);
			leasedAtShutdown.push(store.listLeases().map((l) => resourceKey(l.resource)));
			return ok(undefined);
		};
		await claimDevices(input(provider, { request: request({ max: 1 }), load: overloaded }));
		expect(leasedAtShutdown).toEqual([["device:ios:1"]]);
		expect(store.listLeases()).toEqual([]);
	});

	test("a reused device that was already booted is still left alone when skipped", async () => {
		const provider = poolOfOne([TIMEOUT("1"), TIMEOUT("1")]);
		provider.devices[0] = { ...(provider.devices[0] as InventoryDevice), state: "booted" };
		provider.probe = provider.probeBooted;
		await claimDevices(input(provider, { request: request({ max: 1 }), load: overloaded }));
		expect(provider.calls).not.toContain("shutdown 1");
	});

	test("with --wait the skipped device is offered again on the next round and claimed once it answers", async () => {
		const provider = poolOfOne([TIMEOUT("1"), TIMEOUT("1"), "ok"]);
		let t = NOW;
		const result = await claimDevices(
			input(provider, {
				request: request({ max: 1 }),
				load: overloaded,
				waitMs: 60_000,
				now: () => t,
				sleep: async (ms) => {
					t += ms;
				},
			})
		);
		expect(result.success && result.data.claimed.map((c) => c.device.id)).toEqual(["1"]);
		expect(provider.calls.filter((c) => c === "probe 1")).toHaveLength(3);
	});

	test("with --wait on a host that stays overloaded: bounded, ends with the host-overloaded error", async () => {
		const provider = poolOfOne(Array.from({ length: 1_000 }, () => TIMEOUT("1")));
		let t = NOW;
		const result = await claimDevices(
			input(provider, {
				request: request({ max: 1 }),
				load: overloaded,
				waitMs: 600_000,
				now: () => t,
				sleep: async (ms) => {
					t += ms;
				},
			})
		);
		expect(result.success).toBe(false);
		if (result.success) return;
		expect(result.error).toContain("host overloaded");
		expect(store.listLeases()).toEqual([]);
	});
});

describe("claim under host load with --wait (ios-claim-path-S2)", () => {
	const TIMEOUT = (id: string) => `${id}: launchctl list did not answer within 15s`;
	const overloaded = () => ({ load1: 30, cores: 8 });

	function poolOfOne(answers: string[]): FakeProvider {
		const device = sim("1", { state: "booted" });
		const provider = fakeProvider([device]);
		provider.probe = async (id) => {
			provider.calls.push(`probe ${id}`);
			const next = answers.shift();
			return next === undefined || next === "ok" ? ok(undefined) : err(next);
		};
		return provider;
	}

	function waiting(provider: FakeProvider, waitMs: number) {
		let t = NOW;
		return input(provider, {
			request: request({ max: 1 }),
			load: overloaded,
			waitMs,
			now: () => t,
			sleep: async (ms) => {
				t += ms;
			},
		});
	}

	test("overload skips do not spend the retry budget while wait remains: claimed once the host calms down", async () => {
		const provider = poolOfOne([...Array.from({ length: 10 }, () => TIMEOUT("1")), "ok"]);
		const result = await claimDevices(waiting(provider, 600_000));
		expect(result.success && result.data.claimed.map((c) => c.device.id)).toEqual(["1"]);
		expect(provider.calls.filter((c) => c === "probe 1")).toHaveLength(11);
	});

	test("an overload that outlasts the wait ends at the deadline with the host-overloaded error", async () => {
		const provider = poolOfOne(Array.from({ length: 1_000 }, () => TIMEOUT("1")));
		const result = await claimDevices(waiting(provider, 60_000));
		expect(result.success).toBe(false);
		if (result.success) return;
		expect(result.error).toContain("host overloaded (load 30.0 ≥ 8 cores); retry later");
		expect(store.listLeases()).toEqual([]);
		// one round per probe pair, each ~5 s reprobe + 2 s poll: the whole 60 s is used
		expect(provider.calls.filter((c) => c === "probe 1").length).toBeGreaterThan(6);
	});
});

describe("claim quarantine expiry respects max (ios-claim-path-R3)", () => {
	function quarantined(id: string, at: number) {
		store.recordDevice({ platform: "ios", id, name: `warden-iphone-17-${id}`, profile: "iphone-17" }, at);
		store.quarantineDevice(
			{ platform: "ios", id, name: `warden-iphone-17-${id}`, profile: "iphone-17" },
			`claim: ${id}: hung`,
			at
		);
	}
	function replacement(id: string): InventoryDevice {
		store.recordDevice({ platform: "ios", id, name: `warden-iphone-17-${id}`, profile: "iphone-17" }, NOW);
		return sim(id, { profile: "iphone-17" });
	}

	test("max=1 with a replacement: the expired quarantine stays, the pool stays at max", async () => {
		quarantined("1", NOW - QUARANTINE_TTL_MS);
		const provider = fakeProvider([sim("1", { profile: "iphone-17" }), replacement("2")]);
		const result = await claimDevices(input(provider, { request: request({ max: 1 }) }));
		expect(result.success && result.data.claimed.map((c) => c.device.id)).toEqual(["2"]);
		expect(store.listDevices().find((d) => d.id === "1")?.quarantinedAt).toBe(NOW - QUARANTINE_TTL_MS);
	});

	test("lifts only as many expired quarantines as the pool has room for", async () => {
		quarantined("1", NOW - QUARANTINE_TTL_MS);
		quarantined("3", NOW - QUARANTINE_TTL_MS);
		const provider = fakeProvider([
			sim("1", { profile: "iphone-17" }),
			replacement("2"),
			sim("3", { profile: "iphone-17" }),
		]);
		await claimDevices(input(provider, { request: request({ max: 2 }) }));
		const stillQuarantined = store.listDevices().filter((d) => d.quarantinedAt !== undefined);
		expect(stillQuarantined).toHaveLength(1);
	});
});

describe("claim capacity queue", () => {
	const MIN = 60_000;
	let logs: string[];
	let shutdownIdle: string[];
	beforeEach(() => {
		logs = [];
		shutdownIdle = [];
	});

	function capInput(
		provider: FakeProvider,
		overrides: Partial<ClaimInput> & { pressure?: MemoryPressure; cpu?: number } = {}
	) {
		const { pressure, cpu = 2, ...rest } = overrides;
		return input(provider, {
			pidAlive: (pid) => pid === process.pid,
			request: request({ max: 5 }),
			log: (line) => logs.push(line),
			capacity: {
				budget: { memMb: 1_000_000, cpu, maxUnits: Number.POSITIVE_INFINITY },
				config: {},
				hostInventory: async () => ok(provider.devices.map((d) => ({ ...d }))),
				...(pressure !== undefined ? { pressure: async () => ok(pressure) } : {}),
				shutdownIdle: async (device) => {
					shutdownIdle.push(device.id);
					const d = provider.devices.find((x) => x.id === device.id);
					if (d) d.state = "shutdown";
					return ok(undefined);
				},
			},
			...rest,
		});
	}

	/** Two booted devices leased by `other`, so the host (2 cpu units) is full. */
	async function fullHost(extra: InventoryDevice[] = []): Promise<FakeProvider> {
		const provider = fakeProvider([sim("1", { state: "booted" }), sim("2", { state: "booted" }), ...extra]);
		const held = await claimDevices(input(provider, { owner: other, request: request({ count: 2 }) }));
		expect(held.success).toBe(true);
		return provider;
	}

	function queueRow(id: string, priority: number, enqueuedAt: number, pid = process.pid) {
		store.enqueue({
			id,
			platform: "ios",
			profile: "iphone-17",
			units: 1,
			priority,
			enqueuedAt,
			heartbeatAt: NOW,
			owner: other,
			pid,
		});
	}

	test("abort ends a queued claim and leaves no queue row", async () => {
		const provider = await fullHost();
		let polls = 0;
		const result = await claimDevices(
			capInput(provider, { waitMs: 10 * MIN, sleep: async () => void polls++, abort: () => polls >= 1 })
		);
		expect(result).toEqual({ success: false, error: CLAIM_ABORTED });
		expect(store.listQueue()).toEqual([]);
	});

	test("a host too small for even one device still admits a lone claim when nothing else is booted", async () => {
		const provider = fakeProvider([sim("1", { state: "shutdown" })]);
		const small = capInput(provider, { request: request({ count: 1 }) });
		if (small.capacity) small.capacity.budget = { memMb: 0, cpu: 0.5, maxUnits: Number.POSITIVE_INFINITY };
		const result = await claimDevices(small);
		expect(result.success).toBe(true);
		expect(logs.filter((l) => l.startsWith("queued"))).toEqual([]);
	});

	test("the floor is one device: a second claim on that small host still queues behind the first", async () => {
		const provider = fakeProvider([sim("1", { state: "booted" }), sim("2", { state: "shutdown" })]);
		const held = await claimDevices(input(provider, { owner: other, request: request({ count: 1 }) }));
		expect(held.success).toBe(true);
		const small = capInput(provider, { request: request({ count: 1 }) });
		if (small.capacity) small.capacity.budget = { memMb: 0, cpu: 0.5, maxUnits: Number.POSITIVE_INFINITY };
		const result = await claimDevices(small);
		expect(result.success).toBe(false);
		if (!result.success) expect(result.error).toMatch(/cpu binds|mem binds/);
	});

	test("a full host queues the claim, then admits it once a slot frees", async () => {
		const provider = await fullHost();
		let polls = 0;
		const result = await claimDevices(
			capInput(provider, {
				waitMs: 10 * MIN,
				sleep: async () => {
					polls++;
					store.deleteLeases(
						store
							.listLeases()
							.filter((l) => l.resource.kind === "device" && l.resource.id === "1")
							.map((l) => l.id)
					);
					const d = provider.devices.find((x) => x.id === "1");
					if (d) d.state = "shutdown";
				},
			})
		);
		expect(result.success).toBe(true);
		expect(polls).toBe(1);
		const queued = logs.filter((l) => l.startsWith("queued"));
		expect(queued).toHaveLength(1);
		expect(queued[0]).toMatch(/^queued #1 of 1 \(normal\) — no room, cpu binds/);
		expect(result.success && result.data.claimed[0]?.action).toBe("boot");
		expect(store.listQueue()).toEqual([]);
	});

	test("--no-wait on a full host fails naming the position and binding dimension, and leaves no row", async () => {
		const provider = await fullHost();
		const result = await claimDevices(capInput(provider));
		expect(result.success).toBe(false);
		if (!result.success) expect(result.error).toMatch(/#1 of 1.*cpu binds/);
		expect(!result.success && parseClaimError(result.error)).toMatchObject({
			code: "NO_CAPACITY",
			capacityReason: "cpu-budget",
		});
		expect(store.listQueue()).toEqual([]);
		// it never waited, so the history has no `queued` event
		expect(store.listEvents().map((e) => e.type)).not.toContain("queued");
	});

	test("a pool-full --no-wait claim logs no `queued` event (it never waited)", async () => {
		const provider = fakeProvider([sim("1", { state: "booted" })]);
		await claimDevices(input(provider, { owner: other, request: request({ max: 1 }) }));
		const result = await claimDevices(capInput(provider, { request: request({ max: 1 }), waitMs: 0 }));
		expect(!result.success && parseClaimError(result.error)?.code).toBe("NO_DEVICE");
		expect(store.listEvents().map((e) => e.type)).not.toContain("queued");
	});

	test("a lower-priority claim waits behind a higher-priority row even when the host has room", async () => {
		const provider = fakeProvider([]);
		queueRow("rival", PRIORITY.high, NOW);
		const result = await claimDevices(capInput(provider, { cpu: 4 }));
		expect(result.success).toBe(false);
		if (!result.success) expect(result.error).toContain("#2 of 2");
		expect(!result.success && parseClaimError(result.error)).toMatchObject({ code: "QUEUE_TIMEOUT", exit: 6 });
		expect(store.listQueue().map((e) => e.id)).toEqual(["rival"]);
	});

	test("a higher priority than the waiting row is admitted first", async () => {
		const provider = fakeProvider([]);
		queueRow("rival", PRIORITY.normal, NOW - MIN);
		const result = await claimDevices(capInput(provider, { cpu: 4, priority: PRIORITY.interactive }));
		expect(result.success).toBe(true);
		expect(store.listQueue().map((e) => e.id)).toEqual(["rival"]);
	});

	test("aging lets an old low row overtake a fresh normal claim", async () => {
		const provider = fakeProvider([]);
		queueRow("old", PRIORITY.low, NOW - 120 * MIN);
		const result = await claimDevices(capInput(provider, { cpu: 4 }));
		expect(result.success).toBe(false);
		if (!result.success) expect(result.error).toContain("#2 of 2");
	});

	test("a pure reuse backfills past a waiting head", async () => {
		const provider = fakeProvider([sim("1", { state: "booted" })]);
		queueRow("rival", PRIORITY.interactive, NOW);
		const result = await claimDevices(capInput(provider, { cpu: 1 }));
		expect(result.success && result.data.claimed[0]?.action).toBe("reuse");
		expect(store.listQueue().map((e) => e.id)).toEqual(["rival"]);
	});

	test("the head shuts down an idle warden device of another profile to make room", async () => {
		const idle = sim("A", { name: "warden-ipad-1", state: "booted" });
		const provider = await fullHost([idle]);
		const result = await claimDevices(capInput(provider, { cpu: 3 }));
		expect(shutdownIdle).toEqual(["A"]);
		expect(result.success && result.data.claimed[0]?.action).toBe("create");
		expect(logs.some((l) => l.includes("idle, shut down"))).toBe(true);
		expect(store.listLeases().some((l) => l.label === "capacity-evict")).toBe(false);
	});

	test("the head evicts a non-warm idle device before a warm one, even when the warm one is older", async () => {
		const provider = await fullHost([
			sim("A", { name: "warden-ipad-1", state: "booted" }),
			sim("B", { name: "warden-ipad-2", state: "booted" }),
		]);
		store.recordDevice({ platform: "ios", id: "A", name: "warden-ipad-1" }, NOW - 50 * MIN);
		store.recordDevice({ platform: "ios", id: "B", name: "warden-ipad-2" }, NOW - 5 * MIN);
		saveWarmSet(store, ["ios:A"], NOW);
		const result = await claimDevices(capInput(provider, { cpu: 4 }));
		expect(shutdownIdle).toEqual(["B"]);
		expect(result.success).toBe(true);
	});

	test("without a warm set the older idle device goes first", async () => {
		const provider = await fullHost([
			sim("A", { name: "warden-ipad-1", state: "booted" }),
			sim("B", { name: "warden-ipad-2", state: "booted" }),
		]);
		store.recordDevice({ platform: "ios", id: "A", name: "warden-ipad-1" }, NOW - 50 * MIN);
		store.recordDevice({ platform: "ios", id: "B", name: "warden-ipad-2" }, NOW - 5 * MIN);
		await claimDevices(capInput(provider, { cpu: 4 }));
		expect(shutdownIdle).toEqual(["A"]);
	});

	test("foreign booted devices count against the budget but are never shut down", async () => {
		const provider = fakeProvider([
			sim("F1", { name: "iPhone 17", state: "booted" }),
			sim("F2", { name: "iPad", state: "booted" }),
		]);
		const result = await claimDevices(capInput(provider));
		expect(result.success).toBe(false);
		if (!result.success) expect(result.error).toContain("cpu binds");
		expect(shutdownIdle).toEqual([]);
		expect(provider.calls).toEqual([]);
	});

	test("an idle device is not evicted when that would not make room", async () => {
		const idle = sim("A", { name: "warden-ipad-1", state: "booted" });
		const provider = fakeProvider([idle, sim("F1", { name: "iPhone 17", state: "booted" })]);
		const result = await claimDevices(capInput(provider, { cpu: 1 }));
		expect(result.success).toBe(false);
		expect(shutdownIdle).toEqual([]);
	});

	test("memory pressure warn holds a claim that would fit; normal admits it", async () => {
		const provider = fakeProvider([]);
		const held = await claimDevices(capInput(provider, { cpu: 4, pressure: "warn" }));
		expect(held.success).toBe(false);
		if (!held.success) expect(held.error).toContain("memory pressure warn");
		expect(!held.success && parseClaimError(held.error)).toMatchObject({
			code: "NO_CAPACITY",
			capacityReason: "memory-pressure",
		});
		const admitted = await claimDevices(capInput(provider, { cpu: 4, pressure: "normal" }));
		expect(admitted.success).toBe(true);
	});

	test("rows of dead waiters do not block", async () => {
		const provider = fakeProvider([]);
		queueRow("ghost", PRIORITY.interactive, NOW - MIN, 999_999);
		const result = await claimDevices(capInput(provider, { cpu: 4 }));
		expect(result.success).toBe(true);
		expect(store.listQueue()).toEqual([]);
	});

	test("a health-probe retry keeps the claim's original queue age", async () => {
		const provider = fakeProvider([sim("1"), sim("2")]);
		provider.probe = async (id) => (id === "1" ? err("1: hung") : ok(undefined));
		queueRow("rival", PRIORITY.high, NOW);
		const stamps: number[] = [];
		const enqueue = store.enqueue.bind(store);
		store.enqueue = (entry) => {
			if (entry.id !== "rival") stamps.push(entry.enqueuedAt);
			return enqueue(entry);
		};
		let clock = NOW;
		const result = await claimDevices(
			capInput(provider, {
				waitMs: 10 * MIN,
				now: () => clock,
				sleep: async () => {
					clock += MIN;
					store.dequeue("rival");
				},
			})
		);
		expect(result.success && result.data.claimed.map((c) => c.device.id)).toEqual(["2"]);
		expect(stamps.length).toBeGreaterThanOrEqual(3);
		expect(new Set(stamps)).toEqual(new Set([NOW]));
	});

	test("the queue row is removed when the claim errors", async () => {
		const provider = fakeProvider([sim("1")], { boot: "1" });
		const result = await claimDevices(capInput(provider, { cpu: 4 }));
		expect(result.success).toBe(false);
		expect(store.listQueue()).toEqual([]);
	});

	test("phones cost nothing: three booted phones do not queue a sim claim", async () => {
		const phone = (id: string): InventoryDevice => ({
			...sim(id, { name: `iPhone ${id}`, state: "booted" }),
			physical: {
				platform: "ios",
				transport: "wired",
				deviceType: "iPhone",
				osVersion: "27.2",
				developerMode: true,
				ddi: true,
			},
		});
		const provider = fakeProvider([phone("P1"), phone("P2"), phone("P3"), sim("1")]);
		const result = await claimDevices(capInput(provider, { cpu: 1, request: request({ adopt: true }) }));
		expect(result.success && result.data.claimed[0]?.device.id).toBe("1");
		expect(result.success && result.data.claimed[0]?.action).toBe("boot");
	});

	test("the queue row stores why: ram/cpu budget at the head, behind-earlier otherwise, kept live each round", async () => {
		const provider = await fullHost();
		let seen: unknown[] = [];
		await claimDevices(
			capInput(provider, {
				waitMs: 10 * MIN,
				queueId: "mine",
				sleep: async () => {
					seen.push(store.listQueue().find((e) => e.id === "mine")?.reason);
					if (seen.length === 1) {
						store.deleteLeases(store.listLeases().map((l) => l.id));
						for (const d of provider.devices) d.state = "shutdown";
						queueRow("rival", PRIORITY.interactive, NOW);
					} else {
						store.dequeue("rival");
						seen = [...seen, "end"];
						throw new Error("stop");
					}
				},
			})
		).catch(() => undefined);
		expect(seen.slice(0, 2)).toEqual(["cpu-budget", "behind-earlier"]);
	});

	test("memory pressure is stored as memory-pressure and the timeout still maps to NO_CAPACITY", async () => {
		const provider = fakeProvider([]);
		const result = await claimDevices(capInput(provider, { cpu: 4, pressure: "critical", queueId: "mp" }));
		expect(!result.success && parseClaimError(result.error)).toMatchObject({
			code: "NO_CAPACITY",
			capacityReason: "memory-pressure",
		});
	});

	test("a claim polling a full pool holds a device-limit row that no other claim queues behind", async () => {
		const provider = fakeProvider([sim("1", { state: "booted" })]);
		const held = await claimDevices(input(provider, { owner: other, request: request({ max: 1 }) }));
		expect(held.success).toBe(true);
		let rowAtPoll: { reason?: string; units: number } | undefined;
		let polls = 0;
		const result = await claimDevices(
			capInput(provider, {
				request: request({ max: 1 }),
				waitMs: 10 * MIN,
				queueId: "poller",
				sleep: async () => {
					polls++;
					rowAtPoll = store.listQueue().find((e) => e.id === "poller");
					const third = await claimDevices(
						capInput(provider, { request: request({ max: 5 }), cpu: 4, owner: other, label: "third" })
					);
					expect(third.success).toBe(true);
					throw new Error("stop");
				},
			})
		).catch(() => undefined);
		expect(result).toBeUndefined();
		expect(polls).toBe(1);
		expect(rowAtPoll).toMatchObject({ reason: "device-limit", units: 0 });
		expect(logs.some((l) => l.includes("[device-limit]"))).toBe(true);
	});

	test("a physical claim with no free phone stores waiting-for-device and the row goes with the claim", async () => {
		const provider = fakeProvider([]);
		let reason: string | undefined;
		const result = await claimDevices(
			capInput(provider, {
				request: request({ platform: "android", physical: {} }),
				waitMs: 10 * MIN,
				queueId: "phys",
				sleep: async () => {
					reason = store.listQueue().find((e) => e.id === "phys")?.reason;
					throw new Error("stop");
				},
			})
		).catch(() => undefined);
		expect(result).toBeUndefined();
		expect(reason).toBe("waiting-for-device");
		expect(store.listQueue()).toEqual([]);
	});

	test("a polling row turns into a gated row when the pool frees but the host is full", async () => {
		const provider = fakeProvider([sim("1", { state: "booted" })]);
		await claimDevices(input(provider, { owner: other, request: request({ max: 1 }) }));
		const reasons: (string | undefined)[] = [];
		await claimDevices(
			capInput(provider, {
				request: request({ max: 1 }),
				cpu: 1,
				waitMs: 10 * MIN,
				queueId: "p",
				sleep: async () => {
					reasons.push(store.listQueue().find((e) => e.id === "p")?.reason);
					if (reasons.length === 1) {
						store.deleteLeases(store.listLeases().map((l) => l.id));
						for (const d of provider.devices) d.state = "shutdown";
						provider.devices.push(
							sim("9", { state: "booted", name: "foreign", wardenCreated: false, profile: "other" })
						);
					} else throw new Error("stop");
				},
			})
		).catch(() => undefined);
		expect(reasons[0]).toBe("device-limit");
		expect(reasons[1]).toBe("cpu-budget");
	});

	test("without capacity a full host never queues", async () => {
		const provider = fakeProvider([]);
		const result = await claimDevices(input(provider));
		expect(result.success).toBe(true);
		expect(store.listQueue()).toEqual([]);
	});
});

describe("claimDevices slim hooks (SLIM-2)", () => {
	function hooked(devices: InventoryDevice[], opts: { bootReady?: boolean } = {}): FakeProvider {
		const p = fakeProvider(devices);
		p.prepareBoot = async (id) => void p.calls.push(`prepareBoot ${id}`);
		p.afterReady = async (id) => void p.calls.push(`afterReady ${id}`);
		p.probe = async (id) => {
			p.calls.push(`probe ${id}`);
			return ok(undefined);
		};
		if (opts.bootReady) {
			p.bootReady = async (id): Promise<BootReady> => {
				p.calls.push(`bootReady ${id}`);
				const d = p.devices.find((x) => x.id === id);
				if (d) d.state = "booted";
				return { kind: "ready" };
			};
			p.probeBooted = async (id) => {
				p.calls.push(`probe ${id}`);
				return ok(undefined);
			};
		}
		return p;
	}

	test("create: create -> prepareBoot -> bootReady -> afterReady -> probe", async () => {
		const provider = hooked([], { bootReady: true });
		const result = await claimDevices(input(provider));
		expect(result.success).toBe(true);
		expect(provider.calls).toEqual([
			"create warden-iphone-17-1 iphone-17 -",
			"prepareBoot NEW1",
			"bootReady NEW1",
			"afterReady NEW1",
			"probe NEW1",
		]);
	});

	test("shutdown reuse: prepareBoot -> bootReady -> afterReady -> probe", async () => {
		const provider = hooked([sim("1")], { bootReady: true });
		await claimDevices(input(provider));
		expect(provider.calls).toEqual(["prepareBoot 1", "bootReady 1", "afterReady 1", "probe 1"]);
	});

	test("without bootReady: prepareBoot -> boot -> waitReady -> afterReady -> probe", async () => {
		const provider = hooked([sim("1")]);
		await claimDevices(input(provider));
		expect(provider.calls).toEqual(["prepareBoot 1", "boot 1", "ready 1", "afterReady 1", "probe 1"]);
	});

	test("an already-booted device gets neither hook", async () => {
		const provider = hooked([sim("1", { state: "booted" })], { bootReady: true });
		await claimDevices(input(provider));
		expect(provider.calls.filter((c) => c.startsWith("prepareBoot") || c.startsWith("afterReady"))).toEqual([]);
	});
});

describe("claimDevices physical", () => {
	const phone = (id: string, overrides: Partial<InventoryDevice> = {}): InventoryDevice => ({
		platform: "android",
		id,
		name: `Pixel ${id}`,
		state: "booted",
		wardenCreated: false,
		physical: { platform: "android", transport: "usb", adbState: "device", hwSerial: `HW-${id}` },
		...overrides,
	});

	test("leases a ready phone with a physical resource, never boots or creates it and records no device", async () => {
		const provider = fakeProvider([phone("P1")]);
		const result = await claimDevices(input(provider, { request: request({ platform: "android", physical: {} }) }));
		expect(result.success).toBe(true);
		if (!result.success) return;
		expect(result.data.claimed[0]?.lease.resource).toEqual({
			kind: "device",
			platform: "android",
			id: "P1",
			name: "Pixel P1",
			physical: { transport: "usb", hwSerial: "HW-P1" },
		});
		expect(result.data.claimed[0]?.action).toBe("reuse");
		expect(provider.calls.filter((c) => /^(boot|create|shutdown)/.test(c))).toEqual([]);
		expect(store.listDevices()).toEqual([]);
	});

	test("with no ready phone it waits instead of creating", async () => {
		const provider = fakeProvider([]);
		const result = await claimDevices(input(provider, { request: request({ platform: "android", physical: {} }) }));
		expect(result.success).toBe(false);
		if (!result.success) expect(result.error).toContain("physical");
		expect(provider.calls).toEqual([]);
	});

	test("naming an offline phone fails device_offline with the reason", async () => {
		const offline = phone("P1", { physical: { platform: "android", transport: "usb", adbState: "offline" } });
		const result = await claimDevices(
			input(fakeProvider([offline]), { request: request({ platform: "android", physical: { ids: ["P1"] } }) })
		);
		expect(result.success).toBe(false);
		if (!result.success) {
			expect(result.error).toContain("device_offline");
			expect(result.error).toContain("P1");
			expect(result.error).toContain("offline");
		}
	});

	test("waiting on a named phone that is not ready says what it waits for, once, then every 30 s", async () => {
		const offline = phone("P1", { physical: { platform: "android", transport: "usb", adbState: "offline" } });
		let at = NOW;
		const lines: string[] = [];
		const result = await claimDevices(
			input(fakeProvider([offline]), {
				request: request({ platform: "android", physical: { ids: ["P1"] } }),
				waitMs: 70_000,
				pollMs: 10_000,
				now: () => at,
				sleep: async (ms) => {
					at += ms;
				},
				log: (line) => lines.push(line),
			})
		);
		expect(result.success).toBe(false);
		expect(lines).toHaveLength(3);
		expect(lines[0]).toContain("waiting");
		expect(lines[0]).toContain("P1");
		expect(lines[0]).toContain("offline");
		expect(lines[0]).toContain("1m10s");
		expect(lines[1]).toContain("still waiting");
	});

	test("waiting for any free device says so, never silently", async () => {
		let at = NOW;
		const lines: string[] = [];
		await claimDevices(
			input(fakeProvider([]), {
				request: request({ platform: "android", physical: {} }),
				waitMs: 10_000,
				pollMs: 10_000,
				now: () => at,
				sleep: async (ms) => {
					at += ms;
				},
				log: (line) => lines.push(line),
			})
		);
		expect(lines[0]).toContain("waiting");
	});

	test("an unauthorized phone is listed as skipped when nothing else is ready", async () => {
		const unauthorized = phone("P1", { physical: { platform: "android", transport: "usb", adbState: "unauthorized" } });
		const result = await claimDevices(
			input(fakeProvider([unauthorized]), { request: request({ platform: "android", physical: {} }) })
		);
		expect(!result.success && result.error).toContain("USB debugging");
	});

	test("an allowlist that matches nothing says so", async () => {
		const result = await claimDevices(
			input(fakeProvider([phone("P1")]), { request: request({ platform: "android", physical: { allow: ["P9"] } }) })
		);
		expect(!result.success && result.error).toContain("allowlist");
	});

	test("two claims get two different phones", async () => {
		const provider = fakeProvider([phone("P1"), phone("P2")]);
		const req = request({ platform: "android", physical: {} });
		const a = await claimDevices(input(provider, { request: req }));
		const b = await claimDevices(input(provider, { request: req, owner: other }));
		expect(a.success && b.success && [a.data.claimed[0]?.device.id, b.data.claimed[0]?.device.id].sort()).toEqual([
			"P1",
			"P2",
		]);
	});
});

describe("claimDevices: leftover conditions of a deleted lease", () => {
	test("a stale reclaim's conditions are undone before the device is returned, and the orphan is gone", async () => {
		const stale = store.insertLease(
			{ resource: { kind: "device", platform: "ios", id: "1", name: "warden-iphone-17-1" }, owner: other, ttlMs: 1000 },
			1
		);
		recordCondition(store, stale.id, "a11y", { contrast: "increased" }, 2);
		const provider = fakeProvider([sim("1", { state: "booted" })]);
		const cmds: string[][] = [];
		const exec: Exec = async (cmd) => {
			cmds.push([...cmd]);
			return { exitCode: 0, stdout: "", stderr: "" } satisfies ExecResult;
		};
		const result = await claimDevices(input(provider, { orphans: { exec, env: { WARDEN_HOME: dir } } }));
		expect(result.success && result.data.reclaimed).toEqual([stale.id]);
		expect(cmds).toContainEqual(["xcrun", "simctl", "ui", "1", "content_size", "large"]);
		expect(cmds).toContainEqual(["xcrun", "simctl", "ui", "1", "increase_contrast", "disabled"]);
		expect(store.db.query("SELECT COUNT(*) AS n FROM orphan_conditions").get()).toEqual({ n: 0 });
	});

	test("a failed reset is logged and the claim still succeeds, keeping the orphan", async () => {
		const stale = store.insertLease(
			{ resource: { kind: "device", platform: "ios", id: "1", name: "warden-iphone-17-1" }, owner: other, ttlMs: 1000 },
			1
		);
		recordCondition(store, stale.id, "a11y", { contrast: "increased" }, 2);
		const logs: string[] = [];
		const exec: Exec = async () => ({ exitCode: 1, stdout: "", stderr: "boom" });
		const result = await claimDevices(
			input(fakeProvider([sim("1", { state: "booted" })]), {
				orphans: { exec, env: { WARDEN_HOME: dir } },
				log: (l) => logs.push(l),
			})
		);
		expect(result.success).toBe(true);
		expect(logs.some((l) => l.includes("leftover condition not undone"))).toBe(true);
		expect(store.db.query("SELECT COUNT(*) AS n FROM orphan_conditions").get()).toEqual({ n: 1 });
	});

	test("the Keychain ACL shim a stale lease left on is switched off before the simulator is handed out", async () => {
		const stale = store.insertLease(
			{ resource: { kind: "device", platform: "ios", id: "1", name: "warden-iphone-17-1" }, owner: other, ttlMs: 1000 },
			1
		);
		const statePath = join(dir, "inject", "1", "state.json");
		mkdirSync(dirname(statePath), { recursive: true });
		writeFileSync(statePath, JSON.stringify({ seq: 4, keychainAcl: { enabled: true, generation: 2, itemsPath: "i" } }));
		const exec: Exec = async () => ({ exitCode: 0, stdout: "", stderr: "" });
		const result = await claimDevices(
			input(fakeProvider([sim("1", { state: "booted" })]), { orphans: { exec, env: { WARDEN_HOME: dir } } })
		);
		expect(result.success && result.data.reclaimed).toEqual([stale.id]);
		expect(JSON.parse(readFileSync(statePath, "utf8"))).toEqual({
			seq: 5,
			keychainAcl: { enabled: false, generation: 2, itemsPath: "i" },
		});
	});

	test("a claim with nothing orphaned runs no condition resets", async () => {
		const cmds: string[][] = [];
		const exec: Exec = async (cmd) => {
			cmds.push([...cmd]);
			return { exitCode: 0, stdout: "", stderr: "" };
		};
		await claimDevices(
			input(fakeProvider([sim("1", { state: "booted" })]), { orphans: { exec, env: { WARDEN_HOME: dir } } })
		);
		expect(cmds).toEqual([]);
	});
});

describe("claimDevices per-owner limit (LCTL-3)", () => {
	const devices = () => [sim("1", { state: "booted" }), sim("2", { state: "booted" }), sim("3", { state: "booted" })];

	test("unset limit never refuses", async () => {
		const provider = fakeProvider(devices());
		for (let i = 0; i < 3; i++) expect((await claimDevices(input(provider))).success).toBe(true);
	});

	test("a second claim over the limit fails REQUESTER_LIMIT naming the oldest lease", async () => {
		const provider = fakeProvider(devices());
		const first = await claimDevices(input(provider, { ownerLimit: 1 }));
		expect(first.success).toBe(true);
		if (!first.success) return;
		const leaseId = first.data.claimed[0]?.lease.id;
		const second = await claimDevices(input(provider, { ownerLimit: 1 }));
		expect(second.success).toBe(false);
		if (second.success) return;
		const parsed = parseClaimError(second.error);
		expect(parsed?.code).toBe("REQUESTER_LIMIT");
		expect(parsed?.message).toContain(`warden release ${leaseId}`);
		expect(store.listLeases()).toHaveLength(1);
	});

	test("another owner or platform is not counted", async () => {
		const provider = fakeProvider(devices());
		await claimDevices(input(provider, { ownerLimit: 1, owner: other }));
		expect((await claimDevices(input(provider, { ownerLimit: 1 }))).success).toBe(true);
	});

	test("a wrapper claim of count 2 under limit 1 is unaffected, and its legs share one claim", async () => {
		const provider = fakeProvider(devices());
		const both = await claimDevices(
			input(provider, { ownerLimit: 1, request: request({ count: 2 }), claimId: "wrap" })
		);
		expect(both.success).toBe(true);
		const leg = await claimDevices(input(provider, { ownerLimit: 1, claimId: "wrap" }));
		expect(leg.success).toBe(true);
		const other2 = await claimDevices(input(provider, { ownerLimit: 1 }));
		expect(!other2.success && parseClaimError(other2.error)?.code).toBe("REQUESTER_LIMIT");
	});

	test("a lease from an older binary without a claim id counts as one claim", async () => {
		const provider = fakeProvider(devices());
		store.insertLease(
			{ resource: { kind: "device", platform: "ios", id: "old", name: "old" }, owner, ttlMs: 60_000 },
			NOW
		);
		const result = await claimDevices(input(provider, { ownerLimit: 1 }));
		expect(!result.success && parseClaimError(result.error)?.code).toBe("REQUESTER_LIMIT");
	});

	test("with wait left the claim stores requester-limit, then succeeds once the other lease is released", async () => {
		const provider = fakeProvider(devices());
		const first = await claimDevices(input(provider, { ownerLimit: 1 }));
		expect(first.success).toBe(true);
		if (!first.success) return;
		const reasons: (string | undefined)[] = [];
		const logs: string[] = [];
		const result = await claimDevices(
			input(provider, {
				ownerLimit: 1,
				waitMs: 10 * 60_000,
				queueId: "lim",
				pidAlive: (pid) => pid === process.pid,
				log: (l) => logs.push(l),
				capacity: {
					budget: { memMb: 1_000_000, cpu: 4, maxUnits: Number.POSITIVE_INFINITY },
					config: {},
					hostInventory: async () => ok(provider.devices.map((d) => ({ ...d }))),
				},
				sleep: async () => {
					reasons.push(store.listQueue().find((e) => e.id === "lim")?.reason);
					store.deleteLeases(first.data.claimed.map((c) => c.lease.id));
				},
			})
		);
		expect(result.success).toBe(true);
		expect(reasons).toEqual(["requester-limit"]);
		expect(logs.some((l) => l.includes("[requester-limit]"))).toBe(true);
		expect(store.listQueue()).toEqual([]);
	});

	test("the leases of one claim carry its claim id, create placeholders included", async () => {
		const provider = fakeProvider([]);
		const result = await claimDevices(input(provider, { claimId: "abc" }));
		expect(result.success).toBe(true);
		expect(store.listLeases().map((l) => l.claimId)).toEqual(["abc"]);
	});
});

describe("claimDevices idempotency key", () => {
	const keyed = (provider: DeviceProvider, key: string, overrides: Partial<ClaimInput> = {}) =>
		input(provider, { idempotencyKey: key, ...overrides });
	const events = () => store.listEvents().map((e) => e.type);

	test("a repeat with the same key returns the same leases and takes no new device", async () => {
		const provider = fakeProvider([sim("1", { state: "booted" }), sim("2", { state: "booted" })]);
		const first = await claimDevices(keyed(provider, "k"));
		const before = events();
		const second = await claimDevices(keyed(provider, "k"));
		expect(first.success && second.success).toBe(true);
		if (!first.success || !second.success) return;
		expect(second.data.claimed.map((c) => c.lease.id)).toEqual(first.data.claimed.map((c) => c.lease.id));
		expect(second.data.claimed.map((c) => c.device.id)).toEqual(["1"]);
		expect(second.data.claimed[0]?.device.name).toBe(first.data.claimed[0]?.device.name);
		expect(second.data.claimed[0]?.action).toBe("reuse");
		expect(store.listLeases()).toHaveLength(1);
		expect(events()).toEqual(before);
	});

	test("a count of 2 repeats as the same two leases", async () => {
		const provider = fakeProvider([sim("1", { state: "booted" }), sim("2", { state: "booted" })]);
		const req = request({ count: 2 });
		const first = await claimDevices(keyed(provider, "k", { request: req }));
		const second = await claimDevices(keyed(provider, "k", { request: req }));
		expect(first.success && second.success).toBe(true);
		if (!first.success || !second.success) return;
		expect(second.data.claimed.map((c) => c.lease.id).sort()).toEqual(first.data.claimed.map((c) => c.lease.id).sort());
		expect(store.listLeases()).toHaveLength(2);
	});

	test("another owner with the same key claims an independent device", async () => {
		const provider = fakeProvider([sim("1", { state: "booted" }), sim("2", { state: "booted" })]);
		const a = await claimDevices(keyed(provider, "k"));
		const b = await claimDevices(keyed(provider, "k", { owner: other }));
		expect(a.success && b.success).toBe(true);
		if (!a.success || !b.success) return;
		expect(b.data.claimed[0]?.device.id).not.toBe(a.data.claimed[0]?.device.id);
	});

	test("a released claim's key is swept by the next claim once it is older than the ready timeout", async () => {
		const provider = fakeProvider([sim("1", { state: "booted" }), sim("2", { state: "booted" })]);
		const keys = () => store.db.query<{ key: string }, []>("SELECT key FROM claim_keys ORDER BY key").all();
		const first = await claimDevices(keyed(provider, "k1"));
		if (!first.success) throw new Error(first.error);
		store.deleteLeases(first.data.claimed.map((c) => c.lease.id));
		// a claim right after still leaves it (the retry window of a claim being set up)
		const second = await claimDevices(keyed(provider, "k2", { ttlMs: 60 * 60_000 }));
		if (!second.success) throw new Error(second.error);
		expect(keys().map((r) => r.key)).toEqual(["k1", "k2"]);
		// past the ready timeout it goes; k2's claim still holds its lease, so k2 stays and still repeats
		const later = NOW + 6 * 60_000;
		const third = await claimDevices(keyed(provider, "k2", { now: () => later, ttlMs: 60 * 60_000 }));
		if (!third.success) throw new Error(third.error);
		expect(third.data.claimed.map((c) => c.lease.id)).toEqual(second.data.claimed.map((c) => c.lease.id));
		expect(keys().map((r) => r.key)).toEqual(["k2"]);
	});

	test("sweepClaimKeys keeps a key whose claim is queued, and a young one", () => {
		const set = (key: string, claimId: string, at: number) =>
			store.setClaimKey({ ownerKey: "agent:a", key, claimId, platform: "ios", profile: "p", count: 1 }, at);
		set("old", "c-old", NOW - 10 * 60_000);
		set("young", "c-young", NOW - 60_000);
		set("queued", "c-queued", NOW - 10 * 60_000);
		store.enqueue({
			id: "q1",
			platform: "ios",
			profile: "p",
			units: 1,
			priority: 0,
			enqueuedAt: NOW - 10 * 60_000,
			heartbeatAt: NOW,
			owner: other,
			claimId: "c-queued",
		});
		expect(store.sweepClaimKeys(NOW, 5 * 60_000)).toBe(1);
		expect(store.getClaimKey("agent:a", "old")).toBeUndefined();
		expect(store.getClaimKey("agent:a", "young")).toBeDefined();
		expect(store.getClaimKey("agent:a", "queued")).toBeDefined();
	});

	test("the key is free again once the lease is released", async () => {
		const provider = fakeProvider([sim("1", { state: "booted" }), sim("2", { state: "booted" })]);
		const first = await claimDevices(keyed(provider, "k"));
		if (!first.success) throw new Error(first.error);
		store.deleteLeases(first.data.claimed.map((c) => c.lease.id));
		const again = await claimDevices(keyed(provider, "k"));
		expect(again.success).toBe(true);
		if (!again.success) return;
		expect(again.data.claimed[0]?.lease.id).not.toBe(first.data.claimed[0]?.lease.id);
		expect(store.listLeases()).toHaveLength(1);
	});

	test("a different request under the key fails and takes nothing", async () => {
		const provider = fakeProvider([sim("1", { state: "booted" }), sim("2", { state: "booted" })]);
		await claimDevices(keyed(provider, "k"));
		const clash = await claimDevices(keyed(provider, "k", { request: request({ profile: "iphone-air" }) }));
		expect(clash.success).toBe(false);
		if (clash.success) return;
		expect(clash.error).toContain("idempotency key k was used for a different request");
		expect(store.listLeases()).toHaveLength(1);
	});

	test("a failed claim frees its key", async () => {
		const provider = fakeProvider([sim("1")], { boot: "1" });
		expect((await claimDevices(keyed(provider, "k"))).success).toBe(false);
		const healthy = fakeProvider([sim("1", { state: "booted" })]);
		expect((await claimDevices(keyed(healthy, "k"))).success).toBe(true);
	});

	test("a repeat while the first claim is still starting waits, and fails when no wait is left", async () => {
		const provider = fakeProvider([sim("1", { state: "booted" }), sim("2", { state: "booted" })]);
		const inFlight = store.insertLease(
			{ resource: { kind: "device", platform: "ios", id: "1", name: "n" }, owner, ttlMs: 60_000, claimId: "c-first" },
			NOW
		);
		store.setClaimKey(
			{ ownerKey: ownerKeyOf(owner), key: "k", claimId: "c-first", platform: "ios", profile: "iphone-17", count: 1 },
			NOW
		);
		const second = await claimDevices(keyed(provider, "k"));
		expect(second.success).toBe(false);
		expect(second.success || second.error).toContain("still starting");
		expect(store.listLeases().map((l) => l.id)).toEqual([inFlight.id]);
		store.markClaimKeyReady("c-first");
		const third = await claimDevices(keyed(provider, "k"));
		expect(third.success && third.data.claimed[0]?.lease.id).toBe(inFlight.id);
	});

	test("without a key two claims take two devices", async () => {
		const provider = fakeProvider([sim("1", { state: "booted" }), sim("2", { state: "booted" })]);
		await claimDevices(input(provider));
		await claimDevices(input(provider));
		expect(store.listLeases()).toHaveLength(2);
	});
});

describe("claimDevices admission", () => {
	test("is asked under the lock with the plan's device and boot counts, the leases and the queue", async () => {
		const provider = fakeProvider([sim("1", { state: "booted" }), sim("2")]);
		const views: AdmissionView[] = [];
		const result = await claimDevices(
			input(provider, {
				request: request({ count: 2, max: 2 }),
				admission: (view) => {
					views.push(view);
					return undefined;
				},
			})
		);
		expect(result.success).toBe(true);
		expect(views).toHaveLength(1);
		expect(views[0]).toMatchObject({ devices: 2, boots: 1, now: NOW, leases: [], queue: [] });
	});

	test("hold waits with a device-limit queue row, then fails NO_CAPACITY with the hold's reason", async () => {
		let now = NOW;
		const provider = fakeProvider([sim("1", { state: "booted" })]);
		const seen: string[][] = [];
		const result = await claimDevices(
			input(provider, {
				now: () => now,
				waitMs: 5_000,
				pidAlive: (pid) => pid === process.pid,
				sleep: async (ms) => {
					now += ms;
				},
				capacity: {
					budget: { memMb: 1_000_000, cpu: 4, maxUnits: Number.POSITIVE_INFINITY },
					config: {},
					hostInventory: async () => ok(provider.devices.map((d) => ({ ...d }))),
				},
				admission: (view) => {
					seen.push(view.queue.map((q) => `${q.id === view.queueId ? "own" : "other"}:${q.reason}`));
					return { kind: "hold", reason: "host-load", message: "the runner is busy" };
				},
			})
		);
		expect(result.success).toBe(false);
		if (result.success) return;
		expect(parseClaimError(result.error)).toMatchObject({ code: "NO_CAPACITY", capacityReason: "host-load" });
		expect(result.error).toContain("the runner is busy");
		expect(seen[1]).toEqual(["own:device-limit"]);
		expect(store.listLeases()).toEqual([]);
		expect(store.listQueue()).toEqual([]);
	});

	test("with no capacity gate a held claim still keeps its queue row, so others see it is first", async () => {
		let now = NOW;
		const provider = fakeProvider([sim("1", { state: "booted" })]);
		const seen: { own: string[]; enqueuedAt: number }[] = [];
		const result = await claimDevices(
			input(provider, {
				now: () => now,
				waitMs: 5_000,
				pidAlive: (pid) => pid === process.pid,
				sleep: async (ms) => {
					now += ms;
				},
				admission: (view) => {
					const own = view.queue.filter((q) => q.id === view.queueId).map((q) => `${q.reason}:${q.units}`);
					seen.push({ own, enqueuedAt: view.enqueuedAt });
					return { kind: "hold", reason: "cpu-budget", message: "the cap is reached" };
				},
			})
		);
		expect(result.success).toBe(false);
		if (result.success) return;
		expect(parseClaimError(result.error)).toMatchObject({ code: "NO_CAPACITY", capacityReason: "cpu-budget" });
		expect(seen[1]).toEqual({ own: ["device-limit:0"], enqueuedAt: NOW });
		expect(store.listLeases()).toEqual([]);
		expect(store.listQueue()).toEqual([]);
	});

	test("a hold that lifts lets the claim through", async () => {
		const provider = fakeProvider([sim("1", { state: "booted" })]);
		let calls = 0;
		const result = await claimDevices(
			input(provider, {
				waitMs: 5_000,
				admission: () =>
					calls++ === 0 ? { kind: "hold", reason: "cpu-budget", message: "the cap is reached" } : undefined,
			})
		);
		expect(result.success).toBe(true);
		expect(calls).toBe(2);
		expect(store.listLeases()).toHaveLength(1);
		expect(store.listQueue()).toEqual([]);
	});

	test("refuse ends the claim at once with the message and takes nothing", async () => {
		const provider = fakeProvider([sim("1", { state: "booted" })]);
		const result = await claimDevices(
			input(provider, { waitMs: 60_000, admission: () => ({ kind: "refuse", message: "not now" }) })
		);
		expect(result).toEqual({ success: false, error: "not now" });
		expect(store.listLeases()).toEqual([]);
		expect(provider.calls).toEqual([]);
	});

	test("a repeat under an idempotency key returns its leases without asking", async () => {
		const provider = fakeProvider([sim("1", { state: "booted" })]);
		const first = await claimDevices(input(provider, { idempotencyKey: "k1", claimId: "c1" }));
		expect(first.success).toBe(true);
		let asked = 0;
		const again = await claimDevices(
			input(provider, {
				idempotencyKey: "k1",
				claimId: "c2",
				admission: () => {
					asked++;
					return { kind: "refuse", message: "no" };
				},
			})
		);
		expect(again.success).toBe(true);
		expect(asked).toBe(0);
	});
});
