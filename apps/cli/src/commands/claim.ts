import type { CapacityDeps } from "@delacour/warden-core/claim";
import { BARE_CLAIM_AGENT_TTL_MS, DEFAULT_TTL_MS } from "@delacour/warden-core/config.defaults";
import { formatDuration } from "@delacour/warden-core/duration";
import { resolveHeadless } from "@delacour/warden-core/headless";
import type { Owner, Platform } from "@delacour/warden-core/types";
import { maybeAutoGc } from "../autogc";
import {
	type ClaimFlags,
	type ClaimFlagValues,
	claimedJson,
	claimWithFlags,
	hintSlimmed,
	isPhysicalClaim,
	leasePidFor,
	parseClaimFlags,
	resolveOwner,
	resolvePlatform,
	withClaimOptions,
	withPhysicalOptions,
} from "../claim-flags";
import { defineCommand } from "../command";
import type { CommandContext } from "../context";
import type { ClaimJson } from "../contracts/claim.schema";
import { SCHEMA_VERSIONS } from "../contracts/versions";
import { emit, heading, note, reportError, table, warn } from "../output";
import { reportClaimFailure } from "../physical-lock";
import { canPrompt, pickPhysical, reportPick } from "../physical-pick";
import { withSpinner } from "../spinner-context";

/** how long `--remote` waits for the hosted device to boot when `--wait` / `--no-wait` don't say */
const REMOTE_BOOT_WAIT_MS = 5 * 60_000;

type ClaimOpts = ClaimFlagValues & {
	serial?: string[];
	udid?: string[];
	json?: true;
	remote?: true;
	view?: true;
	host?: string;
	idempotencyKey?: string;
};

/** `--serial` / `--udid` name phones; a physical claim keeps `--headless` as given, a sim claim resolves it. */
function claimFlagsFor(ctx: CommandContext, platform: Platform, opts: ClaimOpts, shortLived: boolean) {
	const named = {
		...opts,
		...(opts.serial ? { physicalSerial: opts.serial } : {}),
		...(opts.udid ? { physicalUdid: opts.udid } : {}),
	};
	const headless = isPhysicalClaim(named) ? opts.headless : resolveHeadless({ flag: opts.headless, env: ctx.env });
	return parseClaimFlags(
		platform,
		{ ...named, headless },
		undefined,
		shortLived ? BARE_CLAIM_AGENT_TTL_MS : DEFAULT_TTL_MS
	);
}

/** `--idempotency-key` wins over `WARDEN_IDEMPOTENCY_KEY`; blank = none. */
function idempotencyKeyOf(ctx: CommandContext, opts: ClaimOpts): string | undefined {
	const key = (opts.idempotencyKey ?? ctx.env.WARDEN_IDEMPOTENCY_KEY ?? "").trim();
	return key === "" ? undefined : key;
}

/** Flags that can't go together: `--host` is its own kind of claim, and only hosted devices have a viewer. */
function conflictingFlags(opts: ClaimOpts): string | undefined {
	if (opts.host !== undefined && (opts.remote || opts.view || opts.physical || opts.serial || opts.udid)) {
		return "--host claims on a warden host; it can't be combined with --remote, --view, --physical, --serial or --udid";
	}
	if (opts.view && !opts.remote) return "--view needs --remote (only hosted devices have a viewer)";
	return undefined;
}

type RelayPolicyStep =
	| { kind: "go"; flags: ClaimFlags; capacity?: (deps: CapacityDeps) => CapacityDeps }
	| { kind: "stop"; code: number };

/**
 * A caller the relay vouched for (a host owner with an org, via `__host-serve --relay-owner`) first passes the
 * runner policy the uplink stored (`hosts/policy-claim.ts`): `exclusive` refuses (exit 2), the device cap waits
 * out of the claim's own `--wait`, the RAM/CPU ceilings hold new boots. A repeat under an idempotency key already
 * on record takes no new device, so only the ceilings apply. Local and ssh callers go straight through.
 */
