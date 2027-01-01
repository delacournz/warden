#!/usr/bin/env bun
/**
 * The host matrix: this machine as its own warden host over a user-level sshd, with a `WARDEN_HOME` per side.
 * claim → push → drive → one spec → view frame → dev-client push → release, one cell each (`matrix.ts`). Writes
 * `host-matrix.json`, `logs/` and the spec's results under `--work`. For CI (`.github/workflows/host-matrix.yml`): it
 * boots a simulator. The `app-dev` cell never builds: `--seed-builds` must hold the example app's dev client.
 *
 * `--route relay` reaches the host through the relay instead of ssh: the fake relay of the CLI's tests in this process,
 * a real `warden host uplink` on the host side and `host add --cloud` on the laptop. Same cells, plus `dev --host`:
 * a second simulator whose dev client loads from Metro on the laptop side. `relay-bytes` checks that the relay carried the run.
 *
 * `--route direct` is the same with a runner set to Tailscale only, dialled on this machine's own tailnet address:
 * `relay-bytes` then checks that not one byte of the run went through the relay. It needs a Tailscale with a network
 * interface (a userspace tailscaled gives a program no address to listen on), so off a tailnet every cell is skipped.
 *
 * `--platform android` claims an emulator, pushes the cached release APK and snapshots it (no `ssh` cell changes);
 * with no SDK or no AVD here every cell is skipped. `--host-add "<line>"` runs against a host on another machine, as
 * printed by `host attach` there, reached through `--proxy-command`: no sshd is started and nothing local is checked.
 *
 * `bun scripts/host-matrix/run.ts --work <dir> [--platform ios|android] [--route ssh|relay|direct]
 *   [--host-add <line> [--proxy-command <cmd>]] [--seed-builds <dir>] [--deadline-min <n>]`
 */
import { randomBytes } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { join, resolve } from "node:path";
import type { HostRecord } from "@delacour/warden-core/hosts/registry";
import { openStore } from "@delacour/warden-core/store";
import { err, ok, type Result } from "@delacour/warden-types/result";
import { saveEnrollment, uplinkTokenPath, writeCredential } from "../../apps/cli/src/hosts/enroll-store";
import { startFakeRelay } from "../../apps/cli/src/hosts/relay.testing";
import { wardenArgv } from "../../apps/cli/src/hosts/remote";
import { sshArgv } from "../../apps/cli/src/hosts/ssh";
import { DIRECT_PORT_ENV, tailnetIp } from "../../apps/cli/src/hosts/tailscale";
import { pngSize } from "../../apps/cli/src/hosts/view-page";
import { androidSdk, avdNames, SDK_VARIABLES } from "./android";
import { type HostAdd, parseHostAdd } from "./host-add";
import { HOST_ENV_FILE, HOST_ENV_MARKER, hostEnvFile } from "./host-env";
import {
	type CellDef,
	type CellId,
	type CellResult,
	errorAnnotation,
	exitCodeOf,
	type Outcome,
	report,
	runCells,
	summaryMarkdown,
} from "./matrix";
import { deviceCalls, parseShimLog, type ShimTool, shimScript } from "./shim";

export type RunResult = { code: number; stdout: string; stderr: string };
export type RunOptions = { env: Record<string, string>; cwd: string; timeoutMs: number; signal?: AbortSignal };

/** A long-lived child (the sshd of `host attach`, the view page). */
export type Child = {
	stdout(): string;
	stderr(): string;
	/** undefined while it runs */
	exitCode(): number | undefined;
	exited: Promise<number>;
	kill(signal: "SIGTERM" | "SIGKILL"): void;
};

export type MatrixFs = {
	exists(path: string): boolean;
	read(path: string): string;
	write(path: string, data: string | Uint8Array): void;
	mkdir(path: string): void;
	chmod(path: string, mode: number): void;
};

export type Relay = {
	/** also the `WARDEN_API_URL` that lists the host */
	url: string;
	relayUrl: string;
	hostId: string;
	/** the host's uplink has said hello */
	connected(): boolean;
	/** command bytes it carried, both ways */
	carriedBytes(): number;
	stop(): void;
};

export type RelayIdentity = { name: string; hostToken: string; userToken: string; network?: "tailnet" };

export type Enrollment = { hostId: string; organizationId: string; apiUrl: string; relayUrl: string };

export type Deps = {
	relay: { start(identity: RelayIdentity): Relay };
	/** what `warden host enroll` leaves on a host, without a warden-api to make a code */
	enroll(home: string, pin: Enrollment, token: string): void;
	run(argv: readonly string[], opts: RunOptions): Promise<RunResult>;
	spawn(argv: readonly string[], opts: { env: Record<string, string>; cwd: string }): Child;
	fetchBytes(url: string, timeoutMs: number): Promise<Result<Uint8Array>>;
	portOpen(port: number): Promise<boolean>;
	fs: MatrixFs;
	now(): number;
	sleep(ms: number): Promise<void>;
	log(line: string): void;
};

export type Platform = "ios" | "android";

/** Where the host is and how to reach it. */
export type Reach =
	| { route: "ssh" }
	| { route: "relay" }
	/** a runner that is Tailscale only: the relay knows it, and carries nothing */
	| { route: "direct" }
	/** another machine, already attached: what it printed, and how this one gets to it */
	| { route: "host-add"; hostAdd: HostAdd; proxyCommand?: string };

