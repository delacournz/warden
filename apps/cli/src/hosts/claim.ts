import { randomUUID } from "node:crypto";
import { CLAIM_ERRORS, type ClaimErrorCode, claimError, parseClaimError } from "@delacour/warden-core/claim-errors";
import { formatDuration } from "@delacour/warden-core/duration";
import { FAR_RELEASE_SEND_MS } from "@delacour/warden-core/far-releases";
import type { HostRecord } from "@delacour/warden-core/hosts/registry";
import type { HostLostReason } from "@delacour/warden-core/lease-events";
import { isLeaseAlive, processAlive } from "@delacour/warden-core/liveness";
import { ownerKey } from "@delacour/warden-core/store";
import {
	type HostDeviceResource,
	type Lease,
	type Owner,
	type Platform,
	resourceKey,
	sameOwner,
} from "@delacour/warden-core/types";
import { err, ok, type Result } from "@delacour/warden-types/result";
import { updateState } from "../agent-ui/state";
import type { CommandContext } from "../context";
import { type FarEnd, RETRY_NOTE } from "../far-release";
import { INTERRUPTED } from "../lease-session";
import { note } from "../output";
import type { ReplaceHost } from "./acquire-host";
import { type awaitHostDevices, hostWarmAllowed } from "./ready";
import { hostRefused, isRetryableHostFailure, lookupHost, remoteFailure, wardenJson } from "./remote";
import { isDrainingRefusal, MAC_GOING, macRefusal } from "./warden-mac";

/** How long a lease on the host lives without a renewal: short, so a laptop that vanishes frees the device soon. */
export function remoteTtl(env: Record<string, string | undefined>): string {
	const raw = env.WARDEN_REMOTE_TTL?.trim();
	return raw ? raw : "90s";
}

/** Warn once a hosted Mac's session has this little left. */
export const HOST_EXPIRY_WARN_MS = 10 * 60_000;

const CLAIM_TRIES = 3;

/** The claim flags a host claim passes on as typed; TTL, label and key are set by `claimOnHost`, windows by the host. */
export type HostClaimFlags = {
	profile?: string;
	runtime?: string;
	count?: string;
	max?: string;
	wait?: string | false;
	priority?: string;
};

export function hostClaimArgs(flags: HostClaimFlags): string[] {
	return [
		...(flags.profile !== undefined ? ["--profile", flags.profile] : []),
		...(flags.runtime !== undefined ? ["--runtime", flags.runtime] : []),
		...(flags.count !== undefined && flags.count !== "1" ? ["--count", flags.count] : []),
		...(flags.max !== undefined ? ["--max", flags.max] : []),
		...(flags.wait === false ? ["--no-wait"] : flags.wait !== undefined ? ["--wait", flags.wait] : []),
		...(flags.priority !== undefined ? ["--priority", flags.priority] : []),
	];
}
const RETRY_DELAY_MS = 2000;

export type HostLease = Lease & { resource: HostDeviceResource };

export function hostLeases(leases: readonly Lease[]): HostLease[] {
	return leases.filter((l): l is HostLease => l.resource.kind === "host-device");
}

export type HostClaimInput = {
	host: string;
	platform: Platform;
	owner: Owner;
	ttlMs: number;
	label?: string;
	idempotencyKey?: string;
	pid?: number;
	/** claim flags passed on as typed (`--profile x`, `--count 2`, `--wait 5m`) */
	remoteArgs: readonly string[];
	/** each line the host prints while it waits (queue, boot); its JSON answer is held back */
	/** a line of the claim's progress, and the host it is about: not `host` once the claim has moved */
	onWait?: (line: string, host: string) => void;
	/** an interrupted run: ends the claim's ssh, sends no other, and releases what the host answered with */
	signal?: AbortSignal;
	/** the leases just recorded here, before the wait for their devices: a caller that exits mid-wait drops them */
	onRecorded?: (claimed: readonly HostClaimed[]) => void;
	/** false: hand an iOS device back without waiting for it to answer (`e2e --no-warm`, a suite's `warmDrivers: false`) */
	warm?: boolean;
	/** nobody named `host`: a Warden Mac that is going away when the claim arrives is replaced by another, once */
	replace?: ReplaceHost;
};