async function relayPolicy(
	ctx: CommandContext,
	owner: Owner,
	flags: ClaimFlags,
	idempotencyKey: string | undefined
): Promise<RelayPolicyStep> {
	if (owner.kind !== "host" || owner.org === undefined) return { kind: "go", flags };
	const { isRepeatClaim, relayPolicyGate } = await import("../hosts/policy-claim");
	const gate = await relayPolicyGate({
		repeat: isRepeatClaim(ctx.store(), owner, idempotencyKey),
		store: ctx.store(),
		owner,
		count: flags.request.count,
		waitMs: flags.waitMs,
		now: ctx.now,
		sleep: (ms) => Bun.sleep(ms),
	});
	if (gate.kind === "refused") {
		reportError(ctx, "claim", gate.message);
		return { kind: "stop", code: 2 };
	}
	if (gate.kind === "failed") return { kind: "stop", code: reportClaimFailure(ctx, "claim", gate.error) };
	return {
		kind: "go",
		flags: { ...flags, waitMs: Math.max(0, flags.waitMs - gate.waitedMs) },
		capacity: gate.capacity,
	};
}

/** Lease, then boot / create as needed; a spinner covers the (possibly minutes-long) boot. */
async function claim(ctx: CommandContext, platformArg: string | undefined, opts: ClaimOpts): Promise<number> {
	const { color } = ctx.ui;
	const conflict = conflictingFlags(opts);
	if (conflict !== undefined) {
		reportError(ctx, "claim", conflict);
		return 1;
	}
	const platform = await resolvePlatform(ctx, platformArg);
	if (!platform.success) {
		reportError(ctx, "claim", platform.error);
		return 1;
	}
	const owner = resolveOwner(ctx);
	const shortLived = owner.kind === "agent" && opts.ttl === undefined;
	const flags = claimFlagsFor(ctx, platform.data, opts, shortLived);
	if (!flags.success) {
		reportError(ctx, "claim", flags.error);
		return 1;
	}
	if (opts.remote) return claimRemoteCommand(ctx, platform.data, flags.data, owner, opts, shortLived);
	if (opts.host !== undefined) return claimHostCommand(ctx, opts.host, platform.data, flags.data, owner, opts);
	// before the spinner and any lease: several usable phones are asked about, or refused (ambiguous_device, exit 2)
	const picked = await pickPhysical(ctx, owner, [flags.data], { prompt: canPrompt(ctx, { json: opts.json }) });
	if (picked.kind !== "ok") return reportPick(ctx, "claim", picked);
	const relay = await relayPolicy(ctx, owner, picked.flags[0] ?? flags.data, idempotencyKeyOf(ctx, opts));
	if (relay.kind === "stop") return relay.code;
	const claimFlags = relay.flags;
	const { count, profile, physical } = claimFlags.request;
	const kind = physical ? "physical" : profile;
	if (!opts.json) heading(ctx, "claim", `${platform.data} · ${kind} ×${count}`);
	const idempotencyKey = idempotencyKeyOf(ctx, opts);
	const outcome = await withSpinner(
		ctx,
		`claiming ${count} ${kind} ${platform.data} device(s)…`,
		async (sctx, spinner) => {
			const result = await claimWithFlags(sctx, owner, claimFlags, leasePidFor(owner), {
				...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
				...(relay.capacity !== undefined ? { capacity: relay.capacity } : {}),
			});
			if (result.success) spinner.succeed(`claimed ${result.data.claimed.map((c) => c.device.name).join(", ")}`);
			else spinner.fail(`claim failed`);
			return result;
		}
	);
	// after the claim: its own leases keep the background gc off the devices it just took (16-1)
	maybeAutoGc(ctx);
	if (!outcome.success) return reportClaimFailure(ctx, "claim", outcome.error);
	if (opts.slim === false) hintSlimmed(ctx, outcome.data);
	if (shortLived) {
		warn(
			ctx,
			`lease expires in ${formatDuration(flags.data.ttlMs)}; hold it with: warden dev … / warden run … / warden heartbeat`
		);
	}
	const leases = claimedJson(outcome.data);
	const doc: ClaimJson = {
		schemaVersion: SCHEMA_VERSIONS["warden.claim"],
		leases,
		udids: leases.map((l) => l.udid),
		reclaimed: outcome.data.reclaimed,
	};
	emit(
		ctx,
		opts.json === true,
		doc,
		table(
			ctx,
			["LEASE", "UDID", "NAME", "ACTION"],
			leases.map((l) => [l.leaseId, color.bold(l.udid), l.name, color.dim(l.action)])
		)
	);
	return 0;
}