export type MatrixConfig = Reach & {
	root: string;
	workDir: string;
	bun: string;
	env: Record<string, string | undefined>;
	platform: Platform;
	/** a `$WARDEN_HOME/builds` whose cached app builds the laptop side starts with */
	seedBuilds?: string;
	/** aborting skips to cleanup */
	signal?: AbortSignal;
};

const HOST = "loop";
const BUNDLE_ID = "nz.co.delacour.warden.example";
const SPEC = "./e2e/app/onboarding.e2e.ts";
const MINUTE = 60_000;
/** not the default: a real Tailscale-only runner on this machine holds that one */
const DIRECT_PORT = "47610";
/** the fake relay stamps every dial with it, and the uplink refuses any other */
const ORGANIZATION = "org-1";

const CELLS: readonly CellDef[] = [
	{ id: "host-key", needs: [] },
	{ id: "attach", needs: ["host-key"] },
	{ id: "host-add", needs: ["attach"] },
	{ id: "host-doctor", needs: ["host-add"] },
	{ id: "claim", needs: ["host-doctor"] },
	{ id: "app-simulator", needs: ["claim"] },
	{ id: "ui-open", needs: ["app-simulator"] },
	{ id: "ui-snapshot", needs: ["ui-open"] },
	{ id: "ui-press", needs: ["ui-snapshot"] },
	{ id: "ui-wait", needs: ["ui-press"] },
	{ id: "spec", needs: ["app-simulator"] },
	{ id: "view-frame", needs: ["claim"] },
	// after everything that drives the app: the dev client replaces it under the same bundle id
	{ id: "app-dev", needs: ["app-simulator"] },
	// release needs the sshd: it stays ahead of attach-stop
	{ id: "release", needs: [], cleanup: true },
	{ id: "device-isolation", needs: [], cleanup: true },
	{ id: "device-gone", needs: [], cleanup: true },
	{ id: "attach-stop", needs: [], cleanup: true },
];

const ANDROID_CELLS: readonly CellDef[] = [
	{ id: "host-key", needs: [] },
	{ id: "attach", needs: ["host-key"] },
	{ id: "host-add", needs: ["attach"] },
	{ id: "host-doctor", needs: ["host-add"] },
	{ id: "claim", needs: ["host-doctor"] },
	{ id: "app-install", needs: ["claim"] },
	{ id: "ui-open", needs: ["app-install"] },
	{ id: "ui-snapshot", needs: ["ui-open"] },
	{ id: "release", needs: [], cleanup: true },
	{ id: "device-isolation", needs: [], cleanup: true },
	{ id: "device-gone", needs: [], cleanup: true },
	{ id: "attach-stop", needs: [], cleanup: true },
];

/** A host elsewhere starts its own sshd, and its devices are not this machine's to list. */
const NOT_ON_A_REMOTE_HOST: ReadonlySet<CellId> = new Set(["attach", "attach-stop", "device-gone", "app-dev"]);

export function cellsFor(route: Reach["route"], platform: Platform): readonly CellDef[] {
	if (platform === "android") return ANDROID_CELLS;
	if (route === "ssh") return CELLS;
	if (route === "host-add") {
		return CELLS.filter((c) => !NOT_ON_A_REMOTE_HOST.has(c.id)).map((c) =>
			c.id === "host-add" ? { ...c, needs: ["host-key"] } : c
		);
	}
	// with a relay also `dev --host`, before the cleanup cells, and what the relay carried once all of them have run
	const at = CELLS.findIndex((c) => c.cleanup);
	const stop = CELLS.findIndex((c) => c.id === "attach-stop");
	return [
		...CELLS.slice(0, at),
		// the same cached dev client, on a device of its own
		{ id: "dev-metro", needs: ["app-dev"] },
		...CELLS.slice(at, stop),
		{ id: "relay-bytes", needs: [], cleanup: true },
		...CELLS.slice(stop),
	];
}

/** The `android` row of `host doctor`, when the host says it lacks a tool. */
function androidWarning(doctor: unknown): string | undefined {
	const row = list(field(doctor, "checks")).find((c) => text(c, "name") === "android");
	return field(row, "warning") === true ? (text(row, "detail") ?? "android tools missing") : undefined;
}

/** The JSON document a `--json` command printed, or undefined (none, or not all of it yet). */
export function parseJson(text: string): unknown {
	try {
		return JSON.parse(text.trim()) as unknown;
	} catch {
		return undefined;
	}
}

const field = (value: unknown, key: string): unknown =>
	typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;
const text = (value: unknown, key: string): string | undefined => {
	const found = field(value, key);
	return typeof found === "string" ? found : undefined;
};
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

const isHostRecord = (value: unknown): value is HostRecord =>
	text(value, "name") !== undefined && text(field(value, "ssh"), "hostname") !== undefined;

const tail = (s: string): string => s.trim().split("\n").slice(-6).join(" | ").slice(-600);

const pass = (note?: string): Outcome => ({ kind: "pass", ...(note !== undefined ? { note } : {}) });
const fail = (detail: string): Outcome => ({ kind: "fail", detail });
const skip = (reason: string): Outcome => ({ kind: "skip", reason });