export type HostClaimDeps = {
	uuid?: () => string;
	retryDelayMs?: number;
	sleep?: (ms: number) => Promise<void>;
	/** wait until the claimed iOS devices answer (default: `awaitHostDevices`) */
	ready?: typeof awaitHostDevices;
	/** start the host's detached keepalive before that wait (default: `ensureKeepalive`) */
	keepalive?: (ctx: CommandContext, host: string) => void;
};

export type HostClaimed = {
	lease: HostLease;
	action: string;
	/** the caller already held it: a repeat claim with the same idempotency key. Not this call's to release */
	existing?: true;
};

type RemoteClaimed = { leaseId: string; platform: Platform; udid: string; name: string; action: string };

function isPlatform(v: unknown): v is Platform {
	return v === "ios" || v === "android";
}

function parseClaimed(json: unknown): RemoteClaimed[] | undefined {
	const leases: unknown = typeof json === "object" && json !== null ? Reflect.get(json, "leases") : undefined;
	if (!Array.isArray(leases)) return undefined;
	const out: RemoteClaimed[] = [];
	for (const l of leases) {
		if (typeof l !== "object" || l === null) return undefined;
		const leaseId: unknown = Reflect.get(l, "leaseId");
		const platform: unknown = Reflect.get(l, "platform");
		const udid: unknown = Reflect.get(l, "udid");
		const name: unknown = Reflect.get(l, "name");
		const action: unknown = Reflect.get(l, "action");
		if (typeof leaseId !== "string" || typeof udid !== "string" || !isPlatform(platform)) return undefined;
		out.push({
			leaseId,
			platform,
			udid,
			name: typeof name === "string" ? name : udid,
			action: typeof action === "string" ? action : "reuse",
		});
	}
	return out;
}

const isClaimCode = (s: string): s is ClaimErrorCode => Object.hasOwn(CLAIM_ERRORS, s);

/** The host's `--json` failure as a local claim error: a coded one keeps its code (so its exit), prefixed with the host. */
function hostClaimFailure(host: HostRecord, json: unknown, exitCode: number): string {
	const failure = remoteFailure(json);
	const message = `${host.name}: ${failure?.message ?? `warden claim exited ${exitCode}`}`;
	const code = failure?.code;
	// a relayed runner's own refusal with no claim code (its policy's `exclusive`): exit 2 here too
	if (host.relay !== undefined && exitCode === 2 && (code === undefined || !isClaimCode(code)))
		return hostRefused(message);
	if (code === undefined || !isClaimCode(code)) return message;
	if (code !== "NO_CAPACITY") return claimError({ code }, message);
	const error: unknown = typeof json === "object" && json !== null ? Reflect.get(json, "error") : undefined;
	const reason: unknown =
		typeof error === "object" && error !== null ? Reflect.get(error, "capacityReason") : undefined;
	const tagged = `${code}[${String(reason)}]: ${message}`;
	return parseClaimError(tagged) ? tagged : message;
}

/** Hold back a `--json` answer's lines (pretty-printed or not); pass the rest on. */
function waitLines(onWait: ((line: string) => void) | undefined): ((line: string) => void) | undefined {
	if (!onWait) return undefined;
	let inJson = false;
	return (line) => {
		if (line.startsWith("{")) inJson = true;
		if (!inJson && line.trim() !== "") onWait(line);
		if (line === "}") inJson = false;
	};
}

/** The local lease TTL: the caller's, capped by when a hosted Mac's session ends. */
function localTtl(host: HostRecord, ttlMs: number, now: number): number {
	return host.expiresAt === undefined ? ttlMs : Math.min(ttlMs, host.expiresAt - now);
}

