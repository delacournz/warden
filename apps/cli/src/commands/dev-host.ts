import { join } from "node:path";
import { bundleIdFor } from "@delacour/warden-core/builds/config";
import type { ProjectContext } from "@delacour/warden-core/builds/ensure";
import type { EnsureResult } from "@delacour/warden-core/builds/resolve";
import { parseDuration } from "@delacour/warden-core/duration";
import { readGitFactsSync } from "@delacour/warden-core/git-facts";
import { processAlive } from "@delacour/warden-core/liveness";
import { claimPorts, parsePortSpec } from "@delacour/warden-core/ports";
import { wardenHome } from "@delacour/warden-core/store";
import type { Owner, Platform } from "@delacour/warden-core/types";
import type { Driver } from "@delacour/warden-e2e/driver/driver.types";
import { type AsyncResult, err, ok, type Result } from "@delacour/warden-types/result";
import type { CommandContext } from "../context";
import { removeDevSession, writeDevSession } from "../dev-session";
import { openSessionLog } from "../dev-tui/session-log";
import type { ReplaceHost } from "../hosts/acquire-host";
import type { HostEnsureDeps } from "../hosts/app";
import type { HostLease } from "../hosts/claim";
import type { HostDevDeps, HostDevEnd, HostDevReady } from "../hosts/dev";
import { reportHostFailure } from "../hosts/remote";
import { splitCommand } from "../lease-session";
import { metroUrl, startMetro } from "../metro";
import { loadMetroMask, stdoutIsTty } from "../metro-mask";
import { heading, note, reportError, success, warn } from "../output";
import type { EnsureOptions } from "./app";
import type { DevDeps, DevSpawnOutput } from "./dev";

/** What `warden dev` resolved before handing a `--host` run over (the project, its build, the scheme). */
export type HostDevRequest = {
	host: string;
	platform: Platform;
	owner: Owner;
	timeoutMs: number;
	project: ProjectContext;
	app: EnsureOptions;
	scheme: () => AsyncResult<string>;
	flags: HostDevFlags;
};

export type HostDevFlags = {
	port: string;
	ttl?: string;
	label?: string;
	profile?: string;
	runtime?: string;
	wait?: string | false;
	priority?: string;
	open: boolean;
	json?: true;
	/** Metro's output as it is where it would be masked */
	showSecrets?: true;
};

/** The `warden dev` flags a `--host` run can't honour yet, by name. */
export function hostDevConflicts(opts: {
	udid?: string;
	lease?: string;
	installMode?: string;
	resetKeychain?: true;
	clean?: true;
	hud?: boolean;
	devtools?: boolean;
	physical?: boolean;
}): string[] {
	const named: [string, boolean][] = [
		["--udid", opts.udid !== undefined],
		["--lease", opts.lease !== undefined],
		["--install-mode", opts.installMode !== undefined],
		["--reset-keychain", opts.resetKeychain === true],
		["--clean", opts.clean === true],
		["--hud", opts.hud === true],
		["--devtools", opts.devtools === true],
		["--physical", opts.physical === true],
	];
	return named.filter(([, on]) => on).map(([flag]) => flag);
}

const END_TEXT: Record<HostDevEnd["kind"], string> = {
	signal: "stopped",
	metro: "Metro exited",
	tunnel: "the tunnel to the host dropped",
	lease_lost: "the host's lease was lost (LEASE_LOST)",
};

/** Exit code for how the session ended: Ctrl-C is a clean stop, anything else failed. */
function endCode(end: HostDevEnd): number {
	if (end.kind === "signal") return 0;
	if (end.kind === "metro") return end.code === 0 ? 0 : end.code;
	return 1;
}

/** The part of the host's driver `dev --host` launches the app with. */
type LaunchDriver = {
	app: Pick<Driver["app"], "launch" | "openUrl">;
	close: () => Promise<void>;
};

export type ConnectLaunchDriver = (
	ctx: CommandContext,
	lease: HostLease,
	opts: { requestTimeoutMs: number }
) => Promise<Result<LaunchDriver, { message: string }>>;