function cleanEnv(env: Record<string, string | undefined>): Record<string, string> {
	const drop = new Set(["NPM_TOKEN", "GH_TOKEN", "GITHUB_TOKEN", "WARDEN_BACKGROUND", "WARDEN_HOME"]);
	return Object.fromEntries(Object.entries(env).flatMap(([k, v]) => (v === undefined || drop.has(k) ? [] : [[k, v]])));
}

type Lease = { id: string; remoteId: string; udid: string; name: string };

type State = {
	publicKey?: string;
	attach?: Child;
	port?: number;
	hostKey?: string;
	claimTried: boolean;
	lease?: Lease;
	relay?: Relay;
};

/** Every cell's implementation over one run's dirs, envs and state. */
function createSteps(deps: Deps, config: MatrixConfig) {
	const { workDir, root, bun } = config;
	const paths = {
		laptop: join(workDir, "laptop"),
		host: join(workDir, "host"),
		shim: join(workDir, "shim"),
		logs: join(workDir, "logs"),
		spec: join(workDir, "spec"),
		shimLog: join(workDir, "shim-calls.log"),
		udid: join(workDir, "claimed-udid"),
		frame: join(workDir, "frame.png"),
	};
	const example = join(root, "apps", "example");
	const cli = join(root, "apps", "cli", "src", "cli.ts");
	const hostCli = join(root, "scripts", "host-matrix", "host-warden.ts");
	const common = {
		...cleanEnv(config.env),
		WARDEN_AUTO_GC: "0",
		// both homes are thrown away: a golden would take minutes to build and serve this one claim
		WARDEN_GOLDEN: "0",
		WARDEN_TELEMETRY_DISABLED: "1",
		DO_NOT_TRACK: "1",
	};
	const realPath = config.env.PATH ?? "/usr/bin:/bin";
	const direct = config.route === "direct";
	const relayed = config.route === "relay" || direct;
	const android = config.platform === "android";
	const hostName = config.route === "host-add" ? config.hostAdd.name : HOST;
	const adb = androidSdk(config.env)?.adb;
	const laptopEnv: Record<string, string> = { ...common, WARDEN_HOME: paths.laptop, PATH: `${paths.shim}:${realPath}` };
	const hostEnv = {
		...common,
		WARDEN_HOME: paths.host,
		PATH: realPath,
		[HOST_ENV_MARKER]: "1",
		...(direct ? { [DIRECT_PORT_ENV]: DIRECT_PORT } : {}),
	};
	// with no SDK variable `adb` comes from PATH: the shim, which logs what the laptop does to a device
	if (android) for (const key of SDK_VARIABLES) delete laptopEnv[key];
	const state: State = { claimTried: false };
	let cell: CellId = "host-key";
	const logs = new Map<CellId, string>();

	const record = (argv: readonly string[], result: RunResult): void => {
		const entry = `$ ${argv.join(" ")}\nexit ${result.code}\n${result.stdout}\n${result.stderr}\n`;
		const all = `${logs.get(cell) ?? ""}${entry}`;
		logs.set(cell, all);
		deps.fs.write(join(paths.logs, `${cell}.log`), all);
	};

	/** Run one command of the current cell; a cleanup command is never cut short by the run's abort. */
	const exec = async (
		argv: readonly string[],
		opts: { env?: Record<string, string>; cwd?: string; minutes?: number; cleanup?: boolean } = {}
	): Promise<RunResult> => {
		const result = await deps.run(argv, {
			env: opts.env ?? laptopEnv,
			cwd: opts.cwd ?? example,
			timeoutMs: (opts.minutes ?? 2) * MINUTE,
			...(config.signal && !opts.cleanup ? { signal: config.signal } : {}),
		});
		record(argv, result);
		return result;
	};

	const warden = (args: readonly string[], opts: Parameters<typeof exec>[1] = {}) =>
		exec([bun, cli, ...args, "--json"], opts);

	const errorOf = (result: RunResult): string => `exit ${result.code}: ${tail(`${result.stdout}\n${result.stderr}`)}`;
	const passIf = (result: RunResult): Outcome => (result.code === 0 ? pass() : fail(errorOf(result)));

	/** Wait for a child to print what `read` looks for. */
	async function awaitOutput<T>(child: Child, read: (json: unknown) => T | undefined, minutes = 1): Promise<Result<T>> {
		const deadline = deps.now() + minutes * MINUTE;
		for (;;) {
			const found = read(parseJson(child.stdout()));
			if (found !== undefined) return ok(found);
			const code = child.exitCode();
			if (code !== undefined) return err(`exited ${code}: ${tail(child.stderr())}`);
			if (deps.now() > deadline || config.signal?.aborted) return err(`no output in time: ${tail(child.stderr())}`);
			await deps.sleep(200);
		}
	}

	/** Wait for the host's uplink to reach the fake relay. */
	async function awaitUplink(child: Child, relay: Relay): Promise<Outcome> {
		const deadline = deps.now() + MINUTE;
		while (!relay.connected()) {
			const code = child.exitCode();
			if (code !== undefined) return fail(`host uplink exited ${code}: ${tail(child.stderr())}`);
			if (deps.now() > deadline || config.signal?.aborted) return fail(`no uplink in time: ${tail(child.stderr())}`);
			await deps.sleep(200);
		}
		return pass("uplink connected");
	}

	/** The relay's stand-in for a laptop key and grant: a session for the laptop, a credential for the host. */
	function enrollOnRelay(): Outcome {
		const [hostToken, userToken] = [randomBytes(16).toString("hex"), randomBytes(16).toString("hex")];
		const relay = deps.relay.start({
			name: HOST,
			hostToken,
			userToken,
			...(direct ? { network: "tailnet" as const } : {}),
		});
		state.relay = relay;
		const { hostId, url: apiUrl, relayUrl } = relay;
		deps.enroll(paths.host, { hostId, organizationId: ORGANIZATION, apiUrl, relayUrl }, hostToken);
		Object.assign(laptopEnv, { WARDEN_API_URL: apiUrl, WARDEN_TOKEN: userToken });
		return pass("enrolled on the fake relay");
	}

	async function uplink(): Promise<Outcome> {
		if (!state.relay) return fail("no relay");
		// the default path, named so the process line says which work dir it belongs to (the CI leftover check reads it)
		const tokenFile = uplinkTokenPath({ WARDEN_HOME: paths.host });
		const child = deps.spawn([bun, hostCli, "host", "uplink", "--token-file", tokenFile], { env: hostEnv, cwd: root });
		state.attach = child;
		return awaitUplink(child, state.relay);
	}

	async function addHost(args: readonly string[]): Promise<Outcome> {
		const added = await warden(["host", "add", hostName, ...args]);
		if (added.code !== 0) return fail(errorOf(added));
		const version = text(parseJson(added.stdout), "warden");
		if (version) return pass(`warden ${version}`);
		// `add` exits 0 and drops why the served `warden version` failed; `doctor` says it
		const why = await warden(["host", "doctor", hostName]);
		return fail(`the host answered no warden version; host doctor ${errorOf(why)}`);
	}

	/** `host add` against the loopback sshd `attach` started. */
	async function addLoopback(): Promise<Outcome> {
		const who = await exec(["id", "-un"]);
		const user = who.stdout.trim();
		if (who.code !== 0 || user === "") return fail(errorOf(who));
		const target = `${user}@127.0.0.1:${state.port}`;
		return addHost(["--ssh", target, "--host-key", state.hostKey ?? "", "--granted"]);
	}

	function addByRoute(): Promise<Outcome> {
		if (relayed) return addHost(["--cloud", "--host-id", state.relay?.hostId ?? ""]);
		if (config.route === "ssh") return addLoopback();
		const proxy = config.proxyCommand;
		return addHost([...config.hostAdd.args, ...(proxy ? ["--proxy-command", proxy] : [])]);
	}

	async function stop(child: Child): Promise<boolean> {
		child.kill("SIGTERM");
		const gone = await Promise.race([child.exited.then(() => true), deps.sleep(15_000).then(() => false)]);
		if (!gone) child.kill("SIGKILL");
		return gone;
	}

	function prepare(): void {
		for (const dir of [paths.laptop, paths.host, paths.shim, paths.logs, paths.spec]) deps.fs.mkdir(dir);
		deps.fs.write(paths.shimLog, "");
		deps.fs.write(paths.udid, "");
		const tools: [ShimTool, string | undefined][] = [
			["xcrun", "/usr/bin/xcrun"],
			["adb", adb],
		];
		for (const [tool, real] of tools) {
			const path = join(paths.shim, tool);
			deps.fs.write(path, shimScript({ tool, ...(real ? { real } : {}), log: paths.shimLog, udidFile: paths.udid }));
			deps.fs.chmod(path, 0o755);
		}
		deps.fs.write(join(paths.host, HOST_ENV_FILE), JSON.stringify(hostEnvFile(hostEnv)));
	}

	const leaseId = (): string => {
		if (!state.lease) throw new Error("no lease");
		return state.lease.id;
	};

	const ui = (args: readonly string[]) => warden(["ui", ...args, "--lease", leaseId()], { minutes: 3 });
	const open = (extra: readonly string[] = []) => ui(["open", BUNDLE_ID, "--timeout", "120000", ...extra]);

	const steps: Record<CellId, () => Promise<Outcome>> = {
		"host-key": async () => {
			if (relayed) return enrollOnRelay();
			const result = await warden(["host", "key"]);
			state.publicKey = text(parseJson(result.stdout), "publicKey");
			return result.code === 0 && state.publicKey ? pass() : fail(errorOf(result));
		},
		attach: async () => {
			if (relayed) return uplink();
			const argv = [bun, hostCli, "host", "attach", "--grant", state.publicKey ?? "", "--as", HOST];
			// `--for` is the backstop when this script is killed outright
			const child = deps.spawn([...argv, "--for", "45m", "--json"], { env: hostEnv, cwd: root });
			state.attach = child;
			const up = await awaitOutput(child, (json) => {
				const port = field(json, "port");
				const hostKey = text(json, "hostKey");
				return typeof port === "number" && hostKey ? { port, hostKey } : undefined;
			});
			if (!up.success) return fail(up.error);
			state.port = up.data.port;
			state.hostKey = up.data.hostKey;
			return pass(`port ${up.data.port}`);
		},
		"host-add": addByRoute,
		"host-doctor": async () => {
			const result = await warden(["host", "doctor", hostName]);
			const missing = android ? androidWarning(parseJson(result.stdout)) : undefined;
			return missing === undefined ? passIf(result) : fail(missing);
		},
		claim: async () => {
			state.claimTried = true;
			// --ttl past the run's deadline: nothing beats the local lease during a long push or spec, and a CI owner
			// has no pid, so a stale lease would have the keepalive release the device mid-run
			// a fresh machine of its own may still have its golden image to build
			const remote = config.route === "host-add";
			const args = ["claim", config.platform, "--host", hostName, "--wait", remote ? "20m" : "10m", "--ttl", "60m"];
			const result = await warden(args, { minutes: remote ? 25 : 15 });
			const [lease] = list(field(parseJson(result.stdout), "leases"));
			const id = text(lease, "leaseId");
			const remoteId = text(lease, "remoteLeaseId");
			const udid = text(lease, "udid");
			if (result.code !== 0 || !id || !remoteId || !udid) return fail(errorOf(result));
			state.lease = { id, remoteId, udid, name: text(lease, "name") ?? udid };
			deps.fs.write(paths.udid, udid);
			return pass(state.lease.name);
		},
		"app-simulator": async () =>
			passIf(await warden(["app", "ensure", "ios", "--lease", leaseId(), "--kind", "simulator"], { minutes: 20 })),
		"app-install": async () => {
			// the cache only: the workflow builds the APK for the host's ABI, and the laptop side has no SDK variables
			const args = ["app", "ensure", "android", "--lease", leaseId(), "--kind", "release", "--no-build", "--no-eas"];
			return passIf(await warden(args, { minutes: 10 }));
		},
		"ui-open": async () => passIf(await open()),
		"ui-snapshot": async () => {
			// the first look after a fresh boot can be degraded: relaunch and look again
			let last = "";
			for (let attempt = 1; attempt <= 3; attempt++) {
				// a fresh simulator is still migrating: well past the 5 s default, well inside the command's 3 minutes
				const seen = await ui(["snapshot", "-i", "--timeout", "60000"]);
				if (seen.code === 0 && seen.stdout.includes("welcome-next")) return pass(`attempt ${attempt}`);
				last = errorOf(seen);
				if (attempt < 3) await open(["--relaunch"]);
			}
			return fail(`welcome-next never showed: ${last}`);
		},
		"ui-press": async () => passIf(await ui(["press", "id=welcome-next"])),
		"ui-wait": async () => {
			// a press during the screen transition is dropped: send it again when the title has not moved
			let last = "";
			for (let attempt = 1; attempt <= 3; attempt++) {
				const moved = await ui(["wait", "id=welcome-title", "text=Plan", "--timeout", "8000"]);
				if (moved.code === 0) return pass(`attempt ${attempt}`);
				last = errorOf(moved);
				if (attempt < 3) await ui(["press", "id=welcome-next"]);
			}
			return fail(last);
		},
		spec: async () => {
			const lease = state.lease;
			const listed = await warden(["host", "ls"]);
			const hosts = list(field(parseJson(listed.stdout), "hosts")).filter(isHostRecord);
			const host = hosts.find((h) => h.name === hostName);
			if (!lease || !host) return fail(`no host record: ${errorOf(listed)}`);
			// the host-side lease id: `__driver-serve` runs there
			const driver = sshArgv(host, wardenArgv(host, ["__driver-serve", "--lease", lease.remoteId]), {
				home: paths.laptop,
				control: false,
				// a relayed host is dialled by a warden, and "this one" would be this script
				dialer: [bun, cli],
			});
			const result = await exec(
				[bun, "test", "--preload", "@delacour/warden-e2e/preload", "--timeout", "150000", SPEC],
				{
					minutes: 10,
					env: {
						...laptopEnv,
						WARDEN_UDID: lease.udid,
						WARDEN_DEVICE_NAME: lease.name,
						WARDEN_PLATFORM: "ios",
						WARDEN_BUNDLE_ID: BUNDLE_ID,
						WARDEN_HOST: hostName,
						WARDEN_HOST_DRIVER: JSON.stringify(driver),
						WARDEN_E2E_OUT: paths.spec,
					},
				}
			);
			return passIf(result);
		},
		"view-frame": async () => {
			// --keep: closing the view would otherwise release the lease and shut the device down
			const argv = [bun, cli, "view", leaseId(), "--browser", "--keep", "--json"];
			const child = deps.spawn(argv, { env: laptopEnv, cwd: example });
			try {
				const url = await awaitOutput(child, (json) => text(json, "url"));
				if (!url.success) return fail(url.error);
				let last = "";
				for (let attempt = 1; attempt <= 3; attempt++) {
					const frame = await deps.fetchBytes(new URL("frame", url.data).href, MINUTE);
					const size = frame.success ? pngSize(frame.data) : undefined;
					if (frame.success && size) {
						deps.fs.write(paths.frame, frame.data);
						return pass(`${size.width}x${size.height}`);
					}
					last = frame.success ? `${frame.data.length} bytes, not a PNG` : frame.error;
					await deps.sleep(2000);
				}
				return fail(last);
			} finally {
				await stop(child);
			}
		},
		"app-dev": async () => {
			// the cache only: the workflow provides the dev client, so a miss is a failure and never a build here
			const args = ["app", "ensure", "ios", "--lease", leaseId(), "--kind", "dev", "--no-build", "--no-eas"];
			const result = await warden(args, { minutes: 5 });
			const hash = text(parseJson(result.stdout), "hash");
			return result.code === 0 && hash?.endsWith(":dev") ? pass(hash) : fail(errorOf(result));
		},
		"dev-metro": async () => {
			const argv = [bun, cli, "dev", "ios", "--host", hostName, "--no-build", "--no-eas", "--json"];
			const child = deps.spawn(argv, { env: laptopEnv, cwd: example });
			let udid: string | undefined;
			let outcome: Outcome;
			try {
				const session = await awaitOutput(
					child,
					(json) => {
						const [lease, device] = [text(json, "leaseId"), text(json, "udid")];
						return lease && device ? { lease, device } : undefined;
					},
					12
				);
				udid = session.success ? session.data.device : undefined;
				// a dev client embeds no JS: its first screen is a bundle that came from Metro on this side
				outcome = session.success
					? passIf(
							await warden(["ui", "wait", "id=welcome-next", "--timeout", "120000", "--lease", session.data.lease], {
								minutes: 3,
							})
						)
					: fail(session.error);
			} finally {
				const gone = await stop(child);
				record(argv, { code: child.exitCode() ?? 0, stdout: child.stdout(), stderr: child.stderr() });
				if (!gone) outcome = fail("dev --host did not stop on SIGTERM");
				// dev leaves its simulator booted for the next session, and this host has none
				if (udid) await exec(["/usr/bin/xcrun", "simctl", "shutdown", udid], { env: hostEnv, cleanup: true });
			}
			return outcome;
		},
		release: async () => {
			if (!state.claimTried) return skip("nothing was claimed");
			const lease = state.lease;
			// a claim that failed half way may still have recorded a lease for this run's owner
			const which = lease ? [lease.id] : ["--mine"];
			const result = await warden(["release", ...which, "--shutdown"], { minutes: 5, cleanup: true });
			if (result.code !== 0) return fail(errorOf(result));
			const released = field(parseJson(result.stdout), "hostReleased");
			if (lease && !list(released).includes(lease.remoteId)) {
				return fail(`the host did not release ${lease.remoteId}: ${errorOf(result)}`);
			}
			return pass();
		},
		"device-isolation": async () => {
			if (!state.lease) return skip("nothing was claimed");
			const found = deviceCalls(parseShimLog(deps.fs.read(paths.shimLog)), state.lease.udid);
			if (found.unexpected.length > 0) {
				const calls = found.unexpected.map((c) => `${c.tool} ${c.args.join(" ")}`);
				return fail(`the laptop ran ${calls.length} call(s) on the host's device: ${tail(calls.join("\n"))}`);
			}
			return pass(found.known.length > 0 ? `${found.known.length} known log config call(s)` : undefined);
		},
		"device-gone": async () => {
			if (!state.lease) return skip("nothing was claimed");
			const listBooted = android
				? [adb ?? "adb", "devices"]
				: ["/usr/bin/xcrun", "simctl", "list", "devices", "booted", "-j"];
			const result = await exec(listBooted, {
				env: hostEnv,
				cleanup: true,
			});
			if (result.code !== 0) return fail(errorOf(result));
			if (result.stdout.includes(state.lease.udid)) return fail(`${state.lease.udid} is still booted`);
			// no longer this run's device: the workflow's leftover check must not shut down a later one under the same id
			deps.fs.write(paths.udid, "");
			return pass();
		},
		"relay-bytes": async () => {
			if (!state.lease || !state.relay) return skip("nothing was claimed");
			const bytes = state.relay.carriedBytes();
			if (direct === (bytes === 0)) return pass(`${bytes} bytes through the relay`);
			return fail(
				direct ? `${bytes} bytes went through the relay` : "the relay carried nothing: what ran the commands?"
			);
		},
		"attach-stop": async () => {
			const outcome = await stopHost();
			state.relay?.stop();
			return outcome;
		},
	};

	/** Stop the sshd or the uplink, keeping what it logged. */
	async function stopHost(): Promise<Outcome> {
		const serveLog = join(paths.host, "attach", "serve.log");
		if (deps.fs.exists(serveLog)) deps.fs.write(join(paths.logs, "host-serve.log"), deps.fs.read(serveLog));
		const child = state.attach;
		if (!child) return skip("the host side never started");
		const gone = await stop(child);
		deps.fs.write(join(paths.logs, "attach-stderr.log"), child.stderr());
		if (!gone) return fail(`host ${relayed ? "uplink" : "attach"} did not stop on SIGTERM`);
		if (state.port !== undefined && (await deps.portOpen(state.port))) {
			return fail(`sshd still listens on ${state.port}`);
		}
		return pass();
	}

	/** Start the laptop with the cached app builds, so the push cells do not build from source. */
	async function seed(): Promise<void> {
		const from = config.seedBuilds;
		if (!from || !deps.fs.exists(from)) return;
		const copied = await exec(["ditto", from, join(paths.laptop, "builds")], { minutes: 10 });
		if (copied.code !== 0) deps.log(`could not seed the build cache: ${tail(copied.stderr)}`);
	}

	return {
		prepare,
		seed,
		run(id: CellId): Promise<Outcome> {
			cell = id;
			return steps[id]();
		},
	};
}