/** The host's claim, tried again (same argv, so the same key) while the host or its relay can't be reached. */
async function claimWithRetries(
	ctx: CommandContext,
	host: HostRecord,
	args: readonly string[],
	input: HostClaimInput,
	deps: HostClaimDeps
): ReturnType<typeof wardenJson> {
	const sleep = deps.sleep ?? ctx.sleep ?? ((ms: number) => Bun.sleep(ms));
	const { onWait } = input;
	const onLine = waitLines(onWait && ((line) => onWait(line, input.host)));
	for (let attempt = 1; ; attempt++) {
		const ran = await wardenJson(ctx, host, args, {
			timeoutMs: 30 * 60_000,
			passRefusal: true,
			...(onLine ? { onLine } : {}),
			...(input.signal ? { signal: input.signal } : {}),
		});
		if (ran.success || !isRetryableHostFailure(ran.error) || attempt >= CLAIM_TRIES) return ran;
		await sleep(deps.retryDelayMs ?? RETRY_DELAY_MS);
		// the Ctrl-C that killed ssh reads as unreachable
		if (input.signal?.aborted) return ran;
	}
}

/**
 * The end of an interrupted claim: release what the host answered with. With no answer (ssh was killed) the host may
 * still lease a device, under ids this side never saw: its TTL frees it.
 */
async function abandonClaim(
	ctx: CommandContext,
	host: HostRecord,
	answered: readonly RemoteClaimed[]
): Promise<Result<never>> {
	// a repeat claim (same idempotency key) is answered with leases an earlier claim holds here: those stay
	const store = ctx.store();
	const fresh = answered.filter((r) => store.findLeaseByResource(hostResource(host, r)) === undefined);
	const ids = fresh.map((r) => r.leaseId);
	const released =
		ids.length > 0 && (await wardenJson(ctx, host, ["release", ...ids, "--json"], { timeoutMs: 60_000 })).success;
	// with no answer the host may have leased under ids this side never saw; a failed release leaves those it named
	if (!released && (answered.length === 0 || fresh.length > 0)) {
		note(
			ctx,
			`${host.name}: the claim was stopped; a lease the host made for it anyway expires after ${remoteTtl(ctx.env)}`
		);
	}
	return err(INTERRUPTED);
}

/** {@link claimWithRetries}, except that an interrupted run never sends it, or gives back what it got. */
async function claimUnlessInterrupted(
	ctx: CommandContext,
	host: HostRecord,
	args: readonly string[],
	input: HostClaimInput,
	deps: HostClaimDeps
): ReturnType<typeof wardenJson> {
	if (input.signal?.aborted) return err(INTERRUPTED);
	const ran = await claimWithRetries(ctx, host, args, input, deps);
	if (!input.signal?.aborted) return ran;
	return abandonClaim(ctx, host, (ran.success && parseClaimed(ran.data.json)) || []);
}

/** How often a claim looks whether the release of a lease it was handed back is over. */
const CONTEST_POLL_MS = 500;

/**
 * Whether the host still holds the leases a claim was just handed. A repeat claim (same idempotency key) can be handed
 * one whose release, owed since it ended here, another warden process is sending at that moment: wait until that send
 * is over, then ask the host. A release not sent yet is dropped instead: the lease is this claim's now. A host that
 * cannot be asked is taken at its word.
 */
