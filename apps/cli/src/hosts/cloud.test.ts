import { describe, expect, test } from "bun:test";
import type { RelayHost, RelayHostCapacity } from "../remote/api.types";
import { cloudRecord, findRunner, pickAutoRunner, pickRelayHost, runnerFreeSlots, unusableWhy } from "./cloud";

const hosts: RelayHost[] = [
	{ id: "h1", name: "mini", status: "online", expiresAt: 9_000 },
	{ id: "h2", name: "studio", status: "offline" },
];

describe("pickRelayHost", () => {
	test("--host-id wins, then the name, then the only one", () => {
		expect(pickRelayHost(hosts, "anything", "h2")).toEqual({ success: true, data: hosts[1] });
		expect(pickRelayHost(hosts, "mini", undefined)).toEqual({ success: true, data: hosts[0] });
		expect(pickRelayHost([hosts[1] as RelayHost], "ci", undefined)).toEqual({ success: true, data: hosts[1] });
	});

	test("none, unknown id and ambiguous name each say what to do", () => {
		const none = pickRelayHost([], "ci", undefined);
		expect(none.success ? "" : none.error).toContain("warden host enroll");
		const unknown = pickRelayHost(hosts, "ci", "zz");
		expect(unknown.success ? "" : unknown.error).toContain("h1 (mini), h2 (studio)");
		const ambiguous = pickRelayHost(hosts, "ci", undefined);
		expect(ambiguous.success ? "" : ambiguous.error).toContain("--host-id");
	});
});

describe("cloudRecord", () => {
	test("relay, pin and the hosted session's end; no ssh to speak of", () => {
		const host = hosts[0] as RelayHost;
		expect(cloudRecord("ci", host, { apiUrl: "https://api", account: "work", organization: "org1" }, 5)).toEqual({
			name: "ci",
			ssh: { hostname: "relay" },
			relay: { apiUrl: "https://api", hostId: "h1", account: "work", organization: "org1" },
			expiresAt: 9_000,
			addedAt: 5,
		});
		expect(cloudRecord("ci", hosts[1] as RelayHost, { apiUrl: "https://api" }, 5)).toEqual({
			name: "ci",
			ssh: { hostname: "relay" },
			relay: { apiUrl: "https://api", hostId: "h2" },
			addedAt: 5,
		});
	});

	test("whether it can be dialled right now is not recorded", () => {
		const host: RelayHost = { id: "h9", name: "mini", status: "online", network: "tailnet", direct: "ready" };
		expect(cloudRecord("mini", host, { apiUrl: "https://api" }, 5).relay).toEqual({
			apiUrl: "https://api",
			hostId: "h9",
			network: "tailnet",
		});
	});

	test("keeps the runner's relay URL (the dial goes there, never to the API)", () => {
		const host: RelayHost = { id: "h9", name: "mini", status: "online", relayUrl: "wss://relay.test" };
		expect(cloudRecord("mini", host, { apiUrl: "https://api" }, 5).relay).toEqual({
			apiUrl: "https://api",
			hostId: "h9",
			relayUrl: "wss://relay.test",
		});
	});
});

function stat(over: {
	booted?: number;
	units?: number;
	cpu?: number;
	maxUnits?: number | null;
	mem?: number | null;
	blockedIos?: "ram-budget" | null;
	enforced?: boolean;
}): RelayHostCapacity {
	return {
		enforced: over.enforced ?? true,
		host: { totalMemGb: 32, perfCores: 8, effCores: 4 },
		budget: { memMb: 20_000, cpu: over.cpu ?? 4.8, maxUnits: over.maxUnits ?? null },
		usage: { memMb: 1000, units: over.units ?? 0, ios: { booted: over.booted ?? 0 }, android: { booted: 0 } },
		pressure: "normal",
		blocked: { ios: over.blockedIos ?? null, android: null },
		queue: { depth: 0, byReason: {} },
		measured: { memUsedPct: over.mem === undefined ? 40 : over.mem, cpuUsedPct: 10 },
		activeOwners: 0,
	};
}

