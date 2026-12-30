import { claimError } from "@delacour/warden-core/claim-errors";
import { BARE_CLAIM_AGENT_TTL_MS, DEFAULT_TTL_MS } from "@delacour/warden-core/config.defaults";
import { formatDuration } from "@delacour/warden-core/duration";
import { resolveHeadless } from "@delacour/warden-core/headless";
import { processAlive } from "@delacour/warden-core/liveness";
import type { Owner, Platform } from "@delacour/warden-core/types";
import { kickFarReleases, maybeAutoGc } from "../autogc";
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
import type { HostRoute, Route } from "../hosts/auto-route";
import type { HostClaimDeps, HostLease } from "../hosts/claim";
import { AUTO_HOST, isPickedHost } from "../hosts/cloud";
import type { RelayAdmission } from "../hosts/policy-claim";
import type { ForwardedSignal } from "../lease-session";
import { emit, emitLine, heading, note, reportError, table, warn } from "../output";
import { reportClaimFailure } from "../physical-lock";
import { canPrompt, pickPhysical, reportPick } from "../physical-pick";
import { withSpinner } from "../spinner-context";
import type { ViewDeps } from "./view";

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

/** Flags that can't go together: `--host` is its own kind of claim, and its `--view` stays in the viewer. */
function conflictingFlags(opts: ClaimOpts): string | undefined {
	if (opts.host !== undefined && (opts.remote || opts.physical || opts.serial || opts.udid)) {
		return "--host claims on a warden host; it can't be combined with --remote, --physical, --serial or --udid";
	}
	if (opts.view && opts.host !== undefined) {
		if (opts.json)
			return "--host … --view stays in the viewer; drop --json (or claim with --json, then warden view <leaseId>)";
		if (opts.count !== undefined && opts.count !== "1") return "--host … --view shows one device: drop --count";
	}
	return undefined;
}

/**
 * An iOS simulator claim that names no place to run, on a machine that cannot run one (Linux, WSL2, Windows): it goes
 * to an organization runner. A claim another machine sent here is never sent on.
 */
export function routesToRunner(ctx: CommandContext, platform: Platform, owner: Owner, opts: ClaimOpts): boolean {
	if (platform !== "ios" || (ctx.os ?? process.platform) === "darwin" || owner.kind === "host") return false;
	return opts.host === undefined && !opts.remote && !opts.physical && !opts.serial && !opts.udid;
}

/** An iOS simulator another machine asked this one for, which only a Mac has: it is sent no further, so it ends here. */
function needsMac(ctx: CommandContext, platform: Platform, owner: Owner, opts: ClaimOpts): boolean {
	if (platform !== "ios" || (ctx.os ?? process.platform) === "darwin" || owner.kind !== "host") return false;
	return !opts.physical && !opts.serial && !opts.udid;
}

/** `claim ios --remote`: an iOS simulator anywhere but here, which is what `--host auto` finds. */
function iosRemote(platform: Platform, opts: ClaimOpts): boolean {
	return platform === "ios" && opts.remote === true && !opts.physical && !opts.serial && !opts.udid;
}

/**
 * `--view` is for a device somewhere else (one on this machine has its own window); a routed claim keeps `--host`'s
 * rules, except that `--remote --view --json` prints its document and then stays in the viewer.
 */
function viewConflict(opts: ClaimOpts, routed: boolean, remoteIos: boolean): string | undefined {
	if (routed) return conflictingFlags({ ...opts, host: AUTO_HOST });
	if (remoteIos) return conflictingFlags({ ...opts, remote: undefined, json: undefined, host: AUTO_HOST });
	if (!opts.view || opts.remote || opts.host !== undefined) return undefined;
	return "--view needs --remote or --host (a hosted device or a host's device)";
}

const noteHosted = (ctx: CommandContext) => note(ctx, "no Warden Mac is available: using a hosted simulator");