async function stillHeld(
	ctx: CommandContext,
	host: HostRecord,
	remote: readonly RemoteClaimed[],
	input: HostClaimInput,
	deps: HostClaimDeps
): Promise<boolean> {
	const store = ctx.store();
	const resources = remote.map((r) => hostResource(host, r));
	const sleep = deps.sleep ?? ctx.sleep ?? ((ms: number) => Bun.sleep(ms));
	let state = store.contestFarReleases(resources, ctx.now());
	for (let waited = 0; state === "sending" && !input.signal?.aborted; waited += CONTEST_POLL_MS) {
		await sleep(CONTEST_POLL_MS);
		// past the time a send may take its sender is dead: from then on nothing counts as under way
		const now = waited < FAR_RELEASE_SEND_MS ? ctx.now() : Number.POSITIVE_INFINITY;
		state = store.contestFarReleases(resources, now);
	}
	if (state !== "sent") return true;
	const ids = remote.map((r) => r.leaseId);
	const beat = await wardenJson(ctx, host, ["heartbeat", ...ids, "--json"], { timeoutMs: 30_000 });
	return !beat.success || stringList(beat.data.json, "unknown").length === 0;
}

/** The leases the host claimed, asked again (same key, which the host then takes as new) when they were just released. */
async function claimStillHeld(
	ctx: CommandContext,
	host: HostRecord,
	args: readonly string[],
	input: HostClaimInput,
	deps: HostClaimDeps
): Promise<Result<RemoteClaimed[]>> {
	for (let attempt = 1; ; attempt++) {
		const ran = await claimUnlessInterrupted(ctx, host, args, input, deps);
		if (!ran.success) return ran;
		const { exitCode, json } = ran.data;
		const remote = exitCode === 0 ? parseClaimed(json) : undefined;
		if (remote === undefined) return err(hostClaimFailure(host, json, exitCode));
		const held = await stillHeld(ctx, host, remote, input, deps);
		if (input.signal?.aborted) return abandonClaim(ctx, host, remote);
		if (held) return ok(remote);
		if (attempt >= CLAIM_TRIES) return err(`${host.name}: the lease it handed back was just released: claim again`);
	}
}

/**
 * `warden claim <platform> --host <name>`: the host's warden claims (`--json`, an idempotency key, a short
 * `--ttl` the keepalive renews), then each device it leased is recorded here as a `host-device` lease owned by
 * the caller. An unreachable host is retried with the same key, so a claim that landed before the link dropped
 * is handed back, not claimed twice. An iOS device is then waited for until it answers a read (`awaitHostDevices`),
 * unless `warm` is false or `WARDEN_HOST_WARM=0`.
 */
async function claimOnce(
	ctx: CommandContext,
	input: HostClaimInput,
	deps: HostClaimDeps = {}
): Promise<Result<{ host: HostRecord; claimed: HostClaimed[] }>> {
	const found = lookupHost(ctx, input.host);
	if (!found.success) return found;
	const host = found.data;
	if (host.expiresAt !== undefined && host.expiresAt <= ctx.now()) {
		return err(`${host.name}: the hosted Mac's session ended; renew it or add another host`);
	}
	const key = input.idempotencyKey ?? (deps.uuid ?? randomUUID)();
	const args = [
		"claim",
		input.platform,
		"--json",
		"--idempotency-key",
		key,
		"--ttl",
		remoteTtl(ctx.env),
		...(input.label !== undefined ? ["--label", input.label] : []),
		...input.remoteArgs,
	];
	const answer = await claimStillHeld(ctx, host, args, input, deps);
	if (!answer.success) return answer;
	const remote = answer.data;
	const store = ctx.store();
	const fresh = remote.filter((r) => store.findLeaseByResource(hostResource(host, r)) === undefined);
	const recorded = recordClaimed(ctx, host, input, remote);
	if (!recorded.success) {
		if (fresh.length > 0) {
			await wardenJson(ctx, host, ["release", ...fresh.map((r) => r.leaseId), "--json"], { timeoutMs: 60_000 });
		}
		return recorded;
	}
	input.onRecorded?.(recorded.data);
	await waitForClaimed(ctx, input, deps, recorded.data);
	return ok({ host, claimed: recorded.data });
}

