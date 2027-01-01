import { describe, expect, test } from "bun:test";
import { basename } from "node:path";
import { bunExec, type Exec, type ExecResult } from "@delacour/warden-core/exec";
import { putHost } from "@delacour/warden-core/hosts/registry";
import { acquires, macAcquired, macRow, signedInTo } from "../hosts/warden-mac.testing";
import { fakeServer } from "../remote/api.testing";
import { OWNER_ENV } from "../simctl.testing";
import { type ScriptedUi, testContext } from "../testing";
import { type Harness, harness } from "./batch.testing";
import { createE2eCommand } from "./e2e";
import { ctx, dir, reportOf, resuite, setCtx, useE2eFixture, waitFor, write } from "./e2e.testing";

useE2eFixture();

type HostFake = {
	/** every warden command run on the host, argv after `warden` */
	remote: string[][];
	/** every device tool run on this machine */
	local: string[][];
};

type HostOptions = {
	claimError?: { code: string; message: string };
	/** answers `claim` itself, with the signal that would end its ssh */
	claim?: (signal: AbortSignal | undefined) => Promise<ExecResult>;
};

const DEVICE_TOOLS = new Set(["xcrun", "adb", "emulator", "osascript"]);

const ok = (stdout: string): ExecResult => ({ exitCode: 0, stdout, stderr: "" });

/** The host's side of each command `e2e --host` sends over ssh. */
function hostAnswer(args: readonly string[], opts: HostOptions): ExecResult {
	const [verb] = args;
	if (verb === "claim") {
		if (opts.claimError) return { exitCode: 7, stdout: JSON.stringify({ error: opts.claimError }), stderr: "" };
		const at = args.indexOf("--count");
		const count = at < 0 ? 1 : Number(args[at + 1]);
		const leases = Array.from({ length: count }, (_, i) => ({
			leaseId: `R${i + 1}`,
			platform: args[1],
			udid: `HOST-UDID-${i + 1}`,
			name: `warden-iphone-${i + 1}`,
			action: "boot",
		}));
		return ok(JSON.stringify({ leases }));
	}
	if (verb === "heartbeat") return ok('{"heartbeat":[],"unknown":[]}');
	return ok(JSON.stringify({ released: args.filter((a) => a.startsWith("R")), shutdown: [], notes: [] }));
}

function setupHost(argv: string[], opts: HostOptions = {}): HostFake {
	const fake: HostFake = { remote: [], local: [] };
	const exec: Exec = async (cmd, execOpts) => {
		if (DEVICE_TOOLS.has(basename(cmd[0] ?? ""))) {
			fake.local.push([...cmd]);
			return { exitCode: 1, stdout: "", stderr: "no device tool runs here on a host run" };
		}
		if (cmd[0] !== "ssh" && !cmd.includes("__relay-dial")) return bunExec(cmd, execOpts);
		const args = cmd.slice(cmd.indexOf("warden") + 1);
		fake.remote.push([...args]);
		if (args[0] === "claim" && opts.claim) return opts.claim(execOpts?.signal);
		return hostAnswer(args, opts);
	};
	setCtx(testContext(argv, { exec }));
	ctx.env = { ...ctx.env, ...OWNER_ENV };
	ctx.cwd = dir;
	putHost(ctx.db, { name: "mini", ssh: { hostname: "mini.tail" }, addedAt: 1 });
	write("src/chat/lazy.tsx", "export const x = 2;\n");
	write("src/settings/form.tsx", "export const y = 2;\n");
	return fake;
}

/** stderr plus what was logged above a spinner. */
const said = (): string => [...ctx.stderr, ...(ctx.ui as ScriptedUi).events].join("\n");

type HostHarness = Harness & {
	installed: string[];
	keptAlive: string[];
	/** each wait for the claimed devices to answer, by udid */
	waited: string[][];
};

function hostHarness(
	opts: Parameters<typeof harness>[0] & { install?: (udid: string) => Promise<string | undefined> } = {}
): HostHarness {
	const h = harness(opts);
	const out: HostHarness = Object.assign(h, { installed: [], keptAlive: [], waited: [] });
	h.deps.hostReady = async (_ctx, leases) => {
		out.waited.push(leases.map((l) => l.resource.id));
		return new Map();
	};
	h.deps.buildApp = async () => ({
		success: true,
		data: { appPath: "/cache/App.app", hash: "h1", source: "cache", installed: false },
	});
	h.deps.installOnHost = async (_ctx, lease) => {
		out.installed.push(lease.resource.id);
		const failed = await opts.install?.(lease.resource.id);
		return failed === undefined
			? { success: true, data: "/host/uploads/h1/App.app" }
			: { success: false, error: failed };
	};
	h.deps.keepalive = (_ctx, host) => void out.keptAlive.push(host);
	return out;
}

