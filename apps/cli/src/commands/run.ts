import { resolveHeadless } from "@delacour/warden-core/headless";
import { isPortFree } from "@delacour/warden-core/ports";
import type { Platform } from "@delacour/warden-core/types";
import { ok, type Result } from "@delacour/warden-types/result";
import { maybeAutoGc } from "../autogc";
import {
	type ClaimFlagValues,
	claimedJson,
	isPhysicalClaim,
	type PhysicalOptionValues,
	parseClaimFlags,
	resolveOwner,
	resolvePlatform,
	withClaimOptions,
	withNamedPhysical,
	withPhysicalOptions,
} from "../claim-flags";
import { type Command, defineCommand } from "../command";
import type { CommandContext } from "../context";
import type { HostSideDeps } from "../hosts/session";
import { defaultLeaseHealthDeps } from "../lease-health";
import {
	type AppFlagValues,
	appPhaseProgress,
	type ChildHandle,
	claimAll,
	exitCodeOf,
	HOST_NO_SHUTDOWN_HELP,
	HOST_OPTION_HELP,
	holdLeases,
	INTERRUPTED,
	intervalEvery,
	type LeaseArgs,
	type LeaseSession,
	type LeaseSessionDeps,
	leasedProgress,
	leasedText,
	parseAppFlags,
	processOnSignal,
	splitOperands,
	withLeaseOptions,
} from "../lease-session";
import { heading, note, reportError } from "../output";
import { reportClaimFailure } from "../physical-lock";
import { canPrompt, pickPhysical, reportPick } from "../physical-pick";
import { withSpinner } from "../spinner-context";
import type { RemoteRun } from "./batch";

/** Where the child's stdout goes: the terminal, or stderr under `--json` so stdout stays the one JSON line. */
export type RunChildStdout = "inherit" | "stderr";

/** Side effects of `warden run`, injectable for tests. */
export type RunDeps = LeaseSessionDeps &
	HostSideDeps & {
		spawn: (cmd: string[], env: Record<string, string | undefined>, stdout: RunChildStdout) => ChildHandle;
	};

/** Commander option values of `warden run` (claim options + `--port` / `--app` family). */
export type RunOpts = ClaimFlagValues &
	AppFlagValues &
	PhysicalOptionValues & {
		json?: true;
		port: string[];
		/** `--host <name|auto|cloud>`: claim the devices on a host */
		host?: string;
		/** false = `--no-shutdown`: a successful `--host` run leaves its devices running */
		shutdown?: boolean;
	};

type RunArgs = LeaseArgs & { json: boolean };

/** Validated run args from the resolved platform + option values. */
export function parseRunArgs(platform: Platform, opts: RunOpts): Result<RunArgs> {
	const named = withNamedPhysical(opts);
	const flags = parseClaimFlags(platform, named);
	if (!flags.success) return flags;
	const app = parseAppFlags(opts);
	if (!app.success) return app;
	const args: RunArgs = { flags: flags.data, ports: opts.port, json: opts.json === true };
	if (app.data) args.app = app.data;
	return ok(args);
}

/**
 * The devices are a host's: no health probe, which would ask this machine's simctl / adb about them. `succeeded` is
 * called before the release when the command exited 0 and nothing interrupted it.
 */
type HostEnd = { succeeded: () => void };

/** Spawn the child, heartbeat `leaseIds`, forward SIGINT/SIGTERM; always `release()` at the end. */
async function supervise(
	ctx: CommandContext,
	deps: RunDeps,
	cmd: string[],
	env: Record<string, string | undefined>,
	leaseIds: string[],
	release: () => Promise<void>,
	stdout: RunChildStdout,
	host: HostEnd | undefined
): Promise<number> {
	let interrupted = false;
	let child: ChildHandle;
	try {
		child = deps.spawn(cmd, env, stdout);
	} catch (error) {
		await release();
		reportError(ctx, "run", error instanceof Error ? error.message : String(error));
		return 127;
	}
	const stop = holdLeases(ctx, host ? { every: deps.every, onSignal: deps.onSignal } : deps, leaseIds, (signal) => {
		interrupted = true;
		child.kill(signal);
	});
	try {
		const code = await child.exited;
		if (code === 0 && !interrupted) host?.succeeded();
		return code;
	} finally {
		stop();
		await release();
	}
}

type Claimable = { platform: Platform; args: RunArgs; cmd: string[] };

