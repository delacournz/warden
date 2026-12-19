import { describe, expect, test } from "bun:test";
import { err, ok } from "@delacour/warden-types/result";
import type { InstallMode } from "./app-option.schema";
import { type EasStepOutcome, type InstalledApp, type ResolveSource, type ResolveSteps, resolveApp } from "./resolve";

type World = {
	installedHash?: string;
	onDevice?: boolean;
	cache?: string;
	legacy?: string;
	eas?: EasStepOutcome | "error" | "skip";
	build?: string | "error" | "skip";
	/** cache filled by another process while we waited for the lock */
	filledWhileLocked?: string;
	device?: boolean;
	installMode?: InstallMode;
	/** the installed app matches the cached build; undefined = the device has no `matches` step */
	matches?: boolean;
	/** `reset` fails */
	resetFails?: boolean;
};

function steps(world: World) {
	const calls: string[] = [];
	let cache = world.cache;
	let locked = false;
	const s: ResolveSteps = {
		hash: "H",
		cached: () => {
			calls.push("cached");
			return cache;
		},
		legacy: async () => {
			calls.push("legacy");
			if (world.legacy) cache = world.legacy;
			return ok(world.legacy);
		},
		lock: async (fn) => {
			calls.push("lock");
			locked = true;
			if (world.filledWhileLocked) cache = world.filledWhileLocked;
			try {
				return await fn();
			} finally {
				locked = false;
			}
		},
		log: () => {},
		...(world.installMode !== undefined ? { installMode: world.installMode } : {}),
	};
	const eas = world.eas;
	if (eas !== "skip") {
		s.eas = async () => {
			calls.push(`eas${locked ? "(locked)" : ""}`);
			if (eas === "error") return err("boom");
			return ok(eas ?? { kind: "miss", reason: "none" });
		};
	}
	if (world.build !== "skip") {
		s.build = async () => {
			calls.push(`build${locked ? "(locked)" : ""}`);
			if (world.build === "error" || world.build === undefined) return err("xcodebuild failed");
			return ok({ kind: "built" as const, path: world.build });
		};
	}
	if (world.device !== false) {
		s.device = {
			installedHash: () => world.installedHash,
			confirm: async () => {
				calls.push("confirm");
				return ok(world.onDevice ? { present: true, container: "/dev/App.app" } : { present: false });
			},
			...(world.matches === undefined
				? {}
				: {
						matches: async (path: string, installed: InstalledApp) => {
							calls.push(`matches ${path} in ${installed.container}`);
							return ok(world.matches === true);
						},
					}),
			uninstall: async () => {
				calls.push("uninstall");
				return ok(undefined);
			},
			reset: async () => {
				calls.push("reset");
				return world.resetFails ? err("pm clear failed") : ok(undefined);
			},
			install: async (path) => {
				calls.push(`install ${path}`);
				return ok(undefined);
			},
		};
	}
	return { s, calls };
}

type Row = { name: string; world: World; source: ResolveSource | "error"; appPath?: string; calls: string[] };

