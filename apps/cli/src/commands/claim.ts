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
import { emit, heading, reportError, table, warn } from "../output";
import { reportClaimFailure } from "../physical-lock";
import { canPrompt, pickPhysical, reportPick } from "../physical-pick";
import { withSpinner } from "../spinner-context";

type ClaimOpts = ClaimFlagValues & {
	serial?: string[];
	udid?: string[];
	json?: true;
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

/** Flags that can't go together: `--host` is its own kind of claim. */
function conflictingFlags(opts: ClaimOpts): string | undefined {
	if (opts.host !== undefined && (opts.physical || opts.serial || opts.udid)) {
		return "--host claims on a warden host; it can't be combined with --physical, --serial or --udid";
	}
	return undefined;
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
	if (opts.host !== undefined) return claimHostCommand(ctx, opts.host, platform.data, flags.data, owner, opts);
	// before the spinner and any lease: several usable phones are asked about, or refused (ambiguous_device, exit 2)
	const picked = await pickPhysical(ctx, owner, [flags.data], { prompt: canPrompt(ctx, { json: opts.json }) });
	if (picked.kind !== "ok") return reportPick(ctx, "claim", picked);
	const claimFlags = picked.flags[0] ?? flags.data;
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
			.option("--host <name>", "claim on a warden host (warden host add) over ssh; the host allocates and boots")
			.option(
				"--idempotency-key <key>",
				"a repeat claim with this key (same owner, leases alive) returns the same leases (env WARDEN_IDEMPOTENCY_KEY)"
			)
			.action(async (platform, opts) => done(await claim(ctx, platform, opts)));
	},
});