/** The `summary` of a run's devices printed before its command, then the command itself. */
function launch(
	ctx: CommandContext,
	deps: RunDeps,
	{ args, cmd }: Claimable,
	session: LeaseSession,
	env: Record<string, string | undefined>,
	host?: HostEnd
): Promise<number> {
	const { outcome, ports, release, leaseIds } = session;
	const summary = { leases: claimedJson(outcome), ports, cmd };
	// one line: the child runs on, so a reader takes the summary from the first stdout line
	if (args.json) ctx.out(JSON.stringify(summary));
	else note(ctx, `warden run: leased ${summary.leases.map((l) => `${l.udid} (${l.leaseId})`).join(", ")}`);
	return supervise(ctx, deps, cmd, env, leaseIds, release, args.json ? "stderr" : "inherit", host);
}

/**
 * The child's env on a host's devices: `WARDEN_HOST`, the first device as `WARDEN_UDID` with the argv serving its
 * driver (`WARDEN_HOST_DRIVER`), and `WARDEN_HOST_DRIVER_<i>` / `WARDEN_HOST_LEASE_<i>` beside each `WARDEN_UDID_<i>`.
 * The bare `WARDEN_HOST_LEASE` is set for one device only: a script that moves to device `<i>` by udid and driver alone
 * would otherwise profile the first one without noticing.
 */
function hostEnv(session: LeaseSession, remote: RemoteRun): Record<string, string | undefined> {
	const udids = session.outcome.claimed.map((c) => c.device.id);
	const [first] = udids;
	const each = udids.flatMap((udid, i) => {
		const env = remote.jobEnv(udid);
		return [
			[`WARDEN_HOST_DRIVER_${i}`, env.WARDEN_HOST_DRIVER],
			[`WARDEN_HOST_LEASE_${i}`, env.WARDEN_HOST_LEASE],
		];
	});
	return {
		...session.env,
		...(first === undefined ? {} : { ...remote.jobEnv(first), WARDEN_UDID: first }),
		...(udids.length > 1 ? { WARDEN_HOST_LEASE: undefined } : {}),
		...Object.fromEntries(each),
	};
}

/** `--host`: claim there (Ctrl-C then releases there), run the command here, release on both sides; a success also shuts the devices down there (`shutsHostDown`). */
async function runOnHost(
	ctx: CommandContext,
	deps: RunDeps,
	host: string,
	target: Claimable,
	opts: RunOpts
): Promise<number> {
	const [{ hostSide }, { hostRunDeps }, { shutsHostDown }] = await Promise.all([
		import("../hosts/run-target"),
		import("../hosts/session"),
		import("../hosts/run-flags"),
	]);
	const { platform, args, cmd } = target;
	const passed = new Set(Object.keys(opts).filter((k) => opts[k as keyof RunOpts] !== undefined));
	const devices = async () => ok(args.flags.request.count);
	const input = { name: "run" as const, host, platform, opts, passed, app: args.app, devices };
	const there = await hostSide(ctx, input, hostRunDeps(deps));
	if (!there.ok) return there.exit;
	const { remote } = there;
	const { count, profile } = args.flags.request;
	if (!args.json) heading(ctx, "run", `${platform} · ${profile} ×${count} · host ${host} · ${cmd.join(" ")}`);
	const controller = new AbortController();
	const offs = (["SIGINT", "SIGTERM"] as const).map((signal) => deps.onSignal(signal, () => controller.abort()));
	const claimed = await withSpinner(
		ctx,
		`claiming ${count} ${platform} device(s) on ${host}…`,
		async (sctx, spinner) => {
			const result = await remote.claim(sctx, args, {
				aborted: () => controller.signal.aborted,
				signal: controller.signal,
			});
			if (!result.success) spinner.fail("claim failed");
			else spinner.succeed(leasedText(result.data.outcome));
			return result;
		}
	);
	// before supervise subscribes its own (holdLeases)
	for (const off of offs) off();
	if (controller.signal.aborted) {
		if (claimed.success) await claimed.data.release();
		reportError(ctx, "run", INTERRUPTED);
		return 130;
	}
	if (!claimed.success) return remote.reportClaimError(ctx, claimed.error);
	return launch(ctx, deps, target, claimed.data, hostEnv(claimed.data, remote), {
		succeeded: () => {
			if (shutsHostDown(ctx.env, opts.shutdown)) remote.shutdownOnRelease();
		},
	});
}