/** `work`, or `INTERRUPTED` as soon as `signal` aborts: a Mac can take minutes to start, and Ctrl-C does not wait for it. */
async function unlessAborted(work: Promise<Result<string>>, signal: AbortSignal | undefined): Promise<Result<string>> {
	if (signal === undefined) return work;
	let stop = () => {};
	const aborted = new Promise<Result<string>>((resolve) => {
		stop = () => resolve(err(INTERRUPTED));
		signal.addEventListener("abort", stop, { once: true });
	});
	const first = await Promise.race([work, aborted]);
	signal.removeEventListener("abort", stop);
	return signal.aborted ? err(INTERRUPTED) : first;
}

/**
 * {@link claimOnce}, and once more on another Warden Mac when the relay says this one is going away (`replace`). The
 * `host` it answers is then not the one asked for.
 */
export async function claimOnHost(
	ctx: CommandContext,
	input: HostClaimInput,
	deps: HostClaimDeps = {}
): ReturnType<typeof claimOnce> {
	const first = await claimOnce(ctx, input, deps);
	if (first.success || !isDrainingRefusal(first.error)) return first;
	if (input.replace === undefined) return err(macRefusal(input.host, MAC_GOING));
	if (input.signal?.aborted) return err(INTERRUPTED);
	note(ctx, `${input.host} is stopping: getting another Warden Mac`);
	const next = await unlessAborted(input.replace(ctx), input.signal);
	if (!next.success) return next;
	const second = await claimOnce(ctx, { ...input, host: next.data }, deps);
	return !second.success && isDrainingRefusal(second.error) ? err(macRefusal(next.data, MAC_GOING)) : second;
}

/**
 * Wait until the iOS devices just claimed answer a read, unless the caller or `WARDEN_HOST_WARM=0` says not to. The
 * outcome is a warning at most (said through `onWait`); an interrupted caller releases what it is handed.
 */
async function waitForClaimed(
	ctx: CommandContext,
	input: HostClaimInput,
	deps: HostClaimDeps,
	claimed: readonly HostClaimed[]
): Promise<void> {
	if (input.platform !== "ios" || input.warm === false || !hostWarmAllowed(ctx.env)) return;
	// the wait can take minutes and the caller starts its keepalive only afterwards: one started now releases the
	// leases, there and here, of a holder that is killed while it waits
	(deps.keepalive ?? (await import("./keepalive")).ensureKeepalive)(ctx, input.host);
	const wait = deps.ready ?? (await import("./ready")).awaitHostDevices;
	await wait(
		ctx,
		claimed.map((c) => c.lease),
		{
			...(input.onWait ? { onWait: (line: string) => input.onWait?.(line, input.host) } : {}),
			...(input.signal ? { signal: input.signal } : {}),
		}
	);
}

export type KeyHeld = { host: string; leaseIds: string[] };

/** Kept apart from the keys of claims on this machine, which would read the host's leases as their own. */
const hostKey = (key: string): string => `host:${key}`;

/** Point the caller's idempotency key at the leases just recorded, for `hostOfKey` (caller holds the transaction). */
function rememberKey(
	ctx: CommandContext,
	input: HostClaimInput,
	claimId: string,
	claimed: readonly HostClaimed[]
): void {
	if (input.idempotencyKey === undefined || !claimed.some((c) => c.existing !== true)) return;
	const { platform, owner } = input;
	const profile = "host";
	const key = hostKey(input.idempotencyKey);
	const store = ctx.store();
	store.setClaimKey({ ownerKey: ownerKey(owner), key, claimId, platform, profile, count: claimed.length }, ctx.now());
	store.markClaimKeyReady(claimId);
}

/**
 * The host that holds the live leases of this owner's claim under `key`, and those leases. Only that host knows the key,
 * so a repeat whose host is picked (`auto`) must go back there or it would lease a second device.
 */