/** Why the Android leg cannot run on this machine, or undefined. */
async function androidMissing(deps: Deps, config: MatrixConfig): Promise<string | undefined> {
	const sdk = androidSdk(config.env);
	if (!sdk || !deps.fs.exists(sdk.emulator)) return "no Android SDK with an emulator on this runner";
	const env = cleanEnv(config.env);
	const listed = await deps.run([sdk.emulator, "-list-avds"], { env, cwd: config.root, timeoutMs: MINUTE });
	return listed.code === 0 && avdNames(listed.stdout).length > 0 ? undefined : "no AVD on this runner";
}

/** Why the direct route cannot run on this machine, or undefined. */
async function tailnetMissing(deps: Deps, config: MatrixConfig): Promise<string | undefined> {
	const found = await tailnetIp(async (argv, opts) => {
		const env = cleanEnv({ ...config.env, ...opts?.env });
		const { code, ...output } = await deps.run(argv, { env, cwd: config.root, timeoutMs: MINUTE });
		return { ...output, exitCode: code };
	});
	return found.kind === "up" ? undefined : `this machine is not on a tailnet (${found.kind})`;
}

function missingHere(deps: Deps, config: MatrixConfig): Promise<string | undefined> {
	if (config.platform === "android") return androidMissing(deps, config);
	return config.route === "direct" ? tailnetMissing(deps, config) : Promise.resolve(undefined);
}

