import { readFileSync } from "node:fs";
import { cpus, totalmem } from "node:os";
import { readGoldenInventory } from "@delacour/warden-core/golden/golden-inventory";
import { discard, ensureGolden, type GoldenDeps } from "@delacour/warden-core/golden/ios-golden";
import { processAlive } from "@delacour/warden-core/liveness";
import { err, ok, type Result } from "@delacour/warden-types/result";
import { resolveOwner } from "../claim-flags";
import { relayChannelEnv } from "../commands/host-serve";
import type { CommandContext } from "../context";
import { sanitizeLine } from "../dev-tui/ansi";
import { releaseExpiredElsewhere } from "../far-release";
import { goldenDeps, goldenEnabled } from "../golden-deps";
import { note, plural, reportError } from "../output";
import { currentBuild } from "../update/build-info";
import { appendActivity, servedCommand } from "./activity-log";
import type { AutoUpdater } from "./auto-update";
import { thisMachine } from "./background-service";
import { readEnrollment, validateRelayUrl } from "./enroll-store";
import { createGoldenBuilder, type GoldenBuilder } from "./golden-builder";
import { createMeasurer } from "./measure";
import { saveDirectState, saveMeasured, savePolicy, saveStatSent } from "./policy";
import { RELAY_CLOSE, type RelayStat } from "./relay-protocol";
import { readStat, steadyStat } from "./stat";
import { DIRECT_PORT, DIRECT_PORT_ENV, directPort, STREAM_TAILNET_ENV, tailnetIp } from "./tailscale";
import { RESTART_EXIT, uplinkPreflight, uplinkUpdater } from "./update-run";
import { runUplink, type UplinkOptions, type UplinkOutcome } from "./uplink";

export type UplinkFlags = { tokenFile?: string; preflight?: true };

const SCOPE = "host uplink";

/** Keep a status line, with its time, for `warden host logs`. */
function record(ctx: CommandContext, text: string): void {
	appendActivity(ctx.env, { kind: "uplink", at: ctx.now(), text });
}

/** A status line on stderr (the service's log) and in `warden host logs`. */
function say(ctx: CommandContext, line: string): void {
	note(ctx, `${SCOPE}: ${line}`);
	record(ctx, line);
}

/** The host credential from its file (never a flag value or env: argv and env are readable by other processes). */
export function hostToken(tokenFile: string): Result<string> {
	try {
		const token = readFileSync(tokenFile, "utf8").trim();
		return token
			? ok(token)
			: err(`the credential file ${tokenFile} is empty: warden host unenroll, then warden host enroll`);
	} catch (e) {
		const code = e instanceof Error && "code" in e ? String(e.code) : "unreadable";
		return err(`cannot read the credential file ${tokenFile} (${code}): warden host unenroll, then warden host enroll`);
	}
}

/** What the uplink dials with: the enrollment's relay, org and credential. */
export type UplinkTarget = { relayUrl: string; organizationId: string; hostToken: string };

export function uplinkTarget(ctx: CommandContext, flags: UplinkFlags): Result<UplinkTarget> {
	const enrollment = readEnrollment(ctx);
	if (enrollment === undefined)
		return err(`${thisMachine(ctx.os)} is not enrolled as a runner: run warden host enroll first`);
	const relay = validateRelayUrl(enrollment.relayUrl);
	if (!relay.success) return relay;
	const token = hostToken(flags.tokenFile ?? enrollment.tokenFile);
	if (!token.success) return token;
	return ok({ relayUrl: relay.data, organizationId: enrollment.organizationId, hostToken: token.data });
}

/**
 * One `stat` per call: measure (RAM, CPU), store the 3-sample average for the policy's ceilings, then the
 * `warden capacity` / `warden queue` figures as relay claims see them (`relayChannelEnv`).
 */
export function statSource(ctx: CommandContext): () => Promise<RelayStat> {
	const measurer = createMeasurer({
		exec: ctx.exec,
		platform: process.platform,
		totalMem: totalmem(),
		cpus,
		now: ctx.now,
	});
	const owner = resolveOwner(ctx);
	const relayCtx: CommandContext = { ...ctx, env: relayChannelEnv(ctx.env) };
	return async () => {
		const sample = await measurer.sample();
		saveMeasured(ctx.store(), sample.average, ctx.now());
		const stat = await readStat(relayCtx, owner, sample.latest, processAlive);
		// the uplink's contract: a rejected read is a beat with no fresh figures
		if (!stat.success) throw new Error(stat.error);
		return stat.data;
	};
}

/**
 * Clear the leases of earlier boots before the runner takes a claim, so its devices read free from the first one, and
 * log how many. Leases of this boot stay, expired ones too: a runner its supervisor restarts on a live machine must
 * not pull a simulator from under running work. So do leases on devices elsewhere, which did not restart. Returns how many went.
 */
export function clearEarlierBoots(ctx: CommandContext): number {
	const cleared = ctx.store().reclaimEarlierBoots(ctx.now()).length;
	say(ctx, `cleared ${plural(cleared, "lease")} from before this machine restarted`);
	return cleared;
}

/**
 * Release what this machine's expired leases still hold on other hosts and hosted devices. Not awaited: a far side that
 * is away must not keep the runner from dialling, and what is not sent stays recorded for a later pass.
 */
