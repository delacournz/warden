import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { putHost } from "@delacour/warden-core/hosts/registry";
import { driverLease, type FakeHost, fakeHost } from "../hosts/fake-host.testing";
import { acquires, macAcquired, signedInTo } from "../hosts/warden-mac.testing";
import { fakeServer } from "../remote/api.testing";
import { OWNER_ENV } from "../simctl.testing";
import { type ScriptedUi, type TestContext, testContext } from "../testing";
import { createBatchCommand } from "./batch";
import { type Harness, harness } from "./batch.testing";

let ctx: TestContext;
afterEach(() => ctx?.cleanup());

type HostHarness = Harness & {
	installed: string[];
	keptAlive: string[];
	built: number;
	/** the build each run asked for */
	asked: Array<{ kind?: string; variant?: string }>;
};

function setup(argv: string[], opts: { relayed?: boolean; config?: string } = {}): FakeHost {
	const host = fakeHost();
	ctx = testContext(argv, { exec: host.exec });
	ctx.env = { ...ctx.env, ...OWNER_ENV };
	ctx.cwd = mkdtempSync(join(tmpdir(), "warden-batch-host-"));
	putHost(ctx.db, {
		name: "mini",
		ssh: { hostname: "mini.tail" },
		addedAt: 1,
		...(opts.relayed ? { relay: { apiUrl: "https://api.example.test", hostId: "h1" } } : {}),
	});
	return host;
}

function hostHarness(opts: Parameters<typeof harness>[0] = {}): HostHarness {
	const out: HostHarness = Object.assign(harness(opts), { installed: [], keptAlive: [], built: 0, asked: [] });
	out.deps.hostReady = async () => new Map();
	out.deps.buildApp = async (_ctx, _owner, _platform, app) => {
		out.built++;
		out.asked.push(app);
		return { success: true, data: { appPath: "/cache/App.app", hash: "h1", source: "cache", installed: false } };
	};
	out.deps.installOnHost = async (_ctx, lease) => {
		out.installed.push(lease.resource.id);
		return { success: true, data: "/host/uploads/h1/App.app" };
	};
	out.deps.keepalive = (_ctx, name) => void out.keptAlive.push(name);
	return out;
}

const run = (h: Harness) => createBatchCommand(h.deps).run(ctx);
const claims = (host: FakeHost) => host.remote.filter((a) => a[0] === "claim");
const releases = (host: FakeHost) => host.remote.filter((a) => a[0] === "release");
const said = (): string => [...ctx.stderr, ...(ctx.ui as ScriptedUi).events].join("\n");
const until = async (cond: () => boolean): Promise<void> => {
	for (let i = 0; i < 500 && !cond(); i++) await Bun.sleep(1);
};

const BASE = ["ios", "--host", "mini", "--count", "2", "--jobs", "a,b"];
const CMD = ["--", "echo", "{job}", "{udid}"];

const preset = (app: string): void => {
	writeFileSync(
		join(ctx.cwd, "warden.config.ts"),
		`export default { batches: { e2e: { platform: "ios", app: ${app}, jobs: ["a"], cmd: ["true"] } } };\n`
	);
};