/** Why a remote claim bills the org it does, for the note: the link's path / remote, `WARDEN_ORG`, or the default. */
function billingVia(billedTo: { orgVia: string; link?: string }): string {
	switch (billedTo.orgVia) {
		case "link":
			return billedTo.link ?? "link";
		case "env":
			return "WARDEN_ORG";
		case "account":
			return "default";
		default:
			return billedTo.orgVia;
	}
}

function noteBilling(
	ctx: CommandContext,
	billedTo: { organization?: string; account?: string; orgVia: string; link?: string }
): void {
	if (!billedTo.organization) return;
	note(
		ctx,
		`billing ${billedTo.organization} (${billedTo.account ? `${billedTo.account}, ` : ""}via ${billingVia(billedTo)})`
	);
}

function billingJson(billedTo: { organization?: string; account?: string; orgVia: string }): Record<string, string> {
	return {
		...(billedTo.account ? { account: billedTo.account } : {}),
		...(billedTo.organization ? { organization: billedTo.organization } : {}),
		via: billedTo.orgVia,
	};
}

/**
 * `claim --remote`: one hosted device through warden cloud instead of a local sim/emulator. Local capacity,
 * allocation and windows don't apply; `--profile` / `--runtime` pick the device model / OS version.
 */
async function claimRemoteCommand(
	ctx: CommandContext,
	platform: Platform,
	flags: ClaimFlags,
	owner: Owner,
	opts: ClaimOpts,
	shortLived: boolean
): Promise<number> {
	const { color } = ctx.ui;
	if (flags.request.physical) {
		reportError(
			ctx,
			"claim",
			"--remote leases a hosted device; it can't be combined with --physical, --serial or --udid"
		);
		return 1;
	}
	if (flags.request.count !== 1) {
		reportError(ctx, "claim", "--remote claims one device at a time (drop --count)");
		return 1;
	}
	if (!opts.json) heading(ctx, "claim", `${platform} · remote`);
	const { claimRemote } = await import("../remote/claim");
	const outcome = await withSpinner(ctx, `starting a remote ${platform} device…`, async (_sctx, spinner) => {
		const result = await claimRemote(ctx, {
			platform,
			...(opts.profile ? { profile: opts.profile } : {}),
			...(opts.runtime ? { runtime: opts.runtime } : {}),
			ttlMs: flags.ttlMs,
			waitMs: flags.waitMs > 0 ? flags.waitMs : REMOTE_BOOT_WAIT_MS,
			owner,
			...(flags.label ? { label: flags.label } : {}),
			...(leasePidFor(owner) !== undefined ? { pid: leasePidFor(owner) } : {}),
		});
		if (result.success) spinner.succeed(`remote ${result.data.device.id} ready`);
		else spinner.fail("remote claim failed");
		return result;
	});
	if (!outcome.success) {
		const { message, code, billingUrl } = outcome.error;
		reportError(ctx, "claim", message, code ? { code, ...(billingUrl ? { billingUrl } : {}) } : undefined);
		return 1;
	}
	if (shortLived) {
		warn(ctx, `lease expires in ${formatDuration(flags.ttlMs)}; hold it with: warden heartbeat`);
	}
	const { lease, device, billedTo } = outcome.data;
	if (!opts.json) noteBilling(ctx, billedTo);
	const leases = [
		{
			leaseId: lease.id,
			remote: true,
			remoteId: device.id,
			platform: device.platform,
			name: device.deviceModel ?? `${device.platform}-remote`,
			...(device.osVersion ? { osVersion: device.osVersion } : {}),
			action: "remote",
		},
	];
	emit(
		ctx,
		opts.json === true,
		{ leases, remoteIds: [device.id], ...billingJson(billedTo) },
		table(
			ctx,
			["LEASE", "REMOTE", "NAME", "ACTION"],
			leases.map((l) => [l.leaseId, color.bold(l.remoteId), l.name, color.dim(l.action)])
		)
	);
	if (!opts.view) return 0;
	const { attachViewer } = await import("./view");
	return attachViewer(ctx, "claim", lease, { scope: "drive", detach: false, json: opts.json === true, report: false });
}