async function releaseElsewhereInBackground(ctx: CommandContext): Promise<void> {
	try {
		for (const line of await releaseExpiredElsewhere(ctx)) say(ctx, line);
	} catch (e) {
		say(ctx, `releasing expired leases elsewhere failed: ${e instanceof Error ? e.message : String(e)}`);
	}
}

/** Golden simulators need Xcode, so only a Mac builds them, and only while its claims clone from them. */
export function uplinkGoldens(
	ctx: CommandContext,
	updater: Pick<AutoUpdater, "installing" | "ready">,
	platform: NodeJS.Platform = process.platform
): GoldenBuilder | undefined {
	if (platform !== "darwin" || !goldenEnabled(ctx.env)) return undefined;
	const owner = resolveOwner(ctx);
	// a new `exec` each time: what Xcode and iOS are installed is remembered per `exec`, and this process runs for weeks
	const deps = (): GoldenDeps => ({ ...goldenDeps(ctx, owner), exec: (cmd, opts) => ctx.exec(cmd, opts) });
	let wip: string | undefined;
	const onWip = (udid: string) => {
		wip = udid;
	};
	return createGoldenBuilder({
		inventory: () => readGoldenInventory(deps()),
		build: async (profile) => {
			const built = await ensureGolden({ ...deps(), onWip }, profile);
			wip = undefined;
			return built;
		},
		abandon: async () => {
			if (wip) await discard(deps(), wip);
		},
		paused: updater.installing,
		updateReady: updater.ready,
		sleep: Bun.sleep,
		log: (line) => say(ctx, sanitizeLine(line)),
	});
}

/** A relay that will not talk to this version, or take its credential: right after an update, the update's doing. */
function blamesVersion(outcome: UplinkOutcome): boolean {
	return outcome.kind === "old-relay" || (outcome.kind === "final" && outcome.code === RELAY_CLOSE.tokenRefused);
}

/**
 * `warden host uplink`: hold the uplink (redialling) until Ctrl-C / SIGTERM or the relay ends it for good. A final
 * close (credential refused or revoked, replaced by another uplink, session over) or a relay too old exits 0 with
 * the reason on stderr, so the background service (a LaunchAgent's `SuccessfulExit: false`, systemd's `Restart=on-failure`) does not restart it into the
 * same refusal; a crash exits non-zero and is restarted. So does an update ({@link RESTART_EXIT}): the service then starts
 * the version that was installed.
 */
export async function uplinkHost(ctx: CommandContext, flags: UplinkFlags): Promise<number> {
	if (flags.preflight) return uplinkPreflight(ctx, hostToken);
	const target = uplinkTarget(ctx, flags);
	if (!target.success) {
		// exit 0: a restart cannot fix a missing enrollment or credential, so the background service stops here
		reportError(ctx, SCOPE, `not starting: ${target.error}`);
		record(ctx, `not starting: ${target.error}`);
		return 0;
	}
	clearEarlierBoots(ctx);
	void releaseElsewhereInBackground(ctx);
	const stop = new AbortController();
	let restarting = false;
	let goldens: GoldenBuilder | undefined;
	const updater = uplinkUpdater(ctx, {
		building: () => goldens?.busy() ?? false,
		relayUrl: target.data.relayUrl,
		restart: () => {
			restarting = true;
			stop.abort();
		},
	});
	if (await updater.start()) return RESTART_EXIT;
	const onSignal = () => stop.abort();
	process.on("SIGINT", onSignal);
	process.on("SIGTERM", onSignal);
	// only a direct channel may carry the tailnet address, and the uplink sets it there itself
	const { WARDEN_HOST_TOKEN: _, [STREAM_TAILNET_ENV]: __, ...env } = ctx.env;
	const port = directPort(ctx.env);
	if (port === undefined) {
		say(ctx, `${DIRECT_PORT_ENV} is not a port from 1024 to 65535: using ${DIRECT_PORT}`);
	}
	goldens = uplinkGoldens(ctx, updater);
	const options: UplinkOptions = {
		...target.data,
		env,
		hello: { version: currentBuild().version, os: process.platform, arch: process.arch },
		// one source for every redial: a link that drops mid-read still has figures to send when it is back
		stat: steadyStat(statSource(ctx), { now: ctx.now, log: (line) => say(ctx, line) }),
		onStatSent: () => saveStatSent(ctx.store(), ctx.now()),
		onPolicy: (policy) => savePolicy(ctx.store(), policy),
		direct: {
			port: port ?? DIRECT_PORT,
			lookup: () => tailnetIp(ctx.exec),
			onState: (state) => saveDirectState(ctx.store(), state),
		},
		updater,
		...(goldens ? { goldens } : {}),
		signal: stop.signal,
		log: (line) => say(ctx, line),
		onRefused: (owner, cmd, reason) => appendActivity(ctx.env, servedCommand(ctx.now(), owner, cmd, reason)),
	};
	try {
		const outcome = await runUplink(options);
		await goldens?.stop();
		// the uplink can end while npm or bun is still replacing the files: launchd kills what this process leaves behind
		updater.stop();
		await updater.settled();
		if (restarting && outcome.kind === "stopped") return RESTART_EXIT;
		if (blamesVersion(outcome) && (await updater.refused())) return RESTART_EXIT;
		// `runUplink` already logged it, so `warden host logs` has it
		if (outcome.kind !== "stopped") reportError(ctx, SCOPE, outcome.message);
		return 0;
	} finally {
		updater.stop();
		process.off("SIGINT", onSignal);
		process.off("SIGTERM", onSignal);
	}
}