export async function launchOnHost(
	ctx: CommandContext,
	lease: HostLease,
	req: HostDevRequest,
	bundleId: string,
	url: string,
	connect?: ConnectLaunchDriver
): Promise<Result<void>> {
	if (!req.flags.open) return ok(undefined);
	const { hostDevLaunch } = await import("../hosts/dev");
	const { framework } = req.project.project;
	// only the dev client's Android deep link names a scheme
	const scheme = req.platform === "android" && framework !== "react-native" ? await req.scheme() : ok("");
	if (!scheme.success) return scheme;
	const how = hostDevLaunch(req.platform, framework, bundleId, scheme.data, url);
	const open = connect ?? (await import("../hosts/driver")).connectHostDriver;
	const driver = await open(ctx, lease, { requestTimeoutMs: 60_000 });
	if (!driver.success) return err(driver.error.message);
	try {
		const r =
			how.kind === "launch"
				? await driver.data.app.launch(how.bundleId, { args: how.args })
				: await driver.data.app.openUrl(how.url);
		return r.success ? ok(undefined) : err(r.error.message);
	} finally {
		await driver.data.close();
	}
}

/** What `ensureDevAppOnHost` calls; tests replace them. */
export type DevAppOnHostDeps = Pick<HostEnsureDeps, "arch" | "install"> & {
	ensureAppFor?: (ctx: CommandContext) => Promise<Result<EnsureResult>>;
};

/**
 * `dev --host`'s app step: the dev build resolved here for the host's device (Android: for the host's ABI,
 * `WARDEN_ANDROID_ABI` on the env `ensureAppFor` sees), then sent and installed there.
 */
export async function ensureDevAppOnHost(
	ctx: CommandContext,
	req: Pick<HostDevRequest, "owner" | "platform" | "app">,
	lease: HostLease,
	deps: DevAppOnHostDeps = {}
): Promise<Result<{ source: EnsureResult["source"]; hash: string }>> {
	const [{ ensureOnHost }, { ensureAppFor, defaultAppDeps }] = await Promise.all([
		import("../hosts/app"),
		import("./app"),
	]);
	const r = await ensureOnHost(ctx, lease, {
		resolve: (c) =>
			deps.ensureAppFor
				? deps.ensureAppFor(c)
				: ensureAppFor(c, defaultAppDeps, req.owner, req.platform, undefined, req.app),
		...(deps.arch ? { arch: deps.arch } : {}),
		...(deps.install ? { install: deps.install } : {}),
	});
	return r.success ? ok({ source: r.data.source, hash: r.data.hash }) : r;
}

/**
 * The session in the dev-session registry, so `dev logs` and the MCP server find it: Metro and its log are here, the
 * device is the host's. Metro's output is recorded (as it is) and passed on (credentials masked) unless it has a
 * person's terminal to itself: piped, Expo takes no key commands.
 */
function hostDevRecord(ctx: CommandContext, deps: DevDeps, req: HostDevRequest, pid: number) {
	const json = req.flags.json === true;
	// the directory is named after the device lease, so what Metro prints is held until there is one
	const log = openSessionLog(undefined, { now: ctx.now });
	let recorded: string | undefined;
	const output = async (): Promise<DevSpawnOutput> => {
		if (ctx.ui.interactive && !json && stdoutIsTty(deps)) return "inherit";
		const mask = req.flags.showSecrets === true ? {} : { mask: await loadMetroMask() };
		return { kind: "tee", to: json ? "stderr" : "stdout", ...mask, onData: (chunk) => log.metro(chunk) };
	};
	return {
		output,
		ready: ({ lease, localPort }: HostDevReady): void => {
			const logDir = join(wardenHome(ctx.env), "dev", lease.id);
			log.attach(logDir);
			recorded = lease.id;
			writeDevSession(ctx.env, {
				version: 1,
				leaseId: lease.id,
				pid,
				platform: req.platform,
				deviceId: lease.resource.id,
				host: lease.resource.host,
				port: localPort,
				metroUrl: metroUrl(localPort),
				logDir,
				projectRoot: req.project.project.root,
				startedAt: new Date(ctx.now()).toISOString(),
			});
		},
		end: (): void => {
			log.close();
			if (recorded !== undefined) removeDevSession(ctx.env, recorded);
		},
	};
}

/** `--ttl` and `--port`, read before a Mac is started for the run. */
function parseHostFlags(flags: HostDevFlags): Result<{ ttlMs: number; range: PortRange }> {
	const ttl = flags.ttl === undefined ? ok(undefined) : parseDuration(flags.ttl);
	if (!ttl.success) return err(`--ttl: ${ttl.error}`);
	const range = parsePortSpec(flags.port);
	if (!range.success) return err(`--port: ${range.error}`);
	return ok({ ttlMs: ttl.data ?? 30 * 60_000, range: range.data });
}