describe("warden batch --host", () => {
	test("claims on the host and gives each job its device there", async () => {
		const host = setup([...BASE, ...CMD]);
		const h = hostHarness();
		expect(await run(h)).toBe(0);
		expect(claims(host)).toHaveLength(1);
		expect(claims(host)[0]?.join(" ")).toContain("--count 2");
		expect(h.keptAlive).toEqual(["mini"]);
		expect(h.installed).toEqual([]);
		expect(h.built).toBe(0);
		const jobs = h.jobs();
		expect(jobs).toHaveLength(2);
		for (const job of jobs) {
			const { env } = job.opts;
			expect(env.WARDEN_HOST).toBe("mini");
			expect(job.cmd.at(-1)).toBe(env.WARDEN_UDID ?? "");
			expect(driverLease(env.WARDEN_HOST_DRIVER)).toBe(env.WARDEN_UDID === "HOST-UDID-1" ? "R1" : "R2");
			expect(env.WARDEN_LEASE_ID).toBeUndefined();
			expect(env.WARDEN_LEASE_IDS?.split(",")).toHaveLength(2);
		}
		expect(jobs.map((j) => j.opts.env.WARDEN_UDID).sort()).toEqual(["HOST-UDID-1", "HOST-UDID-2"]);
		// every job passed: the devices are shut down there
		expect(releases(host)).toEqual([["release", "R1", "R2", "--json", "--shutdown"]]);
		expect(ctx.db.listLeases()).toEqual([]);
		expect(host.local).toEqual([]);
		expect(h.shots).toEqual([]);
	});

	test("claim flags are passed on to the host", async () => {
		const host = setup([...BASE, "--profile", "iphone-17", "--wait", "5m", "--priority", "high", ...CMD]);
		expect(await run(hostHarness())).toBe(0);
		expect(claims(host)[0]?.join(" ")).toContain("--profile iphone-17 --count 2 --wait 5m --priority high");
	});

	test("--app sends and installs the build on each device", async () => {
		setup([...BASE, "--app", ...CMD]);
		const h = hostHarness();
		expect(await run(h)).toBe(0);
		expect(h.built).toBe(1);
		expect(h.installed.sort()).toEqual(["HOST-UDID-1", "HOST-UDID-2"]);
		expect(h.jobs()[0]?.opts.env.WARDEN_APP_PATH).toBe("/host/uploads/h1/App.app");
	});

	test.each([
		[["--app"], { kind: "simulator" }],
		[["--app", "--kind", "release"], { kind: "release" }],
		[["--app", "--variant", "e2e"], { variant: "e2e" }],
	])("%p builds what runs without Metro", async (flags, build) => {
		setup([...BASE, ...flags, ...CMD]);
		const h = hostHarness();
		expect(await run(h)).toBe(0);
		expect(h.asked).toHaveLength(1);
		expect(h.asked[0]).toMatchObject(build);
		if ("variant" in build) expect(h.asked[0]?.kind).toBeUndefined();
	});

	test.each([[["--app", "--kind", "dev"]], [["--app", "--variant", "dev"]]])(
		"%p is refused before any claim: a dev build needs Metro",
		async (flags) => {
			const host = setup([...BASE, ...flags, ...CMD]);
			const h = hostHarness();
			expect(await run(h)).toBe(1);
			expect(said()).toContain("needs Metro");
			expect(said()).toContain("--kind simulator");
			expect(host.remote).toEqual([]);
			expect(h.built).toBe(0);
		}
	);

	test.each([
		["the default", [], undefined, "low"],
		["--priority", ["--priority", "high"], undefined, "high"],
		["WARDEN_PRIORITY", [], "interactive", "interactive"],
		["--priority over WARDEN_PRIORITY", ["--priority", "normal"], "high", "normal"],
		["a number, as the named level below it", ["--priority", "25"], undefined, "high"],
	])("queues on the host at %s", async (_what, flags, env, sent) => {
		const host = setup([...BASE, ...flags, ...CMD]);
		ctx.env = { ...ctx.env, WARDEN_PRIORITY: env };
		expect(await run(hostHarness())).toBe(0);
		const claim = claims(host)[0] ?? [];
		expect(claim[claim.indexOf("--priority") + 1]).toBe(sent);
	});

	test("an unreadable WARDEN_PRIORITY claims nothing", async () => {
		const host = setup([...BASE, ...CMD]);
		ctx.env = { ...ctx.env, WARDEN_PRIORITY: "urgent" };
		expect(await run(hostHarness())).toBe(1);
		expect(said()).toContain("WARDEN_PRIORITY=urgent");
		expect(claims(host)).toEqual([]);
	});

	test("a preset's app.kind is the build sent", async () => {
		setup(["e2e", "--host", "mini"]);
		preset(`{ kind: "release" }`);
		const h = hostHarness();
		expect(await run(h)).toBe(0);
		expect(h.asked[0]).toMatchObject({ kind: "release" });
	});

	test.each([[`{ kind: "dev" }`], [`{ variant: "dev" }`]])("a preset's app %s is refused", async (app) => {
		const host = setup(["e2e", "--host", "mini"]);
		preset(app);
		expect(await run(hostHarness())).toBe(1);
		expect(said()).toContain("needs Metro");
		expect(host.remote).toEqual([]);
	});

	test.each([
		["--no-shutdown", ["--no-shutdown"], undefined],
		["CI", [], "true"],
	])("%s leaves the devices up after a pass", async (_what, flags, ci) => {
		const host = setup([...BASE, ...flags, ...CMD]);
		ctx.env = { ...ctx.env, CI: ci };
		expect(await run(hostHarness())).toBe(0);
		expect(releases(host)).toEqual([["release", "R1", "R2", "--json"]]);
	});

	test("a failing job still releases", async () => {
		const host = setup([...BASE, ...CMD]);
		const h = hostHarness({ exitCodes: { a: 3 } });
		expect(await run(h)).toBe(1);
		expect(releases(host)).toEqual([["release", "R1", "R2", "--json"]]);
		expect(ctx.db.listLeases()).toEqual([]);
		expect(h.shots).toEqual([]);
		expect(host.local).toEqual([]);
	});

	test("Ctrl-C while jobs run releases and exits 130", async () => {
		const host = setup([...BASE, ...CMD]);
		const h = hostHarness({ manual: true, jobsExitOnKill: true });
		const running = run(h);
		await until(() => h.jobs().length === 2);
		h.signals.get("SIGINT")?.();
		expect(await running).toBe(130);
		expect(releases(host)).toEqual([["release", "R1", "R2", "--json"]]);
		expect(ctx.db.listLeases()).toEqual([]);
	});

	test("Ctrl-C while the device is waited for releases it and runs nothing", async () => {
		const host = setup([...BASE, ...CMD]);
		ctx.env = { ...ctx.env, WARDEN_HOST_WARM: undefined };
		const h = hostHarness();
		h.deps.hostReady = async () => {
			h.signals.get("SIGINT")?.();
			return new Map();
		};
		expect(await run(h)).toBe(130);
		expect(h.jobs()).toEqual([]);
		expect(releases(host)).toEqual([["release", "R1", "R2", "--json"]]);
		expect(ctx.db.listLeases()).toEqual([]);
	});

	test("--port with --host on a relayed host is refused with the tunnel text, nothing claimed", async () => {
		const host = setup([...BASE, "--port", "8091:20", ...CMD], { relayed: true });
		expect(await run(hostHarness())).toBe(1);
		expect(said()).toContain("mini is relayed (host add --cloud)");
		expect(said()).toContain("only ssh carries");
		expect(host.remote).toEqual([]);
		expect(ctx.db.listLeases()).toEqual([]);
	});

	test("--port with --host over ssh is refused too", async () => {
		const host = setup([...BASE, "--port", "8091:20", ...CMD]);
		expect(await run(hostHarness())).toBe(1);
		expect(said()).toContain("--host does not support --port");
		expect(host.remote).toEqual([]);
	});

	test.each([
		[["--adopt"], "--adopt"],
		[["--headless"], "--headless"],
		[["--slim"], "--slim"],
		[["--biometrics"], "--biometrics"],
		[["--camera"], "--camera"],
		[["--physical"], "--physical"],
		[["--udid", "X"], "--udid"],
		[["--keychain-acl"], "keychain ACL"],
		[["--serve", "true"], "--serve"],
		[["--record", "rec"], "--record"],
		[["--app", "--install-mode", "reinstall"], "--install-mode"],
		[["--app", "--reset-keychain"], "--reset-keychain"],
		[["--app", "--clean"], "--clean"],
	])("%p is refused before any claim", async (flags, what) => {
		// no --count: a physical claim refuses that first
		const host = setup(["ios", "--host", "mini", "--jobs", "a", ...flags, ...CMD]);
		expect(await run(hostHarness())).toBe(1);
		expect(said()).toContain(what);
		expect(host.remote).toEqual([]);
		expect(ctx.db.listLeases()).toEqual([]);
	});

	test("a relayed host caps --count", async () => {
		const host = setup(["ios", "--host", "mini", "--count", "7", "--jobs", "a,b,c,d,e,f,g", ...CMD], { relayed: true });
		expect(await run(hostHarness())).toBe(1);
		expect(said()).toContain("--count 6 at most");
		expect(claims(host)).toEqual([]);
	});

	test("an unknown host claims nothing", async () => {
		const host = setup(["ios", "--host", "nope", "--jobs", "a", ...CMD]);
		expect(await run(hostHarness())).toBe(15);
		expect(host.remote).toEqual([]);
	});
});

