import { existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { ImportedGolden } from "@delacour/warden-core/golden/ios-golden-archive";
import { type AsyncResult, err, ok, type Result } from "@delacour/warden-types/result";
import { resolveOwner } from "../claim-flags";
import type { CommandContext } from "../context";
import { emit, note, reportError } from "../output";
import { selfCommand } from "../self-command";
import { checkCode, enrollApi, enrollWithCode } from "./enroll";
import { readEnrollment, uplinkTokenPath } from "./enroll-store";
import { installService, type ServiceEnv, servicePaths, serviceStatus, startService } from "./service";
import {
	detachedRunning,
	installSystemdUnit,
	startSystemdUnit,
	supervisorPidPath,
	systemdRunning,
	systemdUsable,
} from "./service-linux";

/**
 * `warden host bootstrap`: what a backend runs once on a freshly provisioned machine, the single-use enrollment code
 * on stdin. It imports cached goldens (macOS), enrolls (no LaunchAgent of `host enroll`'s own) and starts the uplink
 * under supervision with capacity on. Nobody is at this machine: it never prompts, and a re-run while the uplink is live
 * changes nothing. The code never reaches argv, env, output or an error.
 */

type Env = Record<string, string | undefined>;

export type BootstrapFlags = {
	cache?: string;
	/** internal: this process is the detached supervisor */
	supervise?: true;
	json?: true;
};

/** What bootstrap reaches beyond the context; tests inject all of it. */
export type BootstrapDeps = {
	/** the user id whose GUI session is probed (default `process.getuid()`) */
	uid?: number;
	/** the warden argv the supervisor runs (default: this one) */
	self?: readonly string[];
	stdinTty?: boolean;
	/** is there a logged-in GUI session (default: `launchctl print gui/<uid>` succeeds) */
	hasGuiSession?: () => Promise<boolean>;
	/** Linux: can a systemd user unit keep the uplink running (default: `service-linux.ts` `systemdUsable`) */
	hasUserSystemd?: () => Promise<boolean>;
	/** start a process that outlives this one; the pid */
	spawnDetached?: (argv: readonly string[], env: Env, log: { stdout: string; stderr: string }) => Result<number>;
	/** run one uplink to its end; the exit code */
	runChild?: (argv: readonly string[], env: Env, signal: AbortSignal) => Promise<number>;
	importGoldens?: (dir: string) => AsyncResult<ImportedGolden[]>;
};

/**
 * How the uplink is kept running. The system's own supervisor (a LaunchAgent in `gui/<uid>` on macOS, a systemd user
 * unit on Linux) when it can be used, which is not known until it is tried, else a detached supervisor process.
 */
export type UplinkSupervisor = {
	kind: "launch-agent" | "systemd" | "detached";
	/** an uplink is running (or being supervised) now */
	live: () => Promise<boolean>;
	start: () => Promise<Result<void>>;
};

export type GoldenReport =
	| { status: "none"; note: string }
	| { status: "failed"; note: string }
	| { status: "imported" | "skipped"; imported: number; skipped: Array<{ name: string; reason: string }> };

export type BootstrapDoc = {
	status: "ready";
	hostId: string;
	organizationId: string;
	supervisor: UplinkSupervisor["kind"];
	goldens: GoldenReport;
	imageKey?: string;
};

export type PlatformSupport = { supported: true } | { supported: false; message: string };

/** The one place that says where bootstrap works. */
export function platformSupport(os: NodeJS.Platform): PlatformSupport {
	if (os === "darwin" || os === "linux") return { supported: true };
	return { supported: false, message: `host bootstrap is not supported on ${os}: macOS and Linux only` };
}

const SCOPE = "host bootstrap";
const META = "host_bootstrap";
/** A provisioned machine runs nothing but warden, so it keeps less back than a person's Mac. */
const MANAGED_HEADROOM_GB = "4";
/** the pause before a crashed uplink is started again (the LaunchAgent's `ThrottleInterval`) */
const RESTART_DELAY_MS = 10_000;
const IMAGE_KEY = /^[A-Za-z0-9_.:-]{1,128}$/;
/** `importGoldens`' reason for a golden that needs no import */
const ALREADY_HERE = "already on this machine";

export { supervisorPidPath };

/** The uplink's environment: capacity on, the managed headroom unless one is set, no token. */
function managedEnv(env: Env): Env {
	const { WARDEN_HOST_TOKEN: _, ...rest } = env;
	return {
		...rest,
		WARDEN_CAPACITY: "on",
		WARDEN_CAPACITY_HEADROOM_GB: env.WARDEN_CAPACITY_HEADROOM_GB || MANAGED_HEADROOM_GB,
	};
}

function launchAgentSupervisor(s: ServiceEnv, self: readonly string[]): UplinkSupervisor {
	return {
		kind: "launch-agent",
		live: async () => (await serviceStatus(s)).kind === "running",
		start: async () => {
			installService(s, self);
			const started = await startService(s);
			return started.success ? ok(undefined) : started;
		},
	};
}

function systemdSupervisor(s: ServiceEnv, self: readonly string[]): UplinkSupervisor {
	return {
		kind: "systemd",
		live: () => systemdRunning(s),
		start: async () => {
			installSystemdUnit(s, self);
			return startSystemdUnit(s);
		},
	};
}

const spawnDetachedBun: NonNullable<BootstrapDeps["spawnDetached"]> = (argv, env, log) => {
	try {
		const proc = Bun.spawn([...argv], {
			env,
			stdin: "ignore",
			stdout: openSync(log.stdout, "a", 0o600),
			stderr: openSync(log.stderr, "a", 0o600),
			detached: true,
		});
		proc.unref();
		return ok(proc.pid);
	} catch (e) {
		return err(e instanceof Error ? e.message : String(e));
	}
};

/** `<self> host bootstrap --supervise` in its own session, found again by its pid file and command line. */
function detachedSupervisor(ctx: CommandContext, self: readonly string[], deps: BootstrapDeps): UplinkSupervisor {
	return {
		kind: "detached",
		live: async () =>
			(await detachedRunning({ env: ctx.env, exec: ctx.exec, os: ctx.os ?? process.platform })) !== undefined,
		start: async () => {
			const paths = servicePaths(ctx.env);
			mkdirSync(paths.logDir, { recursive: true, mode: 0o700 });
			const spawned = (deps.spawnDetached ?? spawnDetachedBun)(
				[...self, "host", "bootstrap", "--supervise"],
				managedEnv(ctx.env),
				paths
			);
			if (!spawned.success) return spawned;
			mkdirSync(dirname(supervisorPidPath(ctx.env)), { recursive: true, mode: 0o700 });
			writeFileSync(supervisorPidPath(ctx.env), `${spawned.data}\n`, { mode: 0o600 });
			return ok(undefined);
		},
	};
}

/** The system's supervisor and how to tell it can be used here, and the process that stands in when it cannot. */
export type Supervisors = {
	system: UplinkSupervisor;
	usable: () => Promise<boolean>;
	detached: UplinkSupervisor;
};

export async function chooseSupervisor({ system, usable, detached }: Supervisors): Promise<UplinkSupervisor> {
	return (await usable()) ? system : detached;
}

function platformSupervisors(ctx: CommandContext, deps: BootstrapDeps): Supervisors {
	const uid = deps.uid ?? process.getuid?.() ?? 0;
	const self = deps.self ?? selfCommand();
	const service: ServiceEnv = { env: managedEnv(ctx.env), exec: ctx.exec, uid };
	const detached = detachedSupervisor(ctx, self, deps);
	if ((ctx.os ?? process.platform) === "linux") {
		const usable = deps.hasUserSystemd ?? (() => systemdUsable(service));
		return { system: systemdSupervisor(service, self), usable, detached };
	}
	const hasGui = async () => (await ctx.exec(["launchctl", "print", `gui/${uid}`])).exitCode === 0;
	return { system: launchAgentSupervisor(service, self), usable: deps.hasGuiSession ?? hasGui, detached };
}

/** Restart the uplink after a crash. Exit 0 is final (`uplinkHost`: session ended, credential revoked, stopped). */
export async function superviseUplink(o: {
	run: () => Promise<number>;
	sleep: (ms: number) => Promise<void>;
	stopped: () => boolean;
}): Promise<void> {
	for (;;) {
		const code = await o.run();
		if (code === 0 || o.stopped()) return;
		await o.sleep(RESTART_DELAY_MS);
		if (o.stopped()) return;
	}
}

const runChildBun: NonNullable<BootstrapDeps["runChild"]> = async (argv, env, signal) => {
	const proc = Bun.spawn([...argv], { env, stdin: "ignore", stdout: "inherit", stderr: "inherit" });
	const stop = () => proc.kill("SIGTERM");
	signal.addEventListener("abort", stop, { once: true });
	try {
		return await proc.exited;
	} finally {
		signal.removeEventListener("abort", stop);
	}
};

async function supervise(ctx: CommandContext, deps: BootstrapDeps): Promise<number> {
	const argv = [...(deps.self ?? selfCommand()), "host", "uplink", "--token-file", uplinkTokenPath(ctx.env)];
	const stop = new AbortController();
	const onSignal = () => stop.abort();
	process.on("SIGINT", onSignal);
	process.on("SIGTERM", onSignal);
	try {
		await superviseUplink({
			run: () => (deps.runChild ?? runChildBun)(argv, ctx.env, stop.signal),
			sleep: ctx.sleep ?? ((ms) => Bun.sleep(ms)),
			stopped: () => stop.signal.aborted,
		});
		return 0;
	} finally {
		process.off("SIGINT", onSignal);
		process.off("SIGTERM", onSignal);
		rmSync(supervisorPidPath(ctx.env), { force: true });
	}
}

async function defaultImportGoldens(ctx: CommandContext, dir: string): AsyncResult<ImportedGolden[]> {
	const { importGoldens } = await import("@delacour/warden-core/golden/ios-golden-archive");
	const { goldenDeps } = await import("../golden-deps");
	return importGoldens(goldenDeps(ctx, resolveOwner(ctx)), dir);
}

/** Import `<cache>/goldens`. Nothing here is a failure: without a golden the first claim builds one. */
async function importCached(
	ctx: CommandContext,
	cache: string | undefined,
	deps: BootstrapDeps
): Promise<GoldenReport> {
	if (cache === undefined) return { status: "none", note: "no --cache" };
	if ((ctx.os ?? process.platform) !== "darwin") return { status: "none", note: "iOS goldens are for macOS" };
	const dir = join(resolve(ctx.cwd, cache), "goldens");
	if (!existsSync(dir)) return { status: "none", note: "the cache has no goldens directory" };
	let result: Result<ImportedGolden[]>;
	try {
		result = await (deps.importGoldens ?? ((d) => defaultImportGoldens(ctx, d)))(dir);
	} catch (e) {
		result = err(e instanceof Error ? e.message : String(e));
	}
	if (!result.success) return { status: "failed", note: result.error };
	const skipped = result.data.flatMap((g) =>
		g.imported || g.reason === ALREADY_HERE ? [] : [{ name: g.name, reason: g.reason }]
	);
	const usable = result.data.length - skipped.length;
	return { status: usable > 0 ? "imported" : "skipped", imported: usable, skipped };
}

/** `image_key` of `<cache>/manifest.json`, only when the cache's goldens were usable on this machine. */
function cachedImageKey(ctx: CommandContext, cache: string | undefined, goldens: GoldenReport): string | undefined {
	if (cache === undefined || goldens.status !== "imported") return undefined;
	try {
		const manifest: unknown = JSON.parse(readFileSync(join(resolve(ctx.cwd, cache), "manifest.json"), "utf8"));
		if (typeof manifest !== "object" || manifest === null) return undefined;
		const key: unknown = Reflect.get(manifest, "image_key");
		return typeof key === "string" && IMAGE_KEY.test(key) ? key : undefined;
	} catch {
		return undefined;
	}
}

/** The result of the run that started the uplink, for a re-run to repeat; only this file writes it. */
function savedDoc(ctx: CommandContext, hostId: string): BootstrapDoc | undefined {
	const raw = ctx.store().getMeta(META);
	if (raw === undefined) return undefined;
	try {
		const doc = JSON.parse(raw) as BootstrapDoc;
		return doc.hostId === hostId ? doc : undefined;
	} catch {
		return undefined;
	}
}

function report(ctx: CommandContext, flags: BootstrapFlags, doc: BootstrapDoc): number {
	const text = `runner ready: host ${doc.hostId} in org ${doc.organizationId} (uplink: ${doc.supervisor})`;
	emit(ctx, flags.json === true, doc, text, { scope: SCOPE, detail: doc.hostId });
	return 0;
}

function fail(ctx: CommandContext, message: string): number {
	reportError(ctx, SCOPE, message);
	return 1;
}

/** Stdin, never a terminal: nobody is there to type, and a typed code would echo. */
async function pipedInput(ctx: CommandContext, deps: BootstrapDeps): Promise<Result<string>> {
	if (deps.stdinTty ?? process.stdin.isTTY === true) return err("pipe the enrollment code on stdin");
	return ok(await ctx.readStdin());
}

type Identity = { hostId: string; organizationId: string; imageKey?: string };
type Prepared = { identity: Identity; goldens: GoldenReport };

/** Goldens, then enrollment. An enrolled machine keeps its credential and spends no code. */
async function prepare(ctx: CommandContext, flags: BootstrapFlags, deps: BootstrapDeps): Promise<Result<Prepared>> {
	const input = await pipedInput(ctx, deps);
	const enrolled = readEnrollment(ctx);
	if (enrolled !== undefined) {
		const goldens = await importCached(ctx, flags.cache, deps);
		const { hostId, organizationId } = enrolled;
		return ok({ identity: { hostId, organizationId, imageKey: cachedImageKey(ctx, flags.cache, goldens) }, goldens });
	}
	if (!input.success) return input;
	const code = checkCode(input.data);
	if (!code.success) return code;
	const api = enrollApi(ctx, undefined);
	if (!api.success) return api;
	const goldens = await importCached(ctx, flags.cache, deps);
	const imageKey = cachedImageKey(ctx, flags.cache, goldens);
	note(ctx, `enrolling with ${api.data}`);
	const made = await enrollWithCode(ctx, { api: api.data, code: code.data, imageKey });
	if (!made.success) return made;
	const { hostId, organizationId } = made.data;
	return ok({ identity: { hostId, organizationId, imageKey }, goldens });
}

/** An enrolled machine whose uplink is up: the result to repeat. The code is drained, so its writer sees no broken pipe. */
async function alreadyRunning(
	ctx: CommandContext,
	deps: BootstrapDeps,
	supervisors: readonly UplinkSupervisor[]
): Promise<BootstrapDoc | undefined> {
	const pin = readEnrollment(ctx);
	if (pin === undefined) return undefined;
	for (const supervisor of supervisors) {
		if (!(await supervisor.live())) continue;
		await pipedInput(ctx, deps);
		const { hostId, organizationId } = pin;
		const goldens: GoldenReport = { status: "none", note: "the uplink was already running" };
		return savedDoc(ctx, hostId) ?? { status: "ready", hostId, organizationId, supervisor: supervisor.kind, goldens };
	}
	return undefined;
}

export async function bootstrapHost(
	ctx: CommandContext,
	flags: BootstrapFlags,
	deps: BootstrapDeps = {}
): Promise<number> {
	const platform = platformSupport(ctx.os ?? process.platform);
	if (!platform.supported) return fail(ctx, platform.message);
	if (flags.supervise) return supervise(ctx, deps);

	const supervisors = platformSupervisors(ctx, deps);
	const running = await alreadyRunning(ctx, deps, [supervisors.system, supervisors.detached]);
	if (running !== undefined) return report(ctx, flags, running);

	const prepared = await prepare(ctx, flags, deps);
	if (!prepared.success) return fail(ctx, prepared.error);
	const { identity, goldens } = prepared.data;
	const supervisor = await chooseSupervisor(supervisors);
	const { imageKey, ...ids } = identity;
	const doc: BootstrapDoc = {
		status: "ready",
		...ids,
		supervisor: supervisor.kind,
		goldens,
		...(imageKey === undefined ? {} : { imageKey }),
	};
	// saved before the start, so a re-run that finds the uplink up repeats this result
	ctx.store().setMeta(META, JSON.stringify(doc));
	const started = await supervisor.start();
	if (!started.success) {
		return fail(ctx, `enrolled as host ${ids.hostId}, but the uplink did not start: ${started.error} (run it again)`);
	}
	return report(ctx, flags, doc);
}