export async function runMatrix(deps: Deps, config: MatrixConfig): Promise<{ cells: CellResult[]; exitCode: 0 | 1 }> {
	const aborted = (): boolean => config.signal?.aborted === true;
	const done: CellResult[] = [];
	const write = () =>
		deps.fs.write(join(config.workDir, "host-matrix.json"), `${JSON.stringify(report(done, aborted()), null, 2)}\n`);
	const onResult = (cell: CellResult) => {
		done.push(cell);
		// after every cell: a run killed outright still says how far it got
		write();
		deps.log(`${cell.status.padEnd(7)} ${cell.id} (${cell.ms} ms)${cell.detail ? `: ${cell.detail}` : ""}`);
		if (cell.status === "fail") deps.log(errorAnnotation(cell.id, cell.detail ?? "failed"));
	};
	const defs = cellsFor(config.route, config.platform);
	deps.fs.mkdir(config.workDir);
	const missing = await missingHere(deps, config);
	if (missing !== undefined) {
		for (const { id } of defs) onResult({ id, status: "skipped", ms: 0, detail: missing });
		return { cells: done, exitCode: 0 };
	}
	const steps = createSteps(deps, config);
	steps.prepare();
	write();
	await steps.seed();
	const cells = await runCells(defs, (id) => steps.run(id), { now: deps.now, aborted, onResult });
	return { cells, exitCode: exitCodeOf(cells, aborted()) };
}

