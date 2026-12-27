import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ImportedGolden } from "@delacour/warden-core/golden/ios-golden-archive";
import { err, ok } from "@delacour/warden-types/result";
import { createHostCommand, type HostDeps } from "../commands/host";
import type { CommandContext } from "../context";
import type { Fetch } from "../remote/api";
import { type TestContext, testContext } from "../testing";
import {
	type BootstrapDeps,
	chooseSupervisor,
	platformSupport,
	superviseUplink,
	supervisorPidPath,
	type UplinkSupervisor,
} from "./bootstrap";
import { readEnrollment, saveEnrollment, writeCredential } from "./enroll-store";
import { RELAY_CLOSE } from "./relay-protocol";
import { servicePaths, servicePlist } from "./service";
import { systemdUnitPath } from "./service-linux";
import type { Connect } from "./uplink";
import { uplinkHost } from "./uplink-run";

const CODE = "wre_Q2xhdWRlRW5yb2xtZW50Q29kZQ";
const CREDENTIAL = "whc_c2VjcmV0SG9zdENyZWRlbnRpYWw";
const API = "https://api.example.test";
const SELF = ["/usr/local/bin/warden"];
const REPLY = {
	hostId: "host_1",
	credential: CREDENTIAL,
	organizationId: "org_1",
	relayUrl: "wss://relay.example.test",
};

const ctxs: TestContext[] = [];
afterEach(() => {
	for (const ctx of ctxs.splice(0)) ctx.cleanup();
});

type Harness = {
	ctx: TestContext;
	deps: HostDeps;
	exec: string[][];
	bodies: string[];
	spawned: Array<{ argv: string[]; env: Record<string, string | undefined> }>;
	imports: string[];
	/** what `ps` / `launchctl print` report */
	world: { gui: boolean; agentRunning: boolean; detachedPid?: number; systemd: boolean; unitActive: boolean };
};

type Options = {
	argv?: string[];
	gui?: boolean;
	/** Linux: the user manager answers */
	systemd?: boolean;
	os?: NodeJS.Platform;
	stdin?: string;
	status?: number;
	goldens?: BootstrapDeps["importGoldens"];
};

const LINUX_TOOLS = ["systemctl", "loginctl", "kill", "cat"];

/** `systemctl --user <verb>`: exit code and stdout. */
function systemctl(world: Harness["world"], verb: string | undefined): [number, string?] {
	if (!world.systemd) return [1];
	if (verb === "is-active") return world.unitActive ? [0, "active"] : [3, "inactive"];
	if (verb === "restart") world.unitActive = true;
	return [0];
}

/** `systemctl`, `loginctl`, `kill` and `/proc` over the harness's world. */
function fakeLinux(world: Harness["world"], cmd: readonly string[]) {
	const res = (exitCode: number, stdout = "") => ({ exitCode, stdout, stderr: "" });
	if (cmd[0] === "systemctl") return res(...systemctl(world, cmd[2]));
	if (cmd[0] === "loginctl") return res(0, "Linger=yes\n");
	if (cmd[0] === "kill") return res(0);
	if (cmd[0] === "cat") {
		if (cmd[1] !== `/proc/${world.detachedPid}/cmdline`) return res(1);
		return res(0, [SELF[0], "host", "bootstrap", "--supervise"].join("\0"));
	}
	return res(1);
}

/** `launchctl` and `ps` over the harness's world. */
function fakeMachine(world: Harness["world"], cmd: readonly string[]) {
	const res = (exitCode: number, stdout = "") => ({ exitCode, stdout, stderr: "" });
	const line = cmd.join(" ");
	if (cmd[0] !== undefined && LINUX_TOOLS.includes(cmd[0])) return fakeLinux(world, cmd);
	if (cmd[0] === "ps") {
		if (world.detachedPid !== Number(cmd[2])) return res(1);
		return res(0, `${SELF[0]} host bootstrap --supervise\n`);
	}
	if (line === "launchctl print gui/501") return res(world.gui ? 0 : 113);
	if (line.startsWith("launchctl print gui/501/")) {
		return world.agentRunning ? res(0, "\tstate = running\n\tpid = 77\n") : res(113);
	}
	if (!line.startsWith("launchctl bootstrap")) return res(127);
	world.agentRunning = true;
	return res(0);
}