/**
 * `claim ios --remote`: as `--host auto`. Where no Warden Mac is offered, or the runners cannot be read, it leases a
 * hosted simulator, as it did before there were any.
 */
async function remoteIosRoute(ctx: CommandContext, waitMs: number | undefined): Promise<Route> {
	const [{ acquireHost, replaceMac }, { reportAutoHostFailure }] = await Promise.all([
		import("../hosts/acquire-host"),
		import("../hosts/remote"),
	]);
	const got = await acquireHost(ctx, AUTO_HOST, "ios", { waitMs });
	if (got.success) {
		if (got.data.note !== undefined) note(ctx, got.data.note);
		let notOffered = false;
		const onNotOffered = () => {
			notOffered = true;
		};
		const replace = replaceMac(ctx, { waitMs, onNotOffered });
		return { kind: "host", name: got.data.host.name, picked: { replace, toHosted: () => notOffered } };
	}
	if (got.error.notOffered) {
		noteHosted(ctx);
		return { kind: "remote" };
	}
	if (got.error.unreadable) {
		note(ctx, `${got.error.message}: using a hosted simulator`);
		return { kind: "remote" };
	}
	return { kind: "failed", code: reportAutoHostFailure(ctx, "claim", got.error) };
}

/** Where the claim runs: as the flags say, else a runner when this machine cannot run the device (`hosts/auto-route.ts`), else here. */
async function placeOf(
	ctx: CommandContext,
	opts: ClaimOpts,
	routed: boolean,
	owner: Owner,
	{ platform, count, waitMs }: { platform: Platform; count: number; waitMs: number | undefined }
): Promise<Route | { kind: "local" }> {
	const remoteIos = iosRemote(platform, opts);
	if (opts.remote && !remoteIos) return { kind: "remote" };
	const key = idempotencyKeyOf(ctx, opts);
	// a repeat goes back to the host that holds its devices: it must not start another Mac
	if (key !== undefined && (routed || remoteIos || (opts.host !== undefined && isPickedHost(opts.host)))) {
		const name = (await import("../hosts/claim")).heldByKey(ctx, owner, key)?.host;
		if (name !== undefined) return { kind: "host", name };
	}
	if (opts.host !== undefined) return { kind: "host", name: opts.host };
	if (remoteIos) return remoteIosRoute(ctx, waitMs);
	if (needsMac(ctx, platform, owner, opts)) {
		const message = "this host runs Android emulators only: iOS simulators need a Mac";
		const refusal = claimError({ code: "NO_CAPACITY", capacityReason: "no-runner" }, message);
		return { kind: "failed", code: reportClaimFailure(ctx, "claim", refusal) };
	}
	if (!routed) return { kind: "local" };
	return (await import("../hosts/auto-route")).routeIosClaim(ctx, { json: opts.json, count, waitMs });
}

/**
 * A caller the relay vouched for (a host owner with an org, via `__host-serve --relay-owner`) is admitted by the
 * runner policy the uplink stored (`hosts/policy-claim.ts`), asked by the claim under the store lock right before
 * its leases are inserted: `exclusive` refuses (exit 2), the device cap and the RAM/CPU ceilings hold the claim
 * within its own `--wait`. A repeat under an idempotency key on record is never asked. Local and ssh callers: none.
 */
async function relayAdmissionFor(ctx: CommandContext, owner: Owner): Promise<RelayAdmission | undefined> {
	if (owner.kind !== "host" || owner.org === undefined) return undefined;
	const { relayAdmission } = await import("../hosts/policy-claim");
	return relayAdmission({ store: ctx.store(), owner, pidAlive: processAlive });
}

/**
 * The background gc. For a relay caller on a runner with limits it is the pass that boots nothing: a full one can boot
 * devices (Android snapshot builds, the warm pool) the limits never saw. Idle devices still go down, which the device
 * cap does not see to: it counts leases, not booted devices.
 */