export type Args = Reach & { workDir: string; platform: Platform; seedBuilds?: string; deadlineMin: number };

const FLAGS = [
	"--work",
	"--route",
	"--platform",
	"--host-add",
	"--proxy-command",
	"--seed-builds",
	"--deadline-min",
] as const;
type Flag = (typeof FLAGS)[number];

const isFlag = (word: string | undefined): word is Flag => FLAGS.some((flag) => flag === word);
function flagValues(argv: readonly string[]): Result<Partial<Record<Flag, string>>> {
	const values: Partial<Record<Flag, string>> = {};
	for (let i = 0; i < argv.length; i += 2) {
		const [flag, value] = [argv[i], argv[i + 1]];
		if (value === undefined) return err(`${flag}: needs a value`);
		if (!isFlag(flag)) return err(`unknown flag ${flag}`);
		values[flag] = value;
	}
	return ok(values);
}

function parseReach(values: Partial<Record<Flag, string>>): Result<Reach> {
	const { "--route": route, "--host-add": line, "--proxy-command": proxyCommand } = values;
	if (line !== undefined) {
		if (route !== undefined) return err("--host-add is its own route: drop --route");
		const hostAdd = parseHostAdd(line);
		if (!hostAdd.success) return hostAdd;
		return ok({ route: "host-add", hostAdd: hostAdd.data, ...(proxyCommand ? { proxyCommand } : {}) });
	}
	if (proxyCommand !== undefined) return err("--proxy-command goes with --host-add");
	if (route === undefined || route === "ssh") return ok({ route: "ssh" });
	return route === "relay" || route === "direct" ? ok({ route }) : err("--route: ssh, relay or direct");
}