function harness(o: Options = {}): Harness {
	const exec: string[][] = [];
	const bodies: string[] = [];
	const spawned: Harness["spawned"] = [];
	const imports: string[] = [];
	const world: Harness["world"] = {
		gui: o.gui ?? false,
		agentRunning: false,
		systemd: o.systemd ?? false,
		unitActive: false,
	};
	const fetch: Fetch = async (_url, init) => {
		bodies.push(String(init?.body));
		const status = o.status ?? 200;
		return new Response(JSON.stringify(status === 200 ? REPLY : { error: `bad code ${CODE}` }), { status });
	};
	const ctx = testContext(o.argv ?? ["bootstrap", "--json"], {
		fetch,
		os: o.os ?? "darwin",
		readStdin: async () => o.stdin ?? `${CODE}\n`,
		exec: async (cmd) => {
			exec.push([...cmd]);
			return fakeMachine(world, cmd);
		},
	});
	ctx.env = { ...ctx.env, PATH: "/usr/bin", WARDEN_API_URL: API };
	ctxs.push(ctx);
	const deps: HostDeps = {
		bootstrap: {
			uid: 501,
			self: SELF,
			stdinTty: false,
			spawnDetached: (argv, env) => {
				spawned.push({ argv: [...argv], env });
				world.detachedPid = 4242;
				return ok(4242);
			},
			importGoldens:
				o.goldens ??
				(async (dir) => {
					imports.push(dir);
					return ok([]);
				}),
		},
	};
	return { ctx, deps, exec, bodies, spawned, imports, world };
}

const run = (h: Harness) => createHostCommand(h.deps).run(h.ctx);
const printed = (ctx: TestContext) => [...ctx.stdout, ...ctx.stderr].join("\n");
const doc = (ctx: TestContext): unknown => JSON.parse(ctx.stdout.join("\n"));

function cacheDir(ctx: CommandContext, imageKey?: string): string {
	const cache = join(ctx.cwd, "cache");
	mkdirSync(join(cache, "goldens"), { recursive: true });
	if (imageKey !== undefined) writeFileSync(join(cache, "manifest.json"), JSON.stringify({ image_key: imageKey }));
	return cache;
}

const imported: ImportedGolden = { name: "warden-golden-a", profile: "iphone", imported: true, udid: "U1" };
const stale: ImportedGolden = { name: "warden-golden-b", profile: "iphone", imported: false, reason: "stale" };