/**
 * `claim --host <name>`: the host's warden claims (allocation, boot and capacity are the host's), each device it
 * leased is a local `host-device` lease, and a keepalive renews the host's short leases while the local ones live.
 */
async function claimHostCommand(
	ctx: CommandContext,
	hostName: string,
	platform: Platform,
	flags: ClaimFlags,
	owner: Owner,
	opts: ClaimOpts
): Promise<number> {
	const { color } = ctx.ui;
	if (!opts.json) heading(ctx, "claim", `${platform} · host ${hostName}`);
	const { claimOnHost, hostClaimArgs } = await import("../hosts/claim");
	const idempotencyKey = idempotencyKeyOf(ctx, opts);
	const pid = leasePidFor(owner);
	const outcome = await withSpinner(ctx, `claiming on ${hostName}…`, async (sctx, spinner) => {
		const result = await claimOnHost(sctx, {
			host: hostName,
			platform,
			owner,
			ttlMs: flags.ttlMs,
			remoteArgs: hostClaimArgs(opts),
			onWait: (line) => sctx.err(color.dim(`${hostName}: ${line}`)),
			...(flags.label !== undefined ? { label: flags.label } : {}),
			...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
			...(pid !== undefined ? { pid } : {}),
		});
		if (result.success)
			spinner.succeed(`claimed ${result.data.claimed.map((c) => c.lease.resource.name).join(", ")} on ${hostName}`);
		else spinner.fail("claim failed");
		return result;
	});
	if (!outcome.success) return reportClaimFailure(ctx, "claim", outcome.error);
	(await import("../hosts/keepalive")).ensureKeepalive(ctx, hostName);
	const leases = outcome.data.claimed.map(({ lease, action }) => ({
		leaseId: lease.id,
		host: lease.resource.host,
		remoteLeaseId: lease.resource.remoteLeaseId,
		platform: lease.resource.platform,
		udid: lease.resource.id,
		name: lease.resource.name,
		action,
		ttlMs: lease.ttlMs,
		...(lease.resource.expiresAt !== undefined ? { expiresAt: lease.resource.expiresAt } : {}),
		...(lease.label !== undefined ? { label: lease.label } : {}),
	}));
	emit(
		ctx,
		opts.json === true,
		{ leases, udids: leases.map((l) => l.udid) },
		table(
			ctx,
			["LEASE", "HOST", "UDID", "NAME", "ACTION"],
			leases.map((l) => [l.leaseId, l.host, color.bold(l.udid), l.name, color.dim(l.action)])
		)
	);
	return 0;
}

export const claimCommand = defineCommand({
	name: "claim",
	group: "Lease",
	summary: "lease iOS sims / Android emulators (reuse, boot or create), booted and ready",
	register: (cmd, ctx, done) => {
		withPhysicalOptions(
			withClaimOptions(cmd.argument("[platform]", "ios | android (asked for when omitted in a terminal)"))
		)
			.option("--remote", "lease a hosted device from warden cloud (warden login first)")
			.option("--view", "with --remote: open the device in the warden viewer and stay until it closes")
			.option("--host <name>", "claim on a warden host (warden host add) over ssh; the host allocates and boots")
			.option(
				"--idempotency-key <key>",
				"a repeat claim with this key (same owner, leases alive) returns the same leases (env WARDEN_IDEMPOTENCY_KEY)"
			)
			.action(async (platform, opts) => done(await claim(ctx, platform, opts)));
	},
});
