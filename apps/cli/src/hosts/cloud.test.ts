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
}): RelayHostCapacity {
	return {
		enforced: true,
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

const cloudRunner = (name: string, more: Partial<RelayHost> = {}): RelayHost =>
	runner(name, { provider: "namespace", os: "darwin", managed: { state: "online" }, ...more });

describe("operating system and cloud instance", () => {
	test("iOS needs a Mac; a runner that reports no os is one only when self-hosted", () => {
		expect(unusableWhy(runner("old"), "ios")).toBeUndefined();
		expect(unusableWhy(runner("tux", { os: "linux" }), "ios")).toContain("Mac");
		expect(unusableWhy(runner("tux", { os: "linux" }), "android")).toBeUndefined();
		expect(unusableWhy(cloudRunner("c", { os: undefined }), "ios")).toContain("operating system");
	});

	test("Android on a cloud runner needs Linux", () => {
		expect(unusableWhy(cloudRunner("c"), "android")).toContain("Linux");
		expect(unusableWhy(cloudRunner("c", { os: "linux" }), "android")).toBeUndefined();
	});

	test("a cloud runner that is not online is never picked", () => {
		for (const state of ["requested", "creating", "booting", "draining", "stopping", "stopped", "failed"] as const) {
			expect(unusableWhy(cloudRunner("c", { managed: { state } }), "ios")).toContain(state);
		}
		expect(unusableWhy(cloudRunner("c", { managed: undefined }), "ios")).toBeDefined();
		expect(unusableWhy(cloudRunner("c", { status: "offline" }), "ios")).toBe("offline");
	});

	test("anything a newer server says that this version does not know: update warden", () => {
		const newer: Array<Partial<RelayHost>> = [
			{ provider: "unknown" },
			{ os: "unknown" },
			{ arch: "unknown" },
			{ managed: { state: "unknown" } },
		];
		for (const more of newer) expect(unusableWhy(cloudRunner("c", more), "ios")).toContain("update warden");
	});

	test("auto ranks your own runners before cloud ones, whatever their room", () => {
		const picked = pickAutoRunner(
			[cloudRunner("a-cloud", { capacity: stat({}) }), runner("z-own", { capacity: stat({ units: 4 }) })],
			"ios"
		);
		expect(picked.kind === "picked" ? picked.ranked.map((h) => h.name) : []).toEqual(["z-own", "a-cloud"]);
	});

	test("the record of a cloud runner says so", () => {
		expect(cloudRecord("c", cloudRunner("c"), { apiUrl: "https://api" }, 5).managed).toBe(true);
		expect(cloudRecord("m", runner("m"), { apiUrl: "https://api" }, 5).managed).toBeUndefined();
	});
});