describe("warden host bootstrap", () => {
	test("enrols with the code from stdin and starts a detached supervisor; --json shape", async () => {
		const h = harness();
		expect(await run(h)).toBe(0);
		expect(doc(h.ctx)).toEqual({
			status: "ready",
			hostId: "host_1",
			organizationId: "org_1",
			supervisor: "detached",
			goldens: { status: "none", note: "no --cache" },
		});
		expect(JSON.parse(h.bodies[0] ?? "{}").token).toBe(CODE);
		expect(readEnrollment(h.ctx)?.hostId).toBe("host_1");
		expect(h.spawned.map((s) => s.argv)).toEqual([[...SELF, "host", "bootstrap", "--supervise"]]);
		expect(readFileSync(supervisorPidPath(h.ctx.env), "utf8").trim()).toBe("4242");
		expect(existsSync(servicePaths(h.ctx.env).plist)).toBe(false);
	});

	test("the code is never on argv, in env or in output", async () => {
		const h = harness();
		await run(h);
		const everything = JSON.stringify([h.exec, h.spawned]) + printed(h.ctx);
		expect(everything).not.toContain(CODE);
		expect(everything).not.toContain(CREDENTIAL);
	});

	test("a refused code is not echoed back", async () => {
		const h = harness({ status: 400 });
		expect(await run(h)).toBe(1);
		expect(printed(h.ctx)).not.toContain(CODE);
		expect(h.spawned).toEqual([]);
	});

	test("input that is not a code fails without printing it", async () => {
		const h = harness({ stdin: "hunter2-secret\n" });
		expect(await run(h)).toBe(1);
		expect(printed(h.ctx)).not.toContain("hunter2");
		expect(h.bodies).toEqual([]);
	});

	test("a terminal on stdin is refused, not waited on", async () => {
		const h = harness();
		h.deps.bootstrap = { ...h.deps.bootstrap, stdinTty: true };
		expect(await run(h)).toBe(1);
		expect(h.bodies).toEqual([]);
	});

	test("a GUI session picks the LaunchAgent, with capacity on and the managed headroom", async () => {
		const h = harness({ gui: true });
		expect(await run(h)).toBe(0);
		expect(doc(h.ctx)).toMatchObject({ supervisor: "launch-agent" });
		expect(h.spawned).toEqual([]);
		const plist = readFileSync(servicePaths(h.ctx.env).plist, "utf8");
		expect(plist).toContain("<key>WARDEN_CAPACITY</key>\n\t\t<string>on</string>");
		expect(plist).toContain("<key>WARDEN_CAPACITY_HEADROOM_GB</key>\n\t\t<string>4</string>");
	});

	test("the LaunchAgent carries ANDROID_AVD_HOME only when it is set", async () => {
		const unset = harness({ gui: true });
		await run(unset);
		expect(readFileSync(servicePaths(unset.ctx.env).plist, "utf8")).not.toContain("ANDROID_AVD_HOME");
		const set = harness({ gui: true });
		set.ctx.env = { ...set.ctx.env, ANDROID_AVD_HOME: "/cache/avd" };
		await run(set);
		expect(readFileSync(servicePaths(set.ctx.env).plist, "utf8")).toContain(
			"<key>ANDROID_AVD_HOME</key>\n\t\t<string>/cache/avd</string>"
		);
	});

	test("the detached supervisor gets the same env, a headroom already set winning", async () => {
		const h = harness();
		h.ctx.env = { ...h.ctx.env, WARDEN_CAPACITY: "off", WARDEN_CAPACITY_HEADROOM_GB: "6", WARDEN_HOST_TOKEN: "x" };
		await run(h);
		expect(h.spawned[0]?.env.WARDEN_CAPACITY).toBe("on");
		expect(h.spawned[0]?.env.WARDEN_CAPACITY_HEADROOM_GB).toBe("6");
		expect(h.spawned[0]?.env.WARDEN_HOST_TOKEN).toBeUndefined();
	});

	test.each([false, true])("a re-run with a live uplink (gui %p) is a no-op with the same result", async (gui) => {
		const h = harness({ gui });
		await run(h);
		const first = doc(h.ctx);
		h.ctx.stdout.length = 0;
		h.exec.length = 0;
		expect(await run(h)).toBe(0);
		expect(doc(h.ctx)).toEqual(first);
		expect(h.bodies).toHaveLength(1);
		expect(h.spawned.length).toBe(gui ? 0 : 1);
		expect(h.exec.some((c) => c[1] === "bootstrap" || c[1] === "kickstart")).toBe(false);
	});

	test("enrolled but the uplink is dead: restarts it without spending a code", async () => {
		const h = harness({ stdin: "" });
		writeCredential(h.ctx.env, CREDENTIAL);
		saveEnrollment(h.ctx, {
			hostId: "host_9",
			organizationId: "org_1",
			apiUrl: API,
			relayUrl: REPLY.relayUrl,
			enrolledAt: 1,
		});
		expect(await run(h)).toBe(0);
		expect(h.bodies).toEqual([]);
		expect(h.spawned).toHaveLength(1);
		expect(doc(h.ctx)).toMatchObject({ hostId: "host_9" });
	});

	test("imports <cache>/goldens and reports the cache's imageKey at enrol", async () => {
		const seen: string[] = [];
		const h = harness({
			goldens: async (dir) => {
				seen.push(dir);
				return ok([imported, stale]);
			},
		});
		const cache = cacheDir(h.ctx, "abc123");
		h.ctx.argv = ["bootstrap", "--cache", cache, "--json"];
		expect(await run(h)).toBe(0);
		expect(seen).toEqual([join(cache, "goldens")]);
		expect(JSON.parse(h.bodies[0] ?? "{}").imageKey).toBe("abc123");
		expect(doc(h.ctx)).toMatchObject({
			imageKey: "abc123",
			goldens: { status: "imported", imported: 1, skipped: [{ name: "warden-golden-b", reason: "stale" }] },
		});
	});

	test("a golden already on the machine counts as usable", async () => {
		const h = harness({
			goldens: async () => ok([{ ...stale, udid: "U2", reason: "already on this machine" }]),
		});
		h.ctx.argv = ["bootstrap", "--cache", cacheDir(h.ctx, "abc123"), "--json"];
		await run(h);
		expect(doc(h.ctx)).toMatchObject({ imageKey: "abc123", goldens: { status: "imported" } });
	});

	test.each<[string, BootstrapDeps["importGoldens"], string]>([
		["all mismatched", async () => ok([stale]), "skipped"],
		["import error", async () => err("simctl is not there"), "failed"],
		[
			"import throws",
			async () => {
				throw new Error("disk");
			},
			"failed",
		],
	])("golden %s is not a failure, and no imageKey is claimed", async (_name, goldens, status) => {
		const h = harness({ goldens });
		h.ctx.argv = ["bootstrap", "--cache", cacheDir(h.ctx, "abc123"), "--json"];
		expect(await run(h)).toBe(0);
		expect(doc(h.ctx)).toMatchObject({ status: "ready", goldens: { status } });
		expect(JSON.parse(h.bodies[0] ?? "{}")).not.toHaveProperty("imageKey");
	});

	test("a missing cache directory is only a note", async () => {
		const h = harness();
		h.ctx.argv = ["bootstrap", "--cache", join(h.ctx.cwd, "nope"), "--json"];
		expect(await run(h)).toBe(0);
		expect(h.imports).toEqual([]);
		expect(doc(h.ctx)).toMatchObject({ goldens: { status: "none" } });
	});

	test("an unreadable cache manifest only drops the imageKey", async () => {
		const h = harness({ goldens: async () => ok([imported]) });
		const cache = cacheDir(h.ctx);
		writeFileSync(join(cache, "manifest.json"), "{nope");
		h.ctx.argv = ["bootstrap", "--cache", cache, "--json"];
		expect(await run(h)).toBe(0);
		expect(JSON.parse(h.bodies[0] ?? "{}")).not.toHaveProperty("imageKey");
	});

	test("neither macOS nor Linux: not supported, nothing read or changed", async () => {
		const h = harness({ os: "win32" });
		expect(await run(h)).toBe(1);
		expect(printed(h.ctx)).toContain("not supported");
		expect(h.bodies).toEqual([]);
		expect(h.exec).toEqual([]);
	});

	test("is hidden from help", async () => {
		const h = harness({ argv: ["--help"] });
		await run(h);
		expect(printed(h.ctx)).not.toContain("bootstrap");
	});
});