/** Claim (under a spinner) → spawn child with leases in env → heartbeat → release on exit; exit code passthrough. */
async function run(ctx: CommandContext, deps: RunDeps, operands: readonly string[], opts: RunOpts): Promise<number> {
	const fail = (message: string) => {
		reportError(ctx, "run", message);
		return 1;
	};
	const target = splitOperands(ctx.argv, operands);
	if (!target.success) return fail(target.error);
	const platform = await resolvePlatform(ctx, target.data.platformArg);
	if (!platform.success) return fail(platform.error);
	// a physical device is never headless-hidden: only an explicit --headless reaches the claim (which refuses it)
	const physical = isPhysicalClaim(withNamedPhysical(opts));
	const args = parseRunArgs(platform.data, {
		...opts,
		headless: physical ? opts.headless : resolveHeadless({ flag: opts.headless, env: ctx.env }),
	});
	if (!args.success) return fail(args.error);
	const { cmd } = target.data;
	if (opts.host !== undefined)
		return runOnHost(ctx, deps, opts.host, { platform: platform.data, args: args.data, cmd }, opts);
	const owner = resolveOwner(ctx);
	// before the spinner and any lease or build: several usable phones are asked about, or refused (ambiguous_device, exit 2)
	const picked = await pickPhysical(ctx, owner, [args.data.flags], {
		prompt: canPrompt(ctx, { json: args.data.json }),
	});
	if (picked.kind !== "ok") return reportPick(ctx, "run", picked);
	const flags = picked.flags[0] ?? args.data.flags;
	const { count, profile } = flags.request;
	if (!args.data.json) heading(ctx, "run", `${platform.data} · ${profile} ×${count} · ${cmd.join(" ")}`);
	const claimed = await withSpinner(
		ctx,
		`claiming ${count} ${profile} ${platform.data} device(s)…`,
		async (sctx, spinner) => {
			const app = args.data.app !== undefined;
			const onLeased = leasedProgress(spinner, ctx.ui.color, app);
			const onAppPhase = appPhaseProgress(spinner, app);
			const result = await claimAll(sctx, deps, owner, {
				...args.data,
				flags,
				...(onLeased ? { onLeased } : {}),
				...(onAppPhase ? { onAppPhase } : {}),
			});
			if (!result.success) spinner.fail(app ? "claim / app install failed" : "claim failed");
			else if (app) spinner.succeed(`app ready on ${result.data.outcome.claimed.length} device(s)`);
			else spinner.succeed(leasedText(result.data.outcome));
			return result;
		}
	);
	// after the claim: its own leases keep the background gc off the devices it just took (16-1)
	maybeAutoGc(ctx);
	if (!claimed.success) return reportClaimFailure(ctx, "run", claimed.error);
	return launch(ctx, deps, { platform: platform.data, args: args.data, cmd }, claimed.data, claimed.data.env);
}

/** `warden run [platform] [claim options] [--port …] [--app …] -- <cmd…>` with injectable effects. */
export function createRunCommand(deps: RunDeps): Command {
	return defineCommand({
		name: "run",
		group: "Run",
		summary: "claim devices, run a command with WARDEN_UDIDS set, release on exit",
		register: (cmd, ctx, done) => {
			withLeaseOptions(
				withPhysicalOptions(
					withClaimOptions(
						cmd
							.argument("[platform]", "ios | android (asked for when omitted in a terminal)")
							.argument("[cmd...]", "the command to run, after --")
					)
				)
			)
				.option("--host <name|auto|cloud>", HOST_OPTION_HELP)
				.option("--no-shutdown", HOST_NO_SHUTDOWN_HELP)
				.addHelpText("after", "\nExample:\n  warden run ios --count 2 --port 8091:20 -- bun e2e")
				.action(async (platform, rest, opts) =>
					done(await run(ctx, deps, platform === undefined ? rest : [platform, ...rest], opts))
				);
		},
	});
}

export const defaultRunDeps: RunDeps = {
	pid: process.pid,
	isPortFree: (port) => isPortFree(port),
	spawn(cmd, env, stdout) {
		const proc = Bun.spawn(cmd, {
			env,
			stdin: "inherit",
			stdout: stdout === "stderr" ? 2 : "inherit",
			stderr: "inherit",
		});
		return {
			exited: proc.exited.then((code) => exitCodeOf(proc, code)),
			kill: (signal) => proc.kill(signal),
		};
	},
	onSignal: processOnSignal,
	every: intervalEvery,
	health: defaultLeaseHealthDeps,
};

export const runCommand: Command = createRunCommand(defaultRunDeps);