const rows: Row[] = [
	{
		name: "1 installed at hash + confirmed → skip install",
		world: { installedHash: "H", onDevice: true, cache: "/c/A.app" },
		source: "installed",
		appPath: "/c/A.app",
		calls: ["confirm", "cached"],
	},
	{
		name: "1 installed record but app gone → reinstall from cache",
		world: { installedHash: "H", onDevice: false, cache: "/c/A.app" },
		source: "cache",
		calls: ["confirm", "cached", "install /c/A.app"],
	},
	{
		name: "1 installed + confirmed + matches the cached build → skip install",
		world: { installedHash: "H", onDevice: true, cache: "/c/A.app", matches: true },
		source: "installed",
		appPath: "/c/A.app",
		calls: ["confirm", "cached", "matches /c/A.app in /dev/App.app", "cached"],
	},
	{
		name: "1 installed but differs from the cached build → reinstall",
		world: { installedHash: "H", onDevice: true, cache: "/c/A.app", matches: false },
		source: "cache",
		calls: ["confirm", "cached", "matches /c/A.app in /dev/App.app", "cached", "install /c/A.app"],
	},
	{
		name: "1 installed, cache pruned → nothing to compare, trust the record",
		world: { installedHash: "H", onDevice: true, matches: false },
		source: "installed",
		appPath: "",
		calls: ["confirm", "cached", "cached"],
	},
	{
		name: "1 installed at another hash → reinstall (no confirm needed)",
		world: { installedHash: "OLD", cache: "/c/A.app" },
		source: "cache",
		calls: ["cached", "install /c/A.app"],
	},
	{
		name: "2 cache hit → install",
		world: { cache: "/c/A.app" },
		source: "cache",
		calls: ["cached", "install /c/A.app"],
	},
	{
		name: "3 legacy import → install",
		world: { legacy: "/c/L.app" },
		source: "cache",
		calls: ["cached", "legacy", "install /c/L.app"],
	},
	{
		name: "lock waiter: cache filled by the holder → no EAS/build",
		world: { filledWhileLocked: "/c/W.app" },
		source: "cache",
		calls: ["cached", "legacy", "lock", "cached", "install /c/W.app"],
	},
	{
		name: "4 EAS hit (under lock)",
		world: { eas: { kind: "hit", path: "/c/E.app" } },
		source: "eas",
		calls: ["cached", "legacy", "lock", "cached", "eas(locked)", "install /c/E.app"],
	},
	{
		name: "5 EAS miss → local build (under lock)",
		world: { eas: { kind: "miss", reason: "none" }, build: "/c/B.app" },
		source: "build",
		calls: ["cached", "legacy", "lock", "cached", "eas(locked)", "build(locked)", "install /c/B.app"],
	},
	{
		name: "--no-eas → straight to local build",
		world: { eas: "skip", build: "/c/B.app" },
		source: "build",
		calls: ["cached", "legacy", "lock", "cached", "build(locked)", "install /c/B.app"],
	},
	{
		name: "--no-eas --no-build on a miss → error",
		world: { eas: "skip", build: "skip" },
		source: "error",
		calls: ["cached", "legacy", "lock", "cached"],
	},
	{
		name: "EAS miss + --no-build → error",
		world: { build: "skip" },
		source: "error",
		calls: ["cached", "legacy", "lock", "cached", "eas(locked)"],
	},
	{
		name: "local build failure → error, nothing installed",
		world: { build: "error" },
		source: "error",
		calls: ["cached", "legacy", "lock", "cached", "eas(locked)", "build(locked)"],
	},
	{
		name: "installMode reinstall: installed at the same hash is not enough → uninstall, then install",
		world: { installedHash: "H", onDevice: true, cache: "/c/A.app", installMode: "reinstall" },
		source: "cache",
		calls: ["cached", "uninstall", "install /c/A.app"],
	},
	{
		name: "installMode reinstall: still goes through EAS/build on a cache miss, uninstalling just before the install",
		world: { eas: { kind: "miss", reason: "none" }, build: "/c/B.app", installMode: "reinstall" },
		source: "build",
		calls: ["cached", "legacy", "lock", "cached", "eas(locked)", "build(locked)", "uninstall", "install /c/B.app"],
	},
	{
		name: "installMode reinstall without a device → artifact only, nothing uninstalled",
		world: { device: false, cache: "/c/A.app", installMode: "reinstall" },
		source: "cache",
		calls: ["cached"],
	},
	{
		name: "installMode clean: installed at the same hash → reset its data, no install",
		world: { installedHash: "H", onDevice: true, cache: "/c/A.app", installMode: "clean" },
		source: "installed",
		appPath: "/c/A.app",
		calls: ["confirm", "cached", "reset"],
	},
	{
		name: "installMode clean: another hash → install over it, then reset (no uninstall)",
		world: { installedHash: "OLD", onDevice: true, cache: "/c/A.app", installMode: "clean" },
		source: "cache",
		calls: ["cached", "install /c/A.app", "reset"],
	},
	{
		name: "installMode clean: the reset fails → fall back to uninstall + install",
		world: { installedHash: "H", onDevice: true, cache: "/c/A.app", installMode: "clean", resetFails: true },
		source: "cache",
		calls: ["confirm", "cached", "reset", "cached", "uninstall", "install /c/A.app"],
	},
	{
		name: "installMode clean: the reset after a fresh install fails → uninstall + install again",
		world: { cache: "/c/A.app", installMode: "clean", resetFails: true },
		source: "cache",
		calls: ["cached", "install /c/A.app", "reset", "uninstall", "install /c/A.app"],
	},
	{
		name: "installMode clean without a device → artifact only",
		world: { device: false, cache: "/c/A.app", installMode: "clean" },
		source: "cache",
		calls: ["cached"],
	},
	{
		name: "no device → resolve the artifact only",
		world: { device: false, cache: "/c/A.app" },
		source: "cache",
		calls: ["cached"],
	},
];