describe("warden host bootstrap on Linux", () => {
	const linux = (o: Options = {}) => harness({ os: "linux", ...o });
	const unit = (h: Harness) => systemdUnitPath(h.ctx.env);
	const ran = (h: Harness) => h.exec.map((c) => c.join(" "));

	test("a usable user manager gets a systemd unit, with capacity on and the managed headroom", async () => {
		const h = linux({ systemd: true });
		expect(await run(h)).toBe(0);
		expect(doc(h.ctx)).toMatchObject({ status: "ready", supervisor: "systemd" });
		const text = readFileSync(unit(h), "utf8");
		expect(text).toContain('Environment="WARDEN_CAPACITY=on"');
		expect(text).toContain('Environment="WARDEN_CAPACITY_HEADROOM_GB=4"');
		expect(h.spawned).toEqual([]);
		expect(ran(h)).toContain("systemctl --user restart warden-host-uplink.service");
		expect(h.exec.some((c) => c[0] === "launchctl")).toBe(false);
	});

	const ANDROID = {
		ANDROID_HOME: "/opt/android",
		ANDROID_SDK_ROOT: "/opt/android",
		ANDROID_AVD_HOME: "/cache/avd",
		PATH: "/opt/android/platform-tools:/opt/android/emulator:/usr/bin",
	};

	test("the unit carries the Android SDK variables that are set, and nothing else from the shell", async () => {
		const h = linux({ systemd: true });
		h.ctx.env = { ...h.ctx.env, ...ANDROID, ANDROID_SECRET_KEY: "s3cret", WARDEN_HOST_TOKEN: "tok" };
		expect(await run(h)).toBe(0);
		const text = readFileSync(unit(h), "utf8");
		for (const [key, value] of Object.entries(ANDROID)) expect(text).toContain(`Environment="${key}=${value}"`);
		expect(text).not.toContain("s3cret");
		expect(text).not.toContain("WARDEN_HOST_TOKEN");
	});

	test("the unit omits the Android SDK variables that are not set", async () => {
		const h = linux({ systemd: true });
		h.ctx.env = { ...h.ctx.env, ANDROID_AVD_HOME: "" };
		expect(await run(h)).toBe(0);
		const text = readFileSync(unit(h), "utf8");
		expect(text).not.toContain("ANDROID_");
		expect(text).toContain('Environment="PATH=/usr/bin"');
	});

	test("the detached supervisor gets the Android SDK variables and no host token", async () => {
		const h = linux();
		h.ctx.env = { ...h.ctx.env, ...ANDROID, WARDEN_HOST_TOKEN: "tok" };
		expect(await run(h)).toBe(0);
		expect(h.spawned[0]?.env).toMatchObject(ANDROID);
		expect(h.spawned[0]?.env.WARDEN_HOST_TOKEN).toBeUndefined();
	});

	test("no user manager: the detached supervisor, with no unit and no launchctl", async () => {
		const h = linux();
		expect(await run(h)).toBe(0);
		expect(doc(h.ctx)).toMatchObject({ supervisor: "detached" });
		expect(h.spawned.map((s) => s.argv)).toEqual([[...SELF, "host", "bootstrap", "--supervise"]]);
		expect(existsSync(unit(h))).toBe(false);
		expect(h.exec.some((c) => c[0] === "launchctl")).toBe(false);
	});

	test.each([false, true])("a re-run with a live uplink (systemd %p) is a no-op", async (systemd) => {
		const h = linux({ systemd });
		await run(h);
		const first = doc(h.ctx);
		h.ctx.stdout.length = 0;
		h.exec.length = 0;
		expect(await run(h)).toBe(0);
		expect(doc(h.ctx)).toEqual(first);
		expect(h.bodies).toHaveLength(1);
		expect(h.spawned.length).toBe(systemd ? 0 : 1);
		expect(h.exec.some((c) => ["enable", "start", "restart", "daemon-reload"].includes(c[2] ?? ""))).toBe(false);
	});

	test.each([false, true])("the code is never on argv, in env, the unit or output (systemd %p)", async (systemd) => {
		const h = linux({ systemd });
		await run(h);
		const written = existsSync(unit(h)) ? readFileSync(unit(h), "utf8") : "";
		const everything = JSON.stringify([h.exec, h.spawned]) + written + printed(h.ctx);
		expect(everything).not.toContain(CODE);
		expect(everything).not.toContain(CREDENTIAL);
	});

	test("iOS goldens are skipped quietly, and no imageKey is claimed", async () => {
		const h = linux();
		h.ctx.argv = ["bootstrap", "--cache", cacheDir(h.ctx, "abc123"), "--json"];
		expect(await run(h)).toBe(0);
		expect(h.imports).toEqual([]);
		expect(doc(h.ctx)).toMatchObject({ goldens: { status: "none" } });
		expect(JSON.parse(h.bodies[0] ?? "{}")).not.toHaveProperty("imageKey");
		expect(JSON.parse(h.bodies[0] ?? "{}").os).toBe("linux");
	});

	test("unenroll removes the unit", async () => {
		const h = linux({ systemd: true });
		await run(h);
		h.ctx.argv = ["unenroll"];
		expect(await run(h)).toBe(0);
		expect(existsSync(unit(h))).toBe(false);
		expect(ran(h)).toContain("systemctl --user disable --now warden-host-uplink.service");
	});

	test("unenroll stops a detached supervisor", async () => {
		const h = linux();
		await run(h);
		h.ctx.argv = ["unenroll"];
		expect(await run(h)).toBe(0);
		expect(ran(h)).toContain("kill 4242");
		expect(existsSync(supervisorPidPath(h.ctx.env))).toBe(false);
	});
});