export function heldByKey(ctx: CommandContext, owner: Owner, key: string): KeyHeld | undefined {
	const store = ctx.store();
	const claimId = store.getClaimKey(ownerKey(owner), hostKey(key))?.claimId;
	if (claimId === undefined) return undefined;
	const now = ctx.now();
	const live = hostLeases(store.listLeases()).filter(
		(l) => l.claimId === claimId && isLeaseAlive(l, now, processAlive)
	);
	const host = live[0]?.resource.host;
	return host === undefined ? undefined : { host, leaseIds: live.map((l) => l.id) };
}

function hostResource(host: HostRecord, r: RemoteClaimed): HostDeviceResource {
	return {
		kind: "host-device",
		host: host.name,
		remoteLeaseId: r.leaseId,
		platform: r.platform,
		id: r.udid,
		name: r.name,
		...(host.expiresAt !== undefined ? { expiresAt: host.expiresAt } : {}),
	};
}

/**
 * Record each remote lease here as a `host-device` lease. One already recorded for this owner (a repeat claim with
 * the same idempotency key) is renewed and handed back; one recorded for another owner fails the whole claim, and nothing
 * is recorded (the caller then releases the remote leases it just took).
 */
function recordClaimed(
	ctx: CommandContext,
	host: HostRecord,
	input: HostClaimInput,
	remote: readonly RemoteClaimed[]
): Result<HostClaimed[]> {
	const store = ctx.store();
	const now = ctx.now();
	const ttlMs = localTtl(host, input.ttlMs, now);
	const claimId = `h_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
	const recordOne = (r: RemoteClaimed): HostClaimed => {
		const resource = hostResource(host, r);
		const existing = store.findLeaseByResource(resource);
		if (existing !== undefined) {
			if (existing.resource.kind !== "host-device" || !sameOwner(existing.owner, input.owner)) {
				throw new Error(`${host.name}: remote lease ${r.leaseId} is already recorded here for another owner`);
			}
			// renewed as a local repeat claim is: handed back expired, it would be released there right after
			store.heartbeat([existing.id], now);
			return {
				lease: { ...existing, heartbeatAt: now, resource: existing.resource },
				action: r.action,
				existing: true,
			};
		}
		const lease = store.insertLease(
			{
				resource,
				owner: input.owner,
				ttlMs,
				...(input.idempotencyKey !== undefined ? { claimId } : {}),
				...(input.label !== undefined ? { label: input.label } : {}),
				...(input.pid !== undefined ? { pid: input.pid } : {}),
			},
			now
		);
		store.recordEvent({
			at: now,
			type: "host_claimed",
			data: { host: host.name, platform: r.platform, remoteLeaseId: r.leaseId, deviceId: r.udid, deviceName: r.name },
			leaseId: lease.id,
			resourceKey: resourceKey(resource),
			ownerKey: ownerKey(input.owner),
			...(input.label !== undefined ? { label: input.label } : {}),
		});
		return { lease: { ...lease, resource }, action: r.action };
	};
	let claimed: HostClaimed[];
	try {
		claimed = store.transaction(() => {
			const all = remote.map(recordOne);
			rememberKey(ctx, input, claimId, all);
			return all;
		});
	} catch (error) {
		return err(error instanceof Error ? error.message : String(error));
	}
	forgetOpenedApps(ctx, claimed);
	return ok(claimed);
}

/**
 * The app `ui open` recorded for a newly claimed device id is the previous holder's: drop it, keep the rest. Best
 * effort: the leases are recorded by now, and failing the claim over this would strand them.
 */
function forgetOpenedApps(ctx: CommandContext, claimed: readonly HostClaimed[]): void {
	for (const { lease, existing } of claimed) {
		if (existing) continue;
		try {
			updateState(ctx, lease.resource.id, (state) => {
				if (state.app === undefined) return state;
				const { app: _app, ...rest } = state;
				return rest;
			});
		} catch {
			// `ui logs` still falls back to the whole device when the app is gone
		}
	}
}

/** Host leases grouped by host name, in first-seen order. */
function byHost(leases: readonly HostLease[]): Map<string, HostLease[]> {
	const groups = new Map<string, HostLease[]>();
	for (const l of leases) groups.set(l.resource.host, [...(groups.get(l.resource.host) ?? []), l]);
	for (const group of groups.values())
		group.sort((a, b) => a.resource.remoteLeaseId.localeCompare(b.resource.remoteLeaseId));
	return groups;
}

function stringList(json: unknown, key: string): string[] {
	const v: unknown = typeof json === "object" && json !== null ? Reflect.get(json, key) : undefined;
	return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
}

function expiryNote(lease: HostLease, now: number): string | undefined {
	const at = lease.resource.expiresAt;
	if (at === undefined || at - now > HOST_EXPIRY_WARN_MS) return undefined;
	return `${lease.resource.host}'s session ends in ${formatDuration(Math.max(0, at - now))}: the lease ends with it (host_expired)`;
}