describe("warden batch --host cloud", () => {
	const jobs = (n: number) => Array.from({ length: n }, (_, i) => `j${i}`);
	function onMac(argv: string[]) {
		const host = setup(argv);
		const server = fakeServer();
		server.acquire = [macAcquired(200, "online")];
		Object.assign(ctx, { fetch: server.fetch, env: { ...ctx.env, ...signedInTo(server) } });
		return { host, server };
	}
	const presetOf = (count: number, names: string[]) =>
		writeFileSync(
			join(ctx.cwd, "warden.config.ts"),
			`export default { batches: { many: { platform: "ios", count: ${count}, jobs: ${JSON.stringify(names)}, cmd: ["true"] } } };\n`
		);

	test("more devices than a runner takes, by flag or preset, is refused before a Mac is asked for", async () => {
		const flag = onMac(["ios", "--host", "cloud", "--count", "7", "--jobs", jobs(7).join(","), "--", "true"]);
		expect(await run(hostHarness())).toBe(1);
		expect(said()).toContain("--count 6 at most");
		expect(flag.server.calls).toEqual([]);
		ctx.cleanup();
		const { server } = onMac(["many", "--host", "cloud"]);
		presetOf(7, jobs(7));
		expect(await run(hostHarness())).toBe(1);
		expect(said()).toContain("--count 6 at most");
		expect(server.calls).toEqual([]);
	});

	test("a preset's count is what its jobs need of it", async () => {
		const { host, server } = onMac(["many", "--host", "cloud"]);
		presetOf(7, jobs(2));
		expect(await run(hostHarness())).toBe(0);
		expect(acquires(server)).toHaveLength(1);
		expect(claims(host)[0]?.join(" ")).toContain("--count 2");
	});

	test("jobs that cannot be loaded start no Mac", async () => {
		const { server } = onMac(["ios", "--host", "cloud", "--jobs-from", "/none", "--", "true"]);
		const h = hostHarness();
		h.deps.readFile = async () => {
			throw new Error("no such file");
		};
		expect(await run(h)).toBe(1);
		expect(server.calls).toEqual([]);
	});
});