type PortRange = { from: number; span: number };

/** The orchestrator's effects for this run: real leases, Metro, ssh and the host's driver. */
export function hostDevDeps(
	ctx: CommandContext,
	deps: DevDeps,
	req: HostDevRequest,
	bundleId: string,
	replace?: ReplaceHost
): Result<HostDevDeps> {
	const parsed = parseHostFlags(req.flags);
	if (!parsed.success) return parsed;
	const { ttlMs, range } = parsed.data;
	const json = req.flags.json === true;
	const store = ctx.store();
	const pid = deps.pid ?? process.pid;
	const record = hostDevRecord(ctx, deps, req, pid);
	let held: string[] = [];
	return ok({
		onSignal: deps.onSignal,
		claim: async (signal) => {
			const { claimOnHost, hostClaimArgs } = await import("../hosts/claim");
			const r = await claimOnHost(ctx, {
				host: req.host,
				platform: req.platform,
				owner: req.owner,
				ttlMs,
				pid,
				remoteArgs: hostClaimArgs(req.flags),
				onWait: (line, name) => ctx.err(ctx.ui.color.dim(`${name}: ${line}`)),
				signal,
				...(replace !== undefined ? { replace } : {}),
				...(req.flags.label !== undefined ? { label: req.flags.label } : {}),
			});
			if (!r.success) return r;
			const lease = r.data.claimed[0]?.lease;
			if (lease === undefined) return err(`${req.host}: the claim returned no device`);
			(await import("../hosts/keepalive")).ensureKeepalive(ctx, lease.resource.host);
			held = [lease.id];
			return ok(lease);
		},
		leasePort: async () => {
			const r = await claimPorts(
				store,
				{ owner: req.owner, from: range.from, span: range.span, count: 1, ttlMs, pid },
				{ now: ctx.now, pidAlive: processAlive, isPortFree: deps.isPortFree }
			);
			const lease = r.success ? r.data[0] : undefined;
			if (!r.success) return r;
			if (lease === undefined || lease.resource.kind !== "port") return err("no Metro port leased");
			held = [...held, lease.id];
			return ok({ port: lease.resource.port, leaseId: lease.id });
		},
		startMetro: async (port) => {
			const root = req.project.project.root;
			const output = await record.output();
			const r = await startMetro(
				{
					probe: deps.probe,
					now: ctx.now,
					sleep: deps.sleep,
					spawn: (cmd, env, cwd) => deps.spawn(cmd, env, cwd, output),
					...(deps.expoBin ? { expoBin: deps.expoBin } : {}),
					...(deps.reactNativeBin ? { reactNativeBin: deps.reactNativeBin } : {}),
					git: (dir) => readGitFactsSync(dir, { cache: ctx.git }),
				},
				{
					projectRoot: root,
					port,
					env: { ...ctx.env },
					args: splitCommand(ctx.argv).cmd,
					readyTimeoutMs: req.timeoutMs,
					...(req.project.project.framework === "react-native" ? { framework: "react-native" as const } : {}),
				}
			);
			return r.success ? ok({ url: r.data.url, exited: r.data.proc.exited, stop: r.data.stop }) : r;
		},
		ensureApp: (lease) => ensureDevAppOnHost(ctx, req, lease),
		openTunnel: async (port, host) => {
			const [{ openTunnel }, { BARE_ANDROID_PORT }] = await Promise.all([
				import("../hosts/tunnel"),
				import("../hosts/dev"),
			]);
			const bareAndroid = req.platform === "android" && req.project.project.framework === "react-native";
			return openTunnel(ctx, host, port, bareAndroid ? { remotePort: BARE_ANDROID_PORT } : {});
		},
		launch: (lease, url) => launchOnHost(ctx, lease, req, bundleId, url),
		ready: (info) => {
			const { lease } = info;
			record.ready(info);
			const doc = {
				host: lease.resource.host,
				udid: lease.resource.id,
				leaseId: lease.id,
				port: info.localPort,
				remotePort: info.remotePort,
				metroUrl: info.metroUrl,
			};
			if (json) ctx.out(JSON.stringify(doc));
			else
				success(
					ctx,
					`${lease.resource.name} on ${lease.resource.host} ← Metro :${info.localPort} (host :${info.remotePort}); Ctrl-C to stop`
				);
		},
		hold: async (metro, tunnel, lease) => {
			const { holdHostDev } = await import("../hosts/dev");
			return holdHostDev(
				{
					onSignal: deps.onSignal,
					every: deps.every,
					held: () => store.getLease(lease.id) !== undefined,
					beat: () => void store.heartbeat(held, ctx.now()),
				},
				metro,
				tunnel
			);
		},
		release: async (ids) => {
			record.end();
			const { hostLeases, releaseHostLeases } = await import("../hosts/claim");
			const onHost = hostLeases(ids.flatMap((id) => store.getLease(id) ?? []));
			const r = await releaseHostLeases(ctx, onHost, {});
			for (const line of r.notes) note(ctx, line);
			store.deleteLeases(ids);
		},
	});
}