export type HostBeat = {
	notes: string[];
	/** leases the host no longer holds (its gc expired them, or someone released them there) */
	gone: HostLease[];
	/** hosts that could not be reached (or are no longer registered) */
	failed: string[];
};

/**
 * Renew the host leases behind `leases` (others skipped): one `warden heartbeat <ids> --json` per host. A host that
 * can't be reached is a note (the keepalive counts those); an id the host no longer knows is `gone`.
 */
export async function heartbeatHostLeases(ctx: CommandContext, leases: readonly Lease[]): Promise<HostBeat> {
	const notes: string[] = [];
	const gone: HostLease[] = [];
	const failed: string[] = [];
	const now = ctx.now();
	for (const [name, group] of byHost(hostLeases(leases))) {
		const expiring = group.map((l) => expiryNote(l, now)).find((n) => n !== undefined);
		if (expiring) notes.push(expiring);
		const host = lookupHost(ctx, name);
		const ran = host.success
			? await wardenJson(ctx, host.data, ["heartbeat", ...group.map((l) => l.resource.remoteLeaseId), "--json"], {
					timeoutMs: 30_000,
				})
			: host;
		if (!ran.success) {
			notes.push(ran.error);
			failed.push(name);
			continue;
		}
		const unknown = new Set(stringList(ran.data.json, "unknown"));
		gone.push(...group.filter((l) => unknown.has(l.resource.remoteLeaseId)));
	}
	return { notes, gone, failed };
}

export type HostRelease = {
	released: string[];
	notes: string[];
	/** each host that could not release, and why (also worded in `notes`) */
	failed: Array<{ host: string; error: string }>;
	/** with `shutdown`: the devices the hosts shut down (as their `release --json` lists them) */
	shutdown: string[];
	/** those of `shutdown` the hosts then deleted (ephemeral sims) */
	deleted: string[];
	/** the hosts' own notes (e.g. why a device was left running) */
	hostNotes: string[];
};

type HostAnswer = Pick<HostRelease, "released" | "shutdown" | "deleted" | "hostNotes"> & {
	/** the leases that are over there: released, or not known to it any more */
	ended: HostDeviceResource[];
	/** why the others are not */
	error?: string;
};

/** One `warden release <ids> --json [--shutdown]` on host `name` for `group`, and which of them it ended. */
async function releaseOn(
	ctx: CommandContext,
	name: string,
	group: readonly HostDeviceResource[],
	shutdown: boolean
): Promise<HostAnswer> {
	const host = lookupHost(ctx, name);
	const args = ["release", ...group.map((r) => r.remoteLeaseId), "--json", ...(shutdown ? ["--shutdown"] : [])];
	const ran = host.success ? await wardenJson(ctx, host.data, args, { timeoutMs: 60_000 }) : host;
	if (!ran.success) return { released: [], shutdown: [], deleted: [], hostNotes: [], ended: [], error: ran.error };
	const { json, exitCode } = ran.data;
	const released = stringList(json, "released");
	const named = new Set([...released, ...stringList(json, "unknown")]);
	const ended = group.filter((r) => named.has(r.remoteLeaseId));
	return {
		released,
		shutdown: stringList(json, "shutdown"),
		deleted: stringList(json, "deleted"),
		hostNotes: stringList(json, "notes"),
		ended,
		...(ended.length < group.length
			? { error: `${name}: ${remoteFailure(json)?.message ?? `release exited ${exitCode}`}` }
			: {}),
	};
}