describe("resolveApp decision table", () => {
	for (const row of rows) {
		test(row.name, async () => {
			const { s, calls } = steps(row.world);
			const res = await resolveApp(s);
			if (row.source === "error") {
				expect(res.success).toBe(false);
			} else {
				if (!res.success) throw new Error(res.error);
				expect(res.data.source).toBe(row.source);
				expect(res.data.hash).toBe("H");
				expect(res.data.installed).toBe(row.world.device !== false);
				if (row.appPath) expect(res.data.appPath).toBe(row.appPath);
			}
			expect(calls).toEqual(row.calls);
		});
	}

	test("install failure is an error", async () => {
		const { s } = steps({ cache: "/c/A.app" });
		if (s.device) s.device.install = async () => err("simctl install failed");
		const res = await resolveApp(s);
		expect(res).toEqual({ success: false, error: "simctl install failed" });
	});

	test("installMode reinstall: an uninstall failure stops before the install", async () => {
		const { s, calls } = steps({ cache: "/c/A.app", installMode: "reinstall" });
		if (s.device) s.device.uninstall = async () => err("simctl uninstall failed");
		const res = await resolveApp(s);
		expect(res).toEqual({ success: false, error: "simctl uninstall failed" });
		expect(calls.some((c) => c.startsWith("install"))).toBe(false);
	});

	test("error message lists what was skipped", async () => {
		const { s } = steps({ eas: "skip", build: "skip" });
		const res = await resolveApp(s);
		expect(res.success).toBe(false);
		if (!res.success)
			expect(res.error).toBe("no build for fingerprint H: EAS skipped; local build skipped (--no-build)");
	});

	test("a skip reason replaces the --no-build text", async () => {
		const { s } = steps({ eas: "skip", build: "skip" });
		s.buildSkipped = "local iOS build needs macOS";
		const res = await resolveApp(s);
		expect(res.success).toBe(false);
		if (!res.success) expect(res.error).toBe("no build for fingerprint H: EAS skipped; local iOS build needs macOS");
	});
});

describe("resolveApp phases", () => {
	async function phasesOf(world: World, tweak: (s: ResolveSteps) => void = () => {}): Promise<string[]> {
		const { s } = steps(world);
		const seen: string[] = [];
		s.onPhase = (p) => seen.push(p.phase);
		tweak(s);
		await resolveApp(s);
		return seen;
	}

	test("installing is reported only when an install runs, then ready", async () => {
		expect(await phasesOf({ cache: "/c/A.app" })).toEqual(["installing", "ready"]);
	});

	test("an app already on the device is ready without installing", async () => {
		expect(await phasesOf({ installedHash: "H", onDevice: true, cache: "/c/A.app" })).toEqual(["ready"]);
	});

	test("no device: nothing installs", async () => {
		expect(await phasesOf({ cache: "/c/A.app", device: false })).toEqual(["ready"]);
	});

	test("a failed resolve never says ready", async () => {
		expect(await phasesOf({ build: "error" })).toEqual([]);
	});

	test("a second device on the same flight key waits", async () => {
		const first = steps({ build: "/c/A.app", device: false });
		const second = steps({ build: "/c/A.app", device: false });
		first.s.flightKey = "same";
		second.s.flightKey = "same";
		const seen: string[] = [];
		second.s.onPhase = (p) => seen.push(p.phase);
		const one = resolveApp(first.s);
		const two = resolveApp(second.s);
		await Promise.all([one, two]);
		expect(seen).toEqual(["waiting", "ready"]);
	});
});