type DevHost = { ok: true; name: string; replace?: ReplaceHost } | { ok: false; code: number };

/**
 * The host the session runs on: a recorded one, a runner of the organization, or (`auto`, `cloud`) one picked or
 * started now. What a runner could not do is said here, before a device is claimed there and a build sent.
 */
async function devHostFor(ctx: CommandContext, req: HostDevRequest): Promise<DevHost> {
	const refuse = (message: string): DevHost => {
		reportError(ctx, "dev", message);
		return { ok: false, code: 1 };
	};
	const [{ hostForCommand, startWaitMs }, { getHost }, { isPickedHost }] = await Promise.all([
		import("../hosts/acquire-host"),
		import("@delacour/warden-core/hosts/registry"),
		import("../hosts/cloud"),
	]);
	const waitMs = startWaitMs(req.flags.wait);
	if (!waitMs.success) return refuse(`--wait: ${waitMs.error}`);
	const bareAndroid = req.platform === "android" && req.project.project.framework === "react-native";
	const noBareAndroid = async (name: string) =>
		refuse(`${name} ${(await import("../hosts/tunnel")).RELAY_NO_BARE_ANDROID}`);
	if (bareAndroid && isPickedHost(req.host)) return noBareAndroid("a runner of your organization");
	const found = await hostForCommand(ctx, "dev", req.host, req.platform, { waitMs: waitMs.data });
	if (!found.ok) return found;
	const host = getHost(ctx.store(), found.name);
	if (host?.relay === undefined) return found;
	if (bareAndroid) return noBareAndroid(host.name);
	const able = await (await import("../hosts/forward")).checkForward(ctx, host);
	if (able.success) return found;
	return { ok: false, code: reportHostFailure(ctx, "dev", able.error) };
}

/** `warden dev --host <name>`: plain output only (no dashboard), one device; a dev client or a bare app. */
export async function devOnHost(
	ctx: CommandContext,
	deps: DevDeps,
	asked: HostDevRequest,
	/** test seam: the host's side of the run */
	overrides: Partial<HostDevDeps> = {}
): Promise<number> {
	const { project } = asked.project;
	const bundle = bundleIdFor(project, asked.platform);
	if (!bundle.success) {
		reportError(ctx, "dev", bundle.error);
		return 1;
	}
	const flags = parseHostFlags(asked.flags);
	if (!flags.success) {
		reportError(ctx, "dev", flags.error);
		return 1;
	}
	const found = await devHostFor(ctx, asked);
	if (!found.ok) return found.code;
	const req = { ...asked, host: found.name };
	const effects = hostDevDeps(ctx, deps, req, bundle.data, found.replace);
	if (!effects.success) {
		reportError(ctx, "dev", effects.error);
		return 1;
	}
	if (req.flags.json !== true) heading(ctx, "dev", `${req.platform} · host ${req.host}`);
	const { runHostDev } = await import("../hosts/dev");
	const run = { ...effects.data, ...overrides };
	// a claim may move to another Warden Mac: what is said at the end names the one the session ran on
	let ranOn = req.host;
	const ran = await runHostDev(req.platform, {
		...run,
		claim: async (signal) => {
			const lease = await run.claim(signal);
			if (lease.success) ranOn = lease.data.resource.host;
			return lease;
		},
	});
	if (!ran.success) return reportHostFailure(ctx, "dev", ran.error);
	const end = ran.data;
	const code = endCode(end);
	if (code === 0) note(ctx, `dev on ${ranOn}: ${END_TEXT[end.kind]}`);
	else warn(ctx, `dev on ${ranOn}: ${END_TEXT[end.kind]}`);
	return code;
}