describe("platformSupport", () => {
	test("macOS and Linux", () => {
		expect(platformSupport("darwin").supported).toBe(true);
		expect(platformSupport("linux").supported).toBe(true);
		expect(platformSupport("win32").supported).toBe(false);
	});
});

describe("chooseSupervisor", () => {
	const fake = (kind: UplinkSupervisor["kind"]): UplinkSupervisor => ({
		kind,
		live: async () => false,
		start: async () => ok(undefined),
	});
	const both = { system: fake("launch-agent"), detached: fake("detached") };

	test.each([
		[true, "launch-agent"],
		[false, "detached"],
	] as const)("GUI session %p -> %s", async (gui, kind) => {
		expect((await chooseSupervisor({ ...both, usable: async () => gui })).kind).toBe(kind);
	});
});

describe("superviseUplink", () => {
	const supervise = async (codes: number[], stopped: () => boolean = () => false) => {
		const sleeps: number[] = [];
		let runs = 0;
		await superviseUplink({
			run: async () => codes[runs++] ?? 0,
			sleep: async (ms) => {
				sleeps.push(ms);
			},
			stopped,
		});
		return { runs, sleeps };
	};

	test("a crash is restarted after a pause, exit 0 is not", async () => {
		expect(await supervise([1, 137, 0])).toEqual({ runs: 3, sleeps: [10_000, 10_000] });
	});

	test("asked to stop: no restart", async () => {
		expect((await supervise([1, 1], () => true)).runs).toBe(1);
	});

	test("a 4410 close ends the uplink with exit 0, so it is not restarted", async () => {
		const h = harness();
		writeCredential(h.ctx.env, CREDENTIAL);
		saveEnrollment(h.ctx, {
			hostId: "host_1",
			organizationId: "org_1",
			apiUrl: API,
			relayUrl: REPLY.relayUrl,
			enrolledAt: 1,
		});
		let dials = 0;
		const connect: Connect = () => {
			dials++;
			return {
				send: () => undefined,
				close: () => undefined,
				on: (handlers) => queueMicrotask(() => handlers.close(RELAY_CLOSE.sessionEnded)),
			};
		};
		let runs = 0;
		await superviseUplink({
			run: () => {
				runs++;
				return uplinkHost(h.ctx, {}, { connect });
			},
			sleep: async () => undefined,
			stopped: () => false,
		});
		expect({ runs, dials }).toEqual({ runs: 1, dials: 1 });
	});

	test("the LaunchAgent does not restart a clean exit either", () => {
		const env = { HOME: "/h", WARDEN_HOME: "/h/.warden" };
		const plist = servicePlist({ self: SELF, paths: servicePaths(env), env });
		expect(plist).toContain("<key>SuccessfulExit</key>\n\t\t<false/>");
	});
});

describe("warden host bootstrap --supervise", () => {
	test("runs the uplink until it exits 0 and clears its pid file", async () => {
		const h = harness({ argv: ["bootstrap", "--supervise"] });
		const runs: string[][] = [];
		const codes = [1, 0];
		mkdirSync(join(h.ctx.env.WARDEN_HOME ?? "", "hosts"), { recursive: true });
		writeFileSync(supervisorPidPath(h.ctx.env), `${process.pid}\n`);
		h.ctx.sleep = async () => undefined;
		h.deps.bootstrap = {
			...h.deps.bootstrap,
			runChild: async (argv) => {
				runs.push([...argv]);
				return codes.shift() ?? 0;
			},
		};
		expect(await run(h)).toBe(0);
		expect(runs).toHaveLength(2);
		expect(runs[0]?.slice(0, 4)).toEqual([...SELF, "host", "uplink", "--token-file"]);
		expect(existsSync(supervisorPidPath(h.ctx.env))).toBe(false);
	});
});