const run = (h: Harness) => createE2eCommand(h.deps).run(ctx);
const claims = (fake: HostFake) => fake.remote.filter((a) => a[0] === "claim");
const releases = (fake: HostFake) => fake.remote.filter((a) => a[0] === "release");
const driverLease = (env: Record<string, string | undefined>): string | undefined => {
	const argv: unknown = JSON.parse(env.WARDEN_HOST_DRIVER ?? "[]");
	const words = Array.isArray(argv) ? argv.join(" ") : "";
	return /__driver-serve'? '?--lease'? '?([A-Za-z0-9_]+)/.exec(words)?.[1];
};

describe("warden e2e --host", () => {
	test("--dry-run selects the specs and claims nothing", async () => {
		const fake = setupHost(["--host", "mini", "--app", "--dry-run"]);
		const h = hostHarness();
		expect(await run(h)).toBe(0);
		expect(fake.remote).toEqual([]);
		expect(ctx.db.listLeases()).toEqual([]);
	});

	test("claims there, installs there, runs each spec against the host's driver and releases both sides", async () => {
		const fake = setupHost(["--host", "mini", "--app"]);
		const h = hostHarness();
		expect(await run(h)).toBe(0);
		expect(claims(fake)).toHaveLength(1);
		expect(claims(fake)[0]).toContain("--idempotency-key");
		expect(h.keptAlive).toEqual(["mini"]);
		expect(h.installed).toEqual(["HOST-UDID-1"]);
		expect(h.jobs()).toHaveLength(2);
		for (const job of h.jobs()) {
			const { env } = job.opts;
			expect(env.WARDEN_HOST).toBe("mini");
			expect(env.WARDEN_UDID).toBe("HOST-UDID-1");
			expect(env.WARDEN_DEVICE_NAME).toBe("warden-iphone-1");
			expect(env.WARDEN_PLATFORM).toBe("ios");
			expect(env.WARDEN_APP_PATH).toBe("/host/uploads/h1/App.app");
			expect(driverLease(env)).toBe("R1");
			// this machine's lease id would record conditions here that nothing undoes
			expect(env.WARDEN_LEASE_ID).toBeUndefined();
			expect(env.WARDEN_SIMD_SOCKET).toBeUndefined();
		}
		expect(releases(fake)).toEqual([["release", "R1", "--json", "--shutdown"]]);
		expect(ctx.db.listLeases()).toEqual([]);
		expect(fake.local).toEqual([]);
		expect(h.warmed).toEqual([]);
		expect(h.slimmed).toEqual([]);
		expect(reportOf(h.files, ctx)).toMatchObject({ ok: true, platform: "ios" });
		expect(h.tickers.every((t) => t.stopped)).toBe(true);
	});

	test("each claimed device is waited for before the app is sent to it", async () => {
		setupHost(["--host", "mini", "--app", "--count", "2"]);
		ctx.env = { ...ctx.env, WARDEN_HOST_WARM: undefined };
		const h = hostHarness();
		expect(await run(h)).toBe(0);
		expect(h.waited).toEqual([["HOST-UDID-1", "HOST-UDID-2"]]);
		expect(h.installed).toEqual(["HOST-UDID-1", "HOST-UDID-2"]);
	});

	test("--no-warm sends the app without waiting for the device", async () => {
		setupHost(["--host", "mini", "--app", "--no-warm"]);
		ctx.env = { ...ctx.env, WARDEN_HOST_WARM: undefined };
		const h = hostHarness();
		expect(await run(h)).toBe(0);
		expect(h.waited).toEqual([]);
		expect(h.installed).toEqual(["HOST-UDID-1"]);
	});

	test("a suite with warmDrivers: false sends the app without waiting for the device", async () => {
		await resuite({ warmDrivers: false });
		setupHost(["--host", "mini", "--app"]);
		ctx.env = { ...ctx.env, WARDEN_HOST_WARM: undefined };
		const h = hostHarness();
		expect(await run(h)).toBe(0);
		expect(h.waited).toEqual([]);
		expect(h.installed).toEqual(["HOST-UDID-1"]);
	});

	test("queues on the host at low, or WARDEN_PRIORITY", async () => {
		const fake = setupHost(["--host", "mini", "--app"]);
		expect(await run(hostHarness())).toBe(0);
		expect(claims(fake)[0]?.join(" ")).toContain("--priority low");
	});

	test("--no-shutdown releases and leaves the host's device up", async () => {
		const fake = setupHost(["--host", "mini", "--app", "--no-shutdown"]);
		expect(await run(hostHarness())).toBe(0);
		expect(releases(fake)).toEqual([["release", "R1", "--json"]]);
	});

	test("a failed spec takes no screenshot here, keeps the host's device up and releases it", async () => {
		const fake = setupHost(["--host", "mini", "--app"]);
		const h = hostHarness({ exitCodes: { chats: 1 } });
		expect(await run(h)).toBe(1);
		expect(h.shots).toEqual([]);
		expect(releases(fake)).toEqual([["release", "R1", "--json"]]);
		expect(ctx.db.listLeases()).toEqual([]);
		expect(reportOf(h.files, ctx).ok).toBe(false);
	});

	test("--count 2 claims two devices and gives each job its own device's driver", async () => {
		const fake = setupHost(["--host", "mini", "--app", "--count", "2", "--profile", "iphone-17", "--wait", "5m"]);
		const h = hostHarness();
		expect(await run(h)).toBe(0);
		expect(claims(fake)[0]?.join(" ")).toContain("--profile iphone-17 --count 2 --wait 5m");
		expect(h.installed.sort()).toEqual(["HOST-UDID-1", "HOST-UDID-2"]);
		const pairs = h.jobs().map((j) => `${j.opts.env.WARDEN_UDID} ${driverLease(j.opts.env)}`);
		expect(pairs.sort()).toEqual(["HOST-UDID-1 R1", "HOST-UDID-2 R2"]);
		expect(releases(fake)).toEqual([["release", "R1", "R2", "--json", "--shutdown"]]);
	});

	test("a failed install on the second device releases every device and runs nothing", async () => {
		const fake = setupHost(["--host", "mini", "--app", "--count", "2"]);
		const h = hostHarness({ install: async (udid) => (udid === "HOST-UDID-2" ? "install failed" : undefined) });
		expect(await run(h)).toBe(1);
		expect(h.jobs()).toEqual([]);
		expect(releases(fake)).toEqual([["release", "R1", "R2", "--json"]]);
		expect(ctx.db.listLeases()).toEqual([]);
		expect(ctx.stderr.join("\n")).toContain("install failed");
	});

	test("an install that throws still releases", async () => {
		const fake = setupHost(["--host", "mini", "--app"]);
		const h = hostHarness({
			install: async () => {
				throw new Error("ssh blew up");
			},
		});
		expect(await run(h)).toBe(1);
		expect(releases(fake)).toEqual([["release", "R1", "--json"]]);
		expect(ctx.db.listLeases()).toEqual([]);
	});

	test("Ctrl-C while the app is sent releases and runs nothing", async () => {
		const fake = setupHost(["--host", "mini", "--app"]);
		const h: HostHarness = hostHarness({
			install: async () => {
				h.signals.get("SIGINT")?.();
				return undefined;
			},
		});
		expect(await run(h)).toBe(130);
		expect(h.jobs()).toEqual([]);
		expect(releases(fake)).toEqual([["release", "R1", "--json"]]);
		expect(ctx.db.listLeases()).toEqual([]);
	});

	test("Ctrl-C while the device is waited for releases it and runs nothing", async () => {
		const fake = setupHost(["--host", "mini", "--app"]);
		ctx.env = { ...ctx.env, WARDEN_HOST_WARM: undefined };
		const h = hostHarness();
		h.deps.hostReady = async () => {
			h.signals.get("SIGINT")?.();
			return new Map();
		};
		expect(await run(h)).toBe(130);
		expect(h.installed).toEqual([]);
		expect(h.jobs()).toEqual([]);
		expect(releases(fake)).toEqual([["release", "R1", "--json"]]);
		expect(ctx.db.listLeases()).toEqual([]);
	});

	test("Ctrl-C while the host claims sends no second claim and exits 130", async () => {
		const h: HostHarness = hostHarness();
		const fake = setupHost(["--host", "mini", "--app"], {
			// the terminal's Ctrl-C ends the ssh child too
			claim: async () => {
				h.signals.get("SIGINT")?.();
				return { exitCode: 255, stdout: "", stderr: "" };
			},
		});
		expect(await run(h)).toBe(130);
		expect(fake.remote.filter((a) => a[0] === "claim")).toHaveLength(1);
		expect(h.jobs()).toEqual([]);
		expect(ctx.db.listLeases()).toEqual([]);
		expect(said()).toContain("expires after 90s");
	});

	test("SIGTERM to warden alone ends the claim's ssh", async () => {
		const h: HostHarness = hostHarness();
		const fake = setupHost(["--host", "mini", "--app"], {
			claim: (signal) =>
				new Promise((resolve) => {
					signal?.addEventListener("abort", () => resolve({ exitCode: 143, stdout: "", stderr: "" }));
					h.signals.get("SIGTERM")?.();
					if (signal === undefined) resolve(hostAnswer(["claim", "ios"], {}));
				}),
		});
		expect(await run(h)).toBe(130);
		expect(fake.remote.filter((a) => a[0] === "claim")).toHaveLength(1);
		expect(said()).toContain("expires after 90s");
	});

	test("Ctrl-C mid-run kills the jobs and releases; the host is heartbeated while it runs", async () => {
		const fake = setupHost(["--host", "mini", "--app"]);
		const h = hostHarness({ manual: true, jobsExitOnKill: true });
		const done = run(h);
		await waitFor(() => h.jobs().length > 0);
		for (const t of h.tickers) if (!t.stopped) t.fn();
		await waitFor(() => fake.remote.some((a) => a[0] === "heartbeat"));
		expect(fake.remote.find((a) => a[0] === "heartbeat")).toEqual(["heartbeat", "R1", "--json"]);
		h.signals.get("SIGINT")?.();
		expect(await done).toBe(130);
		expect(releases(fake)).toEqual([["release", "R1", "--json"]]);
		expect(ctx.db.listLeases()).toEqual([]);
	});

	test("the host's refusal of the claim is reported and nothing runs", async () => {
		const fake = setupHost(["--host", "mini", "--app"], {
			claimError: { code: "NO_CAPACITY", message: "the host is full" },
		});
		const h = hostHarness();
		// as a local claim failure: the run fails its gate (1), the claim's code is in the printed hint
		expect(await run(h)).toBe(1);
		expect(ctx.stderr.join("\n")).toContain("mini: the host is full");
		expect(h.jobs()).toEqual([]);
		expect(releases(fake)).toEqual([]);
		expect(ctx.db.listLeases()).toEqual([]);
	});

	test("an unknown host exits 15 before anything is claimed", async () => {
		const fake = setupHost(["--host", "nope", "--app"]);
		expect(await run(hostHarness())).toBe(15);
		expect(fake.remote).toEqual([]);
	});

	const REFUSED: Array<[string[], string]> = [
		[["--dev"], "Metro"],
		[["--kind", "dev"], "Metro"],
		[["--perf"], "--perf"],
		[["--record", "/tmp/rec"], "--record"],
		[["--port", "8091:5"], "--port"],
		[["--serve", "bun api.ts"], "serve"],
		[["--physical"], "--physical"],
		[["--udid", "U9"], "--udid"],
		[["--biometrics"], "biometrics"],
		[["--camera"], "--camera"],
		[["--a11y"], "a11y"],
		[["--keychain-acl"], "keychain"],
		[["--headless"], "--headless"],
		[["--slim"], "--slim"],
		[["--adopt"], "--adopt"],
		[["--install-mode", "reinstall"], "--install-mode"],
		[["--reset-keychain"], "--reset-keychain"],
		[["--build-only"], "--build-only"],
	];

	test.each(REFUSED)("%p is refused before anything is claimed", async (extra, why) => {
		const fake = setupHost(["--host", "mini", "--app", ...extra]);
		const h = hostHarness();
		expect(await run(h)).toBe(1);
		expect(ctx.stderr.join("\n")).toContain("--host");
		expect(ctx.stderr.join("\n")).toContain(why);
		expect(fake.remote).toEqual([]);
		expect(fake.local).toEqual([]);
		expect(h.jobs()).toEqual([]);
	});

	const SUITE_REFUSED: Array<[Record<string, unknown>, string]> = [
		[{ setup: "echo hi" }, "setup"],
		[{ serve: "bun api.ts" }, "serve"],
		[{ ports: ["8091:5"] }, "port"],
		[{ biometrics: true }, "biometrics"],
		[{ conditions: { appearance: "dark" } }, "conditions"],
		[{ a11y: {} }, "a11y"],
		[{ devices: [{ profile: "iphone-17", default: true }] }, "devices"],
	];

	test.each(SUITE_REFUSED)("a suite with %p is refused", async (suite, why) => {
		await resuite(suite);
		const fake = setupHost(["--host", "mini", "--app"]);
		expect(await run(hostHarness())).toBe(1);
		expect(ctx.stderr.join("\n")).toContain(why);
		expect(fake.remote).toEqual([]);
	});

	test("a suite's metro block stays off for the simulator build, as on this machine", async () => {
		await resuite({ metro: {} });
		setupHost(["--host", "mini", "--app"]);
		const h = hostHarness();
		expect(await run(h)).toBe(0);
		expect(h.metro()).toBeUndefined();
	});

	test("a suite pinning a variant with Metro is refused", async () => {
		await resuite({ metro: {}, app: { variant: "dev" } });
		const fake = setupHost(["--host", "mini"]);
		expect(await run(hostHarness())).toBe(1);
		expect(ctx.stderr.join("\n")).toContain("Metro");
		expect(fake.remote).toEqual([]);
	});

	test("a run that installs no app is refused", async () => {
		const fake = setupHost(["--host", "mini"]);
		expect(await run(hostHarness())).toBe(1);
		expect(ctx.stderr.join("\n")).toContain("--app");
		expect(fake.remote).toEqual([]);
	});

	test("a relayed host takes the simulator build: each job's driver dials the runner", async () => {
		const fake = setupHost(["--host", "runner", "--app"]);
		putHost(ctx.db, {
			name: "runner",
			ssh: { hostname: "runner" },
			addedAt: 1,
			relay: { apiUrl: "https://api.example.test", hostId: "h1" },
		});
		const h = hostHarness();
		expect(await run(h)).toBe(0);
		for (const job of h.jobs()) {
			expect(job.opts.env.WARDEN_HOST_DRIVER).toContain("__relay-dial");
			expect(driverLease(job.opts.env)).toBe("R1");
		}
		expect(releases(fake)).toEqual([["release", "R1", "--json", "--shutdown"]]);
	});

	test("--dev on a relayed host is refused with the tunnel text", async () => {
		const fake = setupHost(["--host", "runner", "--app", "--dev"]);
		putHost(ctx.db, {
			name: "runner",
			ssh: { hostname: "runner" },
			addedAt: 1,
			relay: { apiUrl: "https://api.example.test", hostId: "h1" },
		});
		expect(await run(hostHarness())).toBe(1);
		expect(ctx.stderr.join("\n")).toContain("is relayed (host add --cloud)");
		expect(ctx.stderr.join("\n")).toContain("only ssh carries");
		expect(fake.remote).toEqual([]);
	});

	test("--host auto|cloud with no runner runs the suite on a Warden Mac, waiting while it starts", async () => {
		for (const pick of ["auto", "cloud"]) {
			const fake = setupHost(["--host", pick, "--app"]);
			const server = fakeServer();
			server.acquire = [macAcquired(202, "booting")];
			server.hostGet = (_id, nth) => macRow(nth < 2 ? "booting" : "online");
			Object.assign(ctx, { fetch: server.fetch, sleep: async () => {}, env: { ...ctx.env, ...signedInTo(server) } });
			const h = hostHarness();
			expect(await run(h)).toBe(0);
			expect(h.keptAlive).toEqual(["warden-mac-1"]);
			for (const job of h.jobs()) expect(job.opts.env.WARDEN_HOST).toBe("warden-mac-1");
			expect(said()).toContain("billed per minute");
			expect(claims(fake)).toHaveLength(1);
			expect(releases(fake)).toHaveLength(1);
			expect(acquires(server)).toHaveLength(1);
		}
	});

	test("a count over the relay's limit is what the specs need of it, as on a named runner", async () => {
		const fake = setupHost(["--host", "cloud", "--app", "--count", "7"]);
		const server = fakeServer();
		server.acquire = [macAcquired(200, "online")];
		Object.assign(ctx, { fetch: server.fetch, env: { ...ctx.env, ...signedInTo(server) } });
		expect(await run(hostHarness())).toBe(0);
		expect(claims(fake)).toHaveLength(1);
	});

	test("what no Mac could do is refused before one is asked for", async () => {
		for (const [flags, why] of [
			[["--app", "--dev"], "is relayed"],
			[[], "--host installs the app"],
			[["--app", "--wait", "soon"], "soon"],
		] as const) {
			const fake = setupHost(["--host", "cloud", ...flags]);
			const server = fakeServer();
			server.acquire = [macAcquired(200, "online")];
			Object.assign(ctx, { fetch: server.fetch, env: { ...ctx.env, ...signedInTo(server) } });
			expect(await run(hostHarness())).toBe(1);
			expect(said()).toContain(why);
			expect(server.calls).toEqual([]);
			expect(fake.remote).toEqual([]);
		}
	});
});