export function parseArgs(argv: readonly string[]): Result<Args> {
	const values = flagValues(argv);
	if (!values.success) return values;
	const {
		"--work": workDir,
		"--platform": platform = "ios",
		"--seed-builds": seed,
		"--deadline-min": min = "35",
	} = values.data;
	if (workDir === undefined) return err("--work <dir> is required");
	if (platform !== "ios" && platform !== "android") return err("--platform: ios or android");
	const reach = parseReach(values.data);
	if (!reach.success) return reach;
	if (platform === "android" && reach.data.route !== "ssh") return err("--platform android runs over ssh only");
	const deadlineMin = Number(min);
	if (!Number.isFinite(deadlineMin) || deadlineMin <= 0) return err("--deadline-min: a number of minutes");
	return ok({ ...reach.data, workDir, platform, deadlineMin, ...(seed !== undefined ? { seedBuilds: seed } : {}) });
}

/** Collect a stream as it arrives, so a child's output can be read while it runs. */
function collect(stream: ReadableStream<Uint8Array>): { text: () => string; done: Promise<void> } {
	let seen = "";
	const done = (async () => {
		const decoder = new TextDecoder();
		for await (const chunk of stream) seen += decoder.decode(chunk, { stream: true });
	})().catch(() => {});
	return { text: () => seen, done };
}