const runner = (name: string, more: Partial<RelayHost> = {}): RelayHost => ({
	id: `id-${name}`,
	name,
	status: "online",
	relayUrl: "wss://relay.test",
	...more,
});

describe("findRunner", () => {
	test("the exact name only: never the only runner under another name", () => {
		const list = [runner("mini")];
		expect(findRunner(list, "mini")?.id).toBe("id-mini");
		expect(findRunner(list, "typo")).toBeUndefined();
	});
});

describe("--host auto", () => {
	test("free slots (at least): the policy cap and the cpu budget, whichever is tighter", () => {
		expect(runnerFreeSlots(runner("a", { capacity: stat({ units: 1, cpu: 4.8 }) }))).toBe(3);
		expect(
			runnerFreeSlots(
				runner("a", {
					capacity: stat({ booted: 2, units: 2, cpu: 4.8 }),
					policy: { maxDevices: 3, maxMemPct: null, maxCpuPct: null, exclusive: false },
				})
			)
		).toBe(1);
		expect(runnerFreeSlots(runner("a", { capacity: stat({ units: 1, maxUnits: 2 }) }))).toBe(1);
		expect(runnerFreeSlots(runner("a"))).toBeUndefined();
	});

	test("an iOS claim skips a runner that is not a Mac; one whose API names no OS counts as a Mac", () => {
		const linux = runner("linux", { os: "linux", capacity: stat({}) });
		const mac = runner("mac", { os: "darwin", capacity: stat({ units: 4 }) });
		expect(unusableWhy(linux, "ios")).toBe("runs Android emulators only");
		expect(unusableWhy(linux, "android")).toBeUndefined();
		expect(unusableWhy(runner("older"), "ios")).toBeUndefined();
		expect(pickAutoRunner([linux, mac], "ios")).toMatchObject({ kind: "picked", host: { name: "mac" } });
		expect(pickAutoRunner([linux, mac], "android")).toMatchObject({ kind: "picked", host: { name: "linux" } });
	});

	test("online over offline; paused and blocked for the platform are skipped", () => {
		const list = [
			runner("off", { status: "offline", capacity: stat({}) }),
			runner("paused", { status: "paused", capacity: stat({}) }),
			runner("full", { capacity: stat({ blockedIos: "ram-budget" }) }),
			runner("ok", { capacity: stat({ units: 4 }) }),
		];
		const picked = pickAutoRunner(list, "ios");
		expect(picked.kind === "picked" && picked.host.name).toBe("ok");
		const android = pickAutoRunner(list, "android");
		expect(android.kind === "picked" && android.host.name).toBe("full");
	});

	test("a runner that does not enforce its budget is usable whatever it reports as blocked", () => {
		const full = runner("full", { capacity: stat({ blockedIos: "ram-budget", enforced: false }) });
		expect(unusableWhy(full, "ios")).toBeUndefined();
		expect(pickAutoRunner([full], "ios")).toMatchObject({ kind: "picked", host: { name: "full" } });
	});

	test("a Tailscale only runner that cannot be reached is skipped, and says why", () => {
		const free = stat({});
		const list = [
			runner("off-tailnet", { network: "tailnet", direct: "no_address", capacity: free }),
			runner("silent", { network: "tailnet", direct: "update_required", capacity: free }),
			runner("busy", { network: "tailnet", direct: "ready", capacity: stat({ units: 4 }) }),
		];
		const picked = pickAutoRunner(list, "ios");
		expect(picked.kind === "picked" && picked.ranked.map((h) => h.name)).toEqual(["busy"]);
		expect(pickAutoRunner(list.slice(0, 2), "ios")).toEqual({
			kind: "none",
			reasons: [
				{ name: "off-tailnet", why: "has reported no Tailscale address (warden host doctor on it says why)" },
				{ name: "silent", why: "has not reported Tailscale yet (if this lasts, update warden on it)" },
			],
		});
	});

	test("a runner past its organization's limit is skipped, however free it is, and says why", () => {
		const list = [
			runner("extra", { overLimit: true, capacity: stat({}) }),
			runner("busy", { capacity: stat({ units: 4 }) }),
		];
		expect(pickAutoRunner(list, "ios")).toMatchObject({ kind: "picked", host: { name: "busy" } });
		expect(pickAutoRunner(list.slice(0, 1), "android")).toEqual({
			kind: "none",
			reasons: [{ name: "extra", why: "over the runner limit without a Pro or Team plan" }],
		});
	});

	test("direct says nothing about a relayed runner, one from an older API, or one that is offline", () => {
		expect(unusableWhy(runner("relayed", { direct: "no_address" }), "ios")).toBeUndefined();
		expect(unusableWhy(runner("older", { network: "tailnet" }), "ios")).toBeUndefined();
		const off = runner("off", { status: "offline", network: "tailnet", direct: "no_address" });
		expect(unusableWhy(off, "ios")).toBe("offline");
	});

	test("most free slots, then the lowest RAM %, then the name; no stat yet is usable but last", () => {
		const list = [
			runner("zeta", { capacity: stat({ units: 1, mem: 30 }) }),
			runner("alpha", { capacity: stat({ units: 1, mem: 30 }) }),
			runner("busy", { capacity: stat({ units: 3, mem: 5 }) }),
			runner("hot", { capacity: stat({ units: 1, mem: 80 }) }),
			runner("fresh"),
		];
		const order = () => {
			const r = pickAutoRunner(list, "ios");
			return r.kind === "picked" ? r.ranked.map((h) => h.name) : [];
		};
		expect(order()).toEqual(["alpha", "zeta", "hot", "busy", "fresh"]);
		expect(pickAutoRunner([runner("fresh")], "ios")).toMatchObject({ kind: "picked", host: { name: "fresh" } });
	});

	test("nothing usable: one reason per runner", () => {
		const list = [
			runner("off", { status: "offline" }),
			runner("new", { status: "pending" }),
			runner("paused", { status: "paused" }),
			runner("full", { capacity: stat({ blockedIos: "ram-budget" }) }),
		];
		const r = pickAutoRunner(list, "ios");
		expect(r.kind).toBe("none");
		if (r.kind !== "none") return;
		expect(r.reasons).toEqual([
			{ name: "off", why: "offline" },
			{ name: "new", why: "not connected yet" },
			{ name: "paused", why: "paused by an organization admin" },
			{ name: "full", why: "at capacity for ios (ram-budget)" },
		]);
		expect(pickAutoRunner([], "ios")).toEqual({ kind: "none", reasons: [] });
		expect(unusableWhy(runner("ok"), "ios")).toBeUndefined();
	});

	test("the device cap counts relay callers' devices only: at the cap here, a runner is ranked lower, never skipped", () => {
		const cap = (maxDevices: number) => ({ maxDevices, maxMemPct: null, maxCpuPct: null, exclusive: false });
		const capped = runner("capped", { capacity: stat({ booted: 2, units: 2, mem: 5 }), policy: cap(2) });
		expect(unusableWhy(capped, "ios")).toBeUndefined();
		expect(pickAutoRunner([capped], "ios")).toMatchObject({ kind: "picked", host: { name: "capped" } });
		const list = [
			capped,
			runner("roomy", { capacity: stat({ booted: 1, units: 3, mem: 90 }), policy: cap(4) }),
			runner("over", { capacity: stat({ booted: 3, units: 0, mem: 5 }), policy: cap(2) }),
			runner("fresh"),
		];
		const r = pickAutoRunner(list, "ios");
		expect(r.kind === "picked" ? r.ranked.map((h) => h.name) : []).toEqual(["roomy", "over", "capped", "fresh"]);
	});
});