/**
 * Release the host leases behind `leases` there: `warden release <ids> --json [--shutdown]` per host; never fatal. Each
 * is recorded as owed before it is asked for, so one the host did not end (unreachable, or this command killed while
 * it waited) is sent again by a later pass (`far-release.ts`). The caller drops the leases here.
 */
export async function releaseHostLeases(
	ctx: CommandContext,
	leases: readonly Lease[],
	opts: { shutdown?: boolean }
): Promise<HostRelease> {
	const released: string[] = [];
	const notes: string[] = [];
	const failed: HostRelease["failed"] = [];
	const shutdown: string[] = [];
	const deleted: string[] = [];
	const hostNotes: string[] = [];
	const store = ctx.store();
	const down = opts.shutdown === true;
	for (const [name, group] of byHost(hostLeases(leases))) {
		const resources = group.map((l) => l.resource);
		store.oweFarReleases(resources, ctx.now(), { shutdown: down });
		const answer = await releaseOn(ctx, name, resources, down);
		store.settleFarReleases(answer.ended);
		store.unsentFarReleases(resources.filter((r) => !answer.ended.includes(r)));
		if (answer.error !== undefined) {
			notes.push(`${answer.error} (released here; ${RETRY_NOTE})`);
			failed.push({ host: name, error: answer.error });
		}
		released.push(...answer.released);
		shutdown.push(...answer.shutdown);
		deleted.push(...answer.deleted);
		hostNotes.push(...answer.hostNotes);
	}
	return { released, notes, failed, shutdown, deleted, hostNotes };
}

/**
 * Send the releases owed to hosts (`far-release.ts`), one `warden release` per host, all hosts at once. A lease the host
 * no longer knows has ended, and so has everything on a host whose session is over (`expiresAt`).
 */
export async function endOnHosts(
	ctx: CommandContext,
	resources: readonly HostDeviceResource[],
	opts: { shutdown: boolean }
): Promise<FarEnd> {
	const now = ctx.now();
	const over = resources.filter((r) => r.expiresAt !== undefined && r.expiresAt <= now);
	const groups = new Map<string, HostDeviceResource[]>();
	for (const r of resources) if (!over.includes(r)) groups.set(r.host, [...(groups.get(r.host) ?? []), r]);
	const answers = await Promise.all([...groups].map(([name, group]) => releaseOn(ctx, name, group, opts.shutdown)));
	return { ended: [...over, ...answers.flatMap((a) => a.ended)], notes: answers.flatMap((a) => a.error ?? []) };
}

/**
 * Drop host leases here that ended without a release, each with a `host_lost` event saying why. An `unreachable` host
 * may still hold them, so their release is recorded for a later pass.
 */
export function loseHostLeases(ctx: CommandContext, leases: readonly HostLease[], reason: HostLostReason): void {
	const store = ctx.store();
	const now = ctx.now();
	store.transaction(() => {
		for (const l of leases) {
			if (store.deleteLeases([l.id]) === 0) continue;
			if (reason === "unreachable") store.queueFarRelease(l, now);
			store.recordEvent({
				at: now,
				type: "host_lost",
				data: { host: l.resource.host, remoteLeaseId: l.resource.remoteLeaseId, reason },
				leaseId: l.id,
				resourceKey: resourceKey(l.resource),
				ownerKey: ownerKey(l.owner),
				...(l.label !== undefined ? { label: l.label } : {}),
			});
		}
	});
}
