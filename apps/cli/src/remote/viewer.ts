import type { Lease } from "@delacour/warden-core/types";
import { type AsyncResult, err, ok, type Result } from "@delacour/warden-types/result";
import { resolveOwner } from "../claim-flags";
import type { CommandContext } from "../context";
import { warn } from "../output";
import { closeChoice, launchViewer, type ViewerEvent } from "../viewer/launch";
import type { ViewerScope } from "./api.types";
import { heartbeatRemoteLeases, leasePin } from "./claim";
import { authedApi } from "./session";

/**
 * The viewer's `provider` session for a hosted device (warden cloud): mint a device-scoped token, hand it to the
 * desktop viewer (`viewer/launch.ts`) on stdin, refresh it while the window is open. Locating and downloading the
 * viewer is `viewer/locate.ts` / `viewer/ensure.ts`.
 */

/** How often an attached viewer gets a fresh token, the hosted device a heartbeat and the local lease a renewal. */
export const REFRESH_MS = 60_000;
/** TTL of the one token a detached viewer lives on (the server's maximum). */
export const DETACHED_TTL_S = 1_800;

type RemoteLease = Lease & { resource: Extract<Lease["resource"], { kind: "remote-device" }> };

function isRemote(lease: Lease): lease is RemoteLease {
	return lease.resource.kind === "remote-device";
}

/**
 * The remote lease to view: `arg` (a lease id or a remote device id), or with no argument the caller's only
 * remote-device lease. Errors name what to do when there is none or several.
 */
export function pickRemoteLease(ctx: CommandContext, arg: string | undefined): Result<RemoteLease> {
	const store = ctx.store();
	if (arg !== undefined) {
		const byId = store.getLease(arg);
		if (byId)
			return isRemote(byId) ? ok(byId) : err(`lease ${arg} is not a remote device (see: warden claim ios --remote)`);
		const byRemote = store.listLeases().filter((l): l is RemoteLease => isRemote(l) && l.resource.id === arg);
		const [first] = byRemote;
		if (first && byRemote.length === 1) return ok(first);
		return err(`no remote device lease for ${arg} (see: warden ls)`);
	}
	const mine = store.listLeasesByOwner(resolveOwner(ctx)).filter(isRemote);
	const [only] = mine;
	if (only && mine.length === 1) return ok(only);
	if (!only) return err("no remote device lease; claim one with: warden claim ios --remote");
	return err(
		`${mine.length} remote device leases; pick one: ${mine.map((l) => `${l.id} (${l.resource.name})`).join(", ")}`
	);
}

export type OpenViewerInput = {
	/** the viewer executable, from `ensureViewer` */
	binary: string;
	lease: Lease;
	scope: ViewerScope;
	/**
	 * write one token and walk away: no refresh, no heartbeats, the lease TTL applies. The first stdin line says
	 * `detached: true`, so the viewer outlives the closed stdin and exits when that token expires.
	 */
	detach: boolean;
	/** aborts to close the viewer (Ctrl+C): stdin is closed, then the process is killed after `CLOSE_GRACE_MS` */
	signal?: AbortSignal;
};

/** `release`: the user chose Shut down when closing the window, so the caller stops the device and ends the lease. */
export type ViewerOutcome = {
	exitCode: number;
	events: ViewerEvent[];
	pid: number;
	detached: boolean;
	release: boolean;
};

/** Everything but the sealed token: warden's own bearer must not reach the viewer through the environment. */
function viewerEnv(env: Readonly<Record<string, string | undefined>>): Record<string, string | undefined> {
	const { WARDEN_TOKEN: _token, ...rest } = env;
	return rest;
}

/** `url` when it is an https URL: the only kind the viewer's Top up button may open. */
function httpsUrl(url: string): string | undefined {
	try {
		return new URL(url).protocol === "https:" ? url : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Open the viewer window on a hosted device. The device-scoped token goes in over stdin (never argv or env), and
 * while the window is open a fresh one is written every minute along with a heartbeat for the hosted device and
 * the local lease. Resolves when the viewer exits, or at once for `detach`.
 */
export async function openViewer(ctx: CommandContext, input: OpenViewerInput): AsyncResult<ViewerOutcome> {
	const { lease, scope, detach } = input;
	if (!isRemote(lease)) return err(`lease ${lease.id} is not a remote device`);
	const { id: deviceId, name, platform } = lease.resource;
	const authed = authedApi(ctx, leasePin(lease));
	if (!authed.success) return authed;
	const { api, apiUrl } = authed.data;
	const [minted, billing] = await Promise.all([
		api.viewerToken(deviceId, scope, detach ? DETACHED_TTL_S : undefined),
		api.getBilling(),
	]);
	const billingUrl = billing.success ? httpsUrl(billing.data.billingUrl) : undefined;
	if (!minted.success) return err(`viewer token for ${deviceId}: ${minted.error.message}`);

	const opened = launchViewer(ctx, {
		binary: input.binary,
		env: viewerEnv(ctx.env),
		detach,
		...(input.signal ? { signal: input.signal } : {}),
		firstLine: JSON.stringify({
			apiUrl,
			deviceId,
			token: minted.data.token,
			expiresAt: minted.data.expiresAt,
			scope,
			title: `${name} · warden`,
			platform,
			detached: detach,
			...(billingUrl ? { billingUrl } : {}),
		}),
	});
	if (!opened.success) return opened;
	const launched = opened.data;

	if (launched.detached) {
		ctx.store().heartbeat([lease.id], ctx.now());
		return ok({ exitCode: 0, events: launched.events, pid: launched.pid, detached: true, release: false });
	}

	const sleep = ctx.sleep ?? ((ms: number) => Bun.sleep(ms));
	const refresh = (async () => {
		while (launched.isOpen()) {
			await Promise.race([sleep(REFRESH_MS), launched.exited]);
			if (!launched.isOpen()) return;
			const next = await api.viewerToken(deviceId, scope);
			if (!launched.isOpen()) return;
			if (next.success) launched.writeLine(JSON.stringify({ token: next.data.token, expiresAt: next.data.expiresAt }));
			else warn(ctx, `viewer token refresh failed: ${next.error.message}`);
			for (const note of await heartbeatRemoteLeases(ctx, [lease])) warn(ctx, note);
			ctx.store().heartbeat([lease.id], ctx.now());
		}
	})();

	const exitCode = await launched.exited;
	await refresh;
	return ok({
		exitCode,
		events: launched.events,
		pid: launched.pid,
		detached: false,
		release: closeChoice(launched.events) === "shutdown",
	});
}
