import { describe, expect, test } from "bun:test";
import { firstUsable, type PlaceOption, parsePlaces, placesFor } from "./places.ts";

const runner = (name: string, extra: Record<string, unknown> = {}) => ({
	id: `h-${name}`,
	name,
	status: "online",
	relayed: true,
	version: "1.2.0",
	managed: false,
	unusable: {},
	...extra,
});

const doc = {
	hosts: {
		hosts: [
			{ name: "desk", ssh: { hostname: "10.0.0.4" } },
			{ name: "mini-here", ssh: { hostname: "relay" }, relay: { hostId: "h-mini" } },
		],
		runners: [
			runner("mini", { local: "mini-here" }),
			runner("linux-box", { unusable: { ios: "runs Android emulators only" } }),
			runner("warden-mac-1", { managed: true, unusable: { android: "has no Android emulators" } }),
		],
	},
	billing: { billing: { ratePerMinuteUsd: 0.2, macRatePerMinuteUsd: 0.1 } },
};

const ids = (options: PlaceOption[]) => options.map((o) => o.id);

describe("placesFor", () => {
	test("iOS on a Mac: here, your runners, or a Warden Mac", () => {
		const p = placesFor("ios", "macos", parsePlaces(doc));
		expect(p.local).toMatchObject({ title: "This Mac", place: { kind: "local" } });
		expect(ids(p.runners)).toEqual(["any-runner", "runner:desk", "runner:mini-here", "runner:linux-box"]);
		expect(ids(p.cloud)).toEqual(["warden-mac"]);
	});

	test("a runner goes by its local name, once, and says why it cannot take the platform", () => {
		const { runners } = placesFor("ios", "macos", parsePlaces(doc));
		expect(runners.find((r) => r.id === "runner:mini-here")?.place).toEqual({ kind: "runner", name: "mini-here" });
		expect(runners.find((r) => r.id === "runner:linux-box")?.disabled).toBe("runs Android emulators only");
	});

	test("iOS off a Mac has nowhere here to run", () => {
		for (const os of ["windows", "linux"] as const) {
			expect(placesFor("ios", os, parsePlaces(doc)).local).toBeUndefined();
		}
	});

	test("Android runs here on every OS, on a runner, or hosted; never on a Warden Mac", () => {
		const p = placesFor("android", "windows", parsePlaces(doc));
		expect(p.local?.title).toBe("This PC");
		expect(ids(p.cloud)).toEqual(["hosted"]);
		expect(p.runners.find((r) => r.id === "runner:linux-box")?.disabled).toBeUndefined();
	});

	test("a hosted device is offered on Linux too: the app plays it itself", () => {
		for (const os of ["linux", "windows", "macos"] as const)
			expect(placesFor("android", os, parsePlaces(doc)).cloud[0]?.disabled).toBeUndefined();
	});

	test("what costs money says so, with the price when it is known", () => {
		expect(placesFor("ios", "macos", parsePlaces(doc)).cloud[0]?.detail).toContain("$0.10 a minute");
		expect(placesFor("android", "macos", parsePlaces(doc)).cloud[0]?.detail).toContain("$0.20 a minute");
		const unpriced = placesFor("ios", "macos", parsePlaces({ ...doc, billing: null }));
		expect(unpriced.cloud[0]?.detail).toContain("billed per minute");
		const any = placesFor("ios", "macos", parsePlaces(doc)).runners.find((r) => r.id === "any-runner");
		expect(any?.detail).toContain("Warden Mac");
	});

	test("any runner is offered only when there is a choice of usable ones", () => {
		const one = { hosts: { hosts: [], runners: [runner("mini")] }, billing: null };
		expect(ids(placesFor("ios", "macos", parsePlaces(one)).runners)).toEqual(["runner:mini"]);
	});

	test("signed out: the cloud is off and says how to sign in; ssh hosts still work", () => {
		const out = {
			hosts: {
				hosts: [doc.hosts.hosts[0]],
				runners: [],
				runnersUnavailable: "your organization's runners: run warden login",
			},
			billing: null,
		};
		const p = placesFor("ios", "windows", parsePlaces(out));
		expect(ids(p.runners)).toEqual(["runner:desk"]);
		expect(p.cloud[0]?.disabled).toContain("warden login");
		expect(p.runnersUnavailable).toBe("run warden login");
	});

	test("an older CLI's rows (no managed, no unusable) fall back to the status", () => {
		const old = { id: "h", name: "old", status: "offline", relayed: true, version: null };
		const p = placesFor("ios", "macos", parsePlaces({ hosts: { hosts: [], runners: [old] }, billing: null }));
		expect(p.runners[0]?.disabled).toBe("offline");
	});

	test("not read yet, or not a document: this machine is still on offer", () => {
		expect(placesFor("ios", "macos", parsePlaces(null)).local).toBeDefined();
	});
});

describe("firstUsable", () => {
	test("never preselects what can cost money", () => {
		const ios = placesFor("ios", "windows", parsePlaces(doc));
		expect(firstUsable(ios.runners)?.id).toBe("runner:desk");
		expect(firstUsable(ios.cloud)).toBeUndefined();
		const two = { hosts: { hosts: [], runners: [runner("a"), runner("b")] }, billing: null };
		expect(firstUsable(placesFor("android", "linux", parsePlaces(two)).runners)?.id).toBe("any-runner");
	});

	test("skips what is disabled; none when all are", () => {
		const { runners } = placesFor("ios", "macos", parsePlaces(doc));
		expect(firstUsable([...runners].reverse())?.id).toBe("runner:mini-here");
		expect(firstUsable(runners.map((r) => ({ ...r, disabled: "no" })))).toBeUndefined();
	});
});