/** The relay of the CLI's own tests, as this process's server. */
function startRelay(identity: RelayIdentity): Relay {
	const relay = startFakeRelay({ ...identity, org: ORGANIZATION });
	return {
		url: relay.url,
		relayUrl: relay.relayUrl,
		hostId: relay.hostId,
		connected: () => relay.hostFrames.some((f) => f.t === "hello"),
		carriedBytes: () => relay.dataFrames.reduce((sum, frame) => sum + frame.bytes, 0),
		stop: relay.stop,
	};
}

function realDeps(): Deps {
	return {
		relay: { start: startRelay },
		enroll(home, pin, token) {
			const env = { WARDEN_HOME: home };
			writeCredential(env, token);
			const store = openStore(join(home, "warden.db"));
			saveEnrollment({ env, store: () => store }, { ...pin, enrolledAt: Date.now() });
			store.close();
		},
		async run(argv, opts) {
			try {
				const child = Bun.spawn([...argv], {
					cwd: opts.cwd,
					env: opts.env,
					stdin: "ignore",
					stdout: "pipe",
					stderr: "pipe",
					timeout: opts.timeoutMs,
					killSignal: "SIGKILL",
					...(opts.signal ? { signal: opts.signal } : {}),
				});
				const stdout = collect(child.stdout);
				const stderr = collect(child.stderr);
				const code = await child.exited;
				// an ssh control master outlives its command and can hold the pipes open: wait a moment, not forever
				await Promise.race([Promise.all([stdout.done, stderr.done]), Bun.sleep(2000)]);
				const killed = child.signalCode ? `\nkilled by ${child.signalCode}` : "";
				return { code, stdout: stdout.text(), stderr: `${stderr.text()}${killed}` };
			} catch (error) {
				return { code: 127, stdout: "", stderr: error instanceof Error ? error.message : String(error) };
			}
		},
		spawn(argv, opts) {
			const child = Bun.spawn([...argv], {
				cwd: opts.cwd,
				env: opts.env,
				stdin: "ignore",
				stdout: "pipe",
				stderr: "pipe",
			});
			const stdout = collect(child.stdout);
			const stderr = collect(child.stderr);
			return {
				stdout: stdout.text,
				stderr: stderr.text,
				exitCode: () => child.exitCode ?? (child.signalCode ? 1 : undefined),
				exited: child.exited,
				kill: (signal) => child.kill(signal),
			};
		},
		async fetchBytes(url, timeoutMs) {
			try {
				const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
				if (!response.ok) return err(`GET frame: ${response.status} ${await response.text()}`);
				return ok(new Uint8Array(await response.arrayBuffer()));
			} catch (error) {
				return err(error instanceof Error ? error.message : String(error));
			}
		},
		portOpen(port) {
			return new Promise((done) => {
				const socket = connect({ host: "127.0.0.1", port });
				const answer = (open: boolean) => {
					socket.destroy();
					done(open);
				};
				socket.once("connect", () => answer(true));
				socket.once("error", () => answer(false));
			});
		},
		fs: {
			exists: existsSync,
			read: (path) => (existsSync(path) ? readFileSync(path, "utf8") : ""),
			write: (path, data) => writeFileSync(path, data),
			mkdir: (path) => void mkdirSync(path, { recursive: true, mode: 0o700 }),
			chmod: chmodSync,
		},
		now: Date.now,
		sleep: (ms) => Bun.sleep(ms),
		log: (line) => void process.stdout.write(`${line}\n`),
	};
}

async function main(argv: readonly string[]): Promise<number> {
	const args = parseArgs(argv);
	if (!args.success) {
		process.stderr.write(`host-matrix: ${args.error}\n`);
		return 1;
	}
	const abort = new AbortController();
	const stop = () => abort.abort();
	process.on("SIGINT", stop);
	process.on("SIGTERM", stop);
	const deadline = setTimeout(stop, args.data.deadlineMin * MINUTE);
	const deps = realDeps();
	const { deadlineMin: _, workDir, ...rest } = args.data;
	const { cells, exitCode } = await runMatrix(deps, {
		...rest,
		root: resolve(import.meta.dir, "..", ".."),
		workDir: resolve(workDir),
		bun: process.execPath,
		env: process.env,
		signal: abort.signal,
	});
	clearTimeout(deadline);
	const summary = process.env.GITHUB_STEP_SUMMARY;
	if (summary)
		appendFileSync(summary, `## host matrix (${args.data.platform}, ${args.data.route})\n\n${summaryMarkdown(cells)}`);
	return exitCode;
}

if (import.meta.main) {
	// exit only once stdout has flushed; a child's open pipe would otherwise hold the process
	main(process.argv.slice(2)).then((code) => process.stdout.write("", () => process.exit(code)));
}