function afterClaimGc(ctx: CommandContext, relay: RelayAdmission | undefined): void {
	maybeAutoGc(ctx, undefined, undefined, { noBoot: relay?.limited() === true });
}

/** A failed claim's exit: 2 for the runner policy's refusal (`exclusive`), else the claim error's own code. */
function claimFailed(ctx: CommandContext, relay: RelayAdmission | undefined, error: string): number {
	const refused = relay?.refused();
	if (refused === undefined) return reportClaimFailure(ctx, "claim", error);
	reportError(ctx, "claim", refused);
	return 2;
}

/** Lease, then boot / create as needed; a spinner covers the (possibly minutes-long) boot. */
async function claim(
	ctx: CommandContext,
	platformArg: string | undefined,
	opts: ClaimOpts,
	deps: ClaimDeps = {}
): Promise<number> {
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
	const routed = routesToRunner(ctx, platform.data, owner, opts);
	const badView = viewConflict(opts, routed, iosRemote(platform.data, opts));
	if (badView !== undefined) {
		reportError(ctx, "claim", badView);
		return 1;
	}
	const shortLived = owner.kind === "agent" && opts.ttl === undefined;
	const flags = claimFlagsFor(ctx, platform.data, opts, shortLived);
	if (!flags.success) {
		reportError(ctx, "claim", flags.error);
		return 1;
	}
	// only what was asked for: a Warden Mac has its own default for how long it may take to start
	const waitMs = opts.wait === undefined ? undefined : flags.data.waitMs;
	const { count: asked } = flags.data.request;
	const place = await placeOf(ctx, opts, routed, owner, { platform: platform.data, count: asked, waitMs });
	if (place.kind === "failed") return place.code;
	if (place.kind === "remote") return claimRemoteCommand(ctx, platform.data, flags.data, owner, opts, shortLived);
	if (place.kind === "host") {
		const code = await claimHostCommand(ctx, { place, waitMs }, platform.data, flags.data, owner, opts, deps);
		if (code !== "hosted") return code;
		noteHosted(ctx);
		return claimRemoteCommand(ctx, platform.data, flags.data, owner, opts, shortLived);
	}
	// before the spinner and any lease: several usable phones are asked about, or refused (ambiguous_device, exit 2)
	const picked = await pickPhysical(ctx, owner, [flags.data], { prompt: canPrompt(ctx, { json: opts.json }) });
	if (picked.kind !== "ok") return reportPick(ctx, "claim", picked);
	const relay = await relayAdmissionFor(ctx, owner);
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
				...(relay !== undefined ? { admission: relay.admission } : {}),
			});
			if (result.success) spinner.succeed(`claimed ${result.data.claimed.map((c) => c.device.name).join(", ")}`);
			else spinner.fail(`claim failed`);
			return result;
		}
	);
	// after the claim: its own leases keep the background gc off the devices it just took (16-1)
	afterClaimGc(ctx, relay);
	if (!outcome.success) return claimFailed(ctx, relay, outcome.error);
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
	kickFarReleases(ctx);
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
	// with --view the command stays in the viewer, so its document is one line
	const print = opts.view ? emitLine : emit;
	print(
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

/** What `claim` reaches beyond the context; tests inject the viewer. */
export type ClaimDeps = {
	view?: ViewDeps;
	/** `--host`: Ctrl-C / SIGTERM while the host claims and the device is waited for (default: on `process`) */
	onSignal?: (signal: ForwardedSignal, handler: () => void) => () => void;
	/** `--host`: a second Ctrl-C ends the command at once (default: `process.exit`) */
	exit?: (code: number) => void;
	/** `--host`: wait until the claimed iOS devices answer (default: `awaitHostDevices`) */
	hostReady?: HostClaimDeps["ready"];
};

/**
 * End a `claim --host` that Ctrl-C / SIGTERM stopped: what the host had already leased is released here and there
 * (the device stays up for the next claim), and the command exits 130.
 */
async function abandonHostClaim(ctx: CommandContext, host: string, leases: readonly HostLease[]): Promise<number> {
	let released = false;
	if (leases.length > 0) {
		const [{ releaseHostLeases }, { releaseDevices }] = await Promise.all([
			import("../hosts/claim"),
			import("../device-lease"),
		]);
		// here first: the keepalive renews the host's lease for as long as the local one lives
		await releaseDevices(
			ctx,
			leases.map((l) => l.id),
			{ touch: false }
		);
		note(ctx, `releasing on ${host}; Ctrl-C again to stop waiting`);
		const there = await releaseHostLeases(ctx, leases, {});
		for (const line of there.notes) note(ctx, line);
		released = there.failed.length === 0;
	}
	reportError(ctx, "claim", released ? `interrupted: released on ${host}` : "interrupted");
	return 130;
}

/**
 * `claim --host <name|auto|cloud>`: the host's warden claims (allocation, boot and capacity are the host's), each device it
 * leased is a local `host-device` lease, and a keepalive renews the host's short leases while the local ones live.
 * With `--view`, the device then opens in the viewer (`warden view`), whose close prompt keeps the device or shuts it down and
 * releases the lease, here and there; Ctrl-C releases it.
 * `hosted`: nothing was claimed or reported, and the claim is a hosted simulator's now (`HostRoute` `toHosted`).
 */
async function claimHostCommand(
	ctx: CommandContext,
	{ place, waitMs }: { place: HostRoute; waitMs: number | undefined },
	platform: Platform,
	flags: ClaimFlags,
	owner: Owner,
	opts: ClaimOpts,
	deps: ClaimDeps
): Promise<number | "hosted"> {
	const { color } = ctx.ui;
	const [{ hostForCommand }, { claimOnHost, heldByKey, hostClaimArgs }, { releaseFirst }] = await Promise.all([
		import("../hosts/acquire-host"),
		import("../hosts/claim"),
		import("../hosts/warden-mac"),
	]);
	const idempotencyKey = idempotencyKeyOf(ctx, opts);
	const held = idempotencyKey === undefined ? undefined : heldByKey(ctx, owner, idempotencyKey);
	const reword = (error: string) => (held?.host === place.name ? releaseFirst(error, held.leaseIds) : error);
	const host =
		place.picked !== undefined
			? { ok: true as const, name: place.name, replace: place.picked.replace }
			: await hostForCommand(ctx, "claim", place.name, platform, { waitMs, reword });
	if (!host.ok) return host.code;
	let hostName = host.name;
	if (!opts.json) heading(ctx, "claim", `${platform} · host ${hostName}`);
	const { reportHostFailure } = await import("../hosts/remote");
	const pid = leasePidFor(owner);
	// the wait for the device can take minutes: Ctrl-C then must not leave a lease the caller was never told about
	const stop = new AbortController();
	const onSignal = deps.onSignal ?? (await import("../lease-session")).processOnSignal;
	const exit = deps.exit ?? ((code: number) => process.exit(code));
	// giving a lease back to a host that is gone can take a minute: a second Ctrl-C does not wait for it. The listener
	// stays until the spinner is done: ora's cursor cleanup re-raises a signal nobody else listens for.
	// It still drops the leases recorded here, or the detached keepalive would go on renewing the host's.
	const { releaseDevices } = await import("../device-lease");
	let recorded: string[] = [];
	const interrupt = () => {
		if (!stop.signal.aborted) return stop.abort();
		const ids = recorded;
		// a third press does not wait for this either
		recorded = [];
		if (ids.length === 0) return exit(130);
		const end = () => exit(130);
		void releaseDevices(ctx, ids, { touch: false }).then(end, end);
	};
	const offs = [onSignal("SIGINT", interrupt), onSignal("SIGTERM", interrupt)];
	const outcome = await withSpinner(ctx, `claiming on ${hostName}…`, async (sctx, spinner) => {
		const result = await claimOnHost(
			sctx,
			{
				host: hostName,
				platform,
				owner,
				ttlMs: flags.ttlMs,
				remoteArgs: hostClaimArgs(opts),
				onWait: (line, name) => sctx.err(color.dim(`${name}: ${line}`)),
				signal: stop.signal,
				onRecorded: (claimed) => {
					recorded = claimed.filter((c) => !c.existing).map((c) => c.lease.id);
				},
				...(flags.label !== undefined ? { label: flags.label } : {}),
				...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
				...(pid !== undefined ? { pid } : {}),
				...(host.replace !== undefined ? { replace: host.replace } : {}),
			},
			deps.hostReady ? { ready: deps.hostReady } : {}
		);
		// the claim may have moved to another Warden Mac
		if (result.success) hostName = result.data.host.name;
		if (stop.signal.aborted) spinner.fail("claim stopped");
		else if (result.success)
			spinner.succeed(`claimed ${result.data.claimed.map((c) => c.lease.resource.name).join(", ")} on ${hostName}`);
		else spinner.fail(place.picked?.toHosted?.() ? `no claim on ${hostName}` : "claim failed");
		return result;
	}).finally(() => {
		for (const off of offs) off();
	});
	kickFarReleases(ctx);
	if (stop.signal.aborted) {
		// a repeat claim's leases (same idempotency key) belong to the claim that first returned them
		const claimed = outcome.success ? outcome.data.claimed.filter((c) => !c.existing).map((c) => c.lease) : [];
		return abandonHostClaim(ctx, hostName, claimed);
	}
	if (!outcome.success) {
		return place.picked?.toHosted?.() ? "hosted" : reportHostFailure(ctx, "claim", reword(outcome.error));
	}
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
	// with --view the command stays in the viewer, so its document is one line
	const print = opts.view ? emitLine : emit;
	print(
		ctx,
		opts.json === true,
		{ leases, udids: leases.map((l) => l.udid) },
		table(
			ctx,
			["LEASE", "HOST", "UDID", "NAME", "ACTION"],
			leases.map((l) => [l.leaseId, l.host, color.bold(l.udid), l.name, color.dim(l.action)])
		)
	);
	const [first] = leases;
	if (!opts.view || first === undefined) return 0;
	const { viewLease } = await import("./view");
	const code = await viewLease(ctx, first.leaseId, deps.view ?? {});
	if (code !== 0 && ctx.store().getLease(first.leaseId) !== undefined)
		warn(ctx, `the view ended early; lease ${first.leaseId} is still held: warden release ${first.leaseId}`);
	return code;
}

/** `claim`, with what it reaches beyond the context injected (tests). */
export function createClaimCommand(deps: ClaimDeps = {}) {
	return defineCommand({
		name: "claim",
		group: "Lease",
		summary: "lease iOS sims / Android emulators (reuse, boot or create), booted and ready",
		register: (cmd, ctx, done) => {
			withPhysicalOptions(
				withClaimOptions(cmd.argument("[platform]", "ios | android (asked for when omitted in a terminal)"))
			)
				.option(
					"--remote",
					"lease a device that is not on this machine (warden login first): ios as --host auto, android a hosted device"
				)
				.option(
					"--view",
					"with --remote or --host (or ios off macOS): open the device in the warden viewer and stay until it closes (closing asks to keep it running or shut it down)"
				)
				.option(
					"--host <name>",
					"claim on a warden host: one you added (warden host add), your organization's runner of that name, auto (the least busy online runner, else a Warden Mac; the default for ios off macOS) or cloud (ios: always a Warden Mac)"
				)
				.option(
					"--idempotency-key <key>",
					"a repeat claim with this key (same owner, leases alive) returns the same leases (env WARDEN_IDEMPOTENCY_KEY)"
				)
				.action(async (platform, opts) => done(await claim(ctx, platform, opts, deps)));
		},
	});
}

export const claimCommand = createClaimCommand();
