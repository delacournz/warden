import { leaseEnding } from "@delacour/warden-core/lease-ending";
import { type DeviceResource, type Lease, sameOwner } from "@delacour/warden-core/types";
import { err, ok, type Result } from "@delacour/warden-types/result";
import { resolveOwner } from "../claim-flags";
import type { CommandContext } from "../context";
import { RETRY_NOTE } from "../far-release";
import { emitLine, note, reportError } from "../output";
import { openBrowser } from "../remote/browser";
import { type HostLease, hostLeases } from "./claim";
import { type HostView, serveHostView, type ViewDriver } from "./view";

/**
 * `warden view`'s screenshot page: the device in a browser tab on this Mac. A host's device takes frames and input over
 * the same `__driver-serve` channel `warden ui` uses over ssh; a local lease over its own driver. The fallback when the
 * live stream can't connect, and `--browser`. Holds until Ctrl-C or the lease ends; `warden view` then releases the
 * caller's own host lease unless `--keep` (`releasesOnClose`).
 */

export type LocalLease = Lease & { resource: DeviceResource };
/** A device lease `warden view` can show: a host's device or one on this Mac. */
export type ViewLease = HostLease | LocalLease;

export const isHostLease = (lease: ViewLease): lease is HostLease => lease.resource.kind === "host-device";

function viewLeases(leases: readonly Lease[]): ViewLease[] {
	return leases.filter((l): l is ViewLease => l.resource.kind === "host-device" || l.resource.kind === "device");
}

/** The lease to view: `arg` when it names a device lease (host or local), else the caller's only one. */
export function pickViewLease(ctx: CommandContext, arg: string | undefined): ViewLease | undefined {
	const store = ctx.store();
	if (arg !== undefined) {
		const [byId] = viewLeases([store.getLease(arg)].filter((l): l is Lease => l !== undefined));
		return byId;
	}
	const mine = viewLeases(store.listLeasesByOwner(resolveOwner(ctx)));
	const [only] = mine;
	return only && mine.length === 1 ? only : undefined;
}

/**
 * False once `lease` is gone or its device is being shut down for its release; beats it while it lives only when it is the caller's. A lease viewed by id from another
 * terminal (any owner on this Mac may be viewed) lives on its owner's terms, never kept alive by a view.
 */
export function leaseAliveBeat(ctx: CommandContext, lease: ViewLease): boolean {
	const row = ctx.store().getLease(lease.id);
	if (row === undefined || row.endedByReboot || leaseEnding(ctx.store(), lease.id, ctx.now())) return false;
	if (sameOwner(row.owner, resolveOwner(ctx))) ctx.store().heartbeat([lease.id], ctx.now());
	return true;
}

/**
 * Whether a view that ends with no answer from the close prompt (Ctrl-C, the screenshot page) releases `lease`: only the caller's own lease, and not with `--keep`. A
 * host lease is released by default; a lease on this Mac only with `release` (`--release`). Another terminal's lease
 * viewed by id is always kept.
 */
export function releasesOnClose(ctx: CommandContext, lease: ViewLease, keep: boolean, release = false): boolean {
	if (keep) return false;
	if (!isHostLease(lease) && !release) return false;
	const row = ctx.store().getLease(lease.id);
	return row !== undefined && sameOwner(row.owner, resolveOwner(ctx));
}

/** What a view says it does with the lease (and its device on the host) when it ends with no close prompt (Ctrl-C). */
export function closeHint(releaseOnClose: boolean, shutdownOnClose = false): string {
	if (!releaseOnClose) return "the lease is kept";
	return shutdownOnClose
		? "that releases the lease and shuts the device down on the host; --no-shutdown leaves it running, --keep keeps both"
		: "that releases the lease and leaves the device running; --keep keeps it";
}

const REMOTE_TTL_NOTE =
	"it ends there within its remote TTL (WARDEN_REMOTE_TTL, default 90 s) without this laptop's heartbeat";

/** Added to "shut down <device>" when the shutdown also deleted the sim. */
export const DELETED_NOTE = " and deleted it (ephemeral)";

/**
 * Release a viewed host lease the way `warden release` does, here first and then on the host (`release <remote id>`
 * over ssh, up to 60 s): a second Ctrl-C during the ssh call (it reaches ssh too) leaves only the host's copy, which
 * ends there within its remote TTL (`WARDEN_REMOTE_TTL`, 90 s) without this laptop's heartbeat. Its release stays
 * recorded then, and for an unreachable host, and a later pass sends it (`far-release.ts`).
 */
export async function releaseViewedLease(
	ctx: CommandContext,
	lease: HostLease,
	opts: { shutdown?: boolean } = {}
): Promise<string> {
	const { releaseHostLeases } = await import("./claim");
	const { releaseDevices } = await import("../device-lease");
	const { host, remoteLeaseId } = lease.resource;
	await releaseDevices(ctx, [lease.id]);
	note(
		ctx,
		`released ${lease.id} here; releasing ${remoteLeaseId} on ${host}… (Ctrl-C leaves it to the host: ${REMOTE_TTL_NOTE})`
	);
	const remote = await releaseHostLeases(ctx, [lease], { shutdown: opts.shutdown === true });
	if (remote.released.includes(remoteLeaseId)) {
		const released = `released ${lease.id} here and ${remoteLeaseId} on ${host}`;
		if (opts.shutdown !== true) return released;
		// the host's own `release --shutdown` decides (only a device warden created or this lease booted), and says why not
		if (remote.shutdown.length > 0)
			return `${released}; shut down ${lease.resource.name}${remote.deleted.length > 0 ? DELETED_NOTE : ""}`;
		const why = remote.hostNotes.length > 0 ? remote.hostNotes.join("; ") : "nothing to shut down";
		return `${released}; ${lease.resource.name} left running (${why})`;
	}
	const why = remote.failed[0]?.error ?? `${host} did not release ${remoteLeaseId}`;
	return `released ${lease.id} here; not on ${host} (${why}): ${RETRY_NOTE}`;
}

const SCOPE = "view";
const BEAT_MS = 30_000;

export type ViewHostOptions = {
	watch: boolean;
	json: boolean;
	/** why the live stream is not used (the fallback), in the JSON document */
	reason?: string;
	/** closing releases the lease (`releasesOnClose`): the hints say so, and the caller releases it */
	releaseOnClose?: boolean;
	/** that release also shuts the device down on the host (not `--no-shutdown`): the hints say so */
	shutdownOnClose?: boolean;
};

export type ViewHostDeps = {
	connect?: (ctx: CommandContext, lease: ViewLease) => Promise<Result<ViewDriver & { close: () => Promise<void> }>>;
	open?: (ctx: CommandContext, url: string) => Promise<boolean>;
	/** aborting ends the view (Ctrl-C) */
	signal?: AbortSignal;
	tickMs?: number;
};

/** The caller's host lease to view when `arg` names one, or it is their only device lease of either kind. */
export function pickHostLease(ctx: CommandContext, arg: string | undefined): HostLease | undefined {
	const store = ctx.store();
	if (arg !== undefined) {
		const [byId] = hostLeases([store.getLease(arg)].filter((l): l is Lease => l !== undefined));
		return byId;
	}
	const mine = store.listLeasesByOwner(resolveOwner(ctx));
	const hosts = hostLeases(mine);
	const [only] = hosts;
	return only && hosts.length === 1 ? only : undefined;
}

/**
 * When `warden view` found nothing of the caller's: the host leases in this warden home (any owner, e.g. claimed in
 * another terminal, whose shell owns them) and how to name one. Undefined when there are none.
 */
export function hostLeaseHint(ctx: CommandContext): string | undefined {
	const hosts = hostLeases(ctx.store().listLeases());
	if (hosts.length === 0) return undefined;
	const list = hosts
		.map((l) => `${l.id} (${l.resource.name} on ${l.resource.host}${l.label ? `, label ${l.label}` : ""})`)
		.join(", ");
	return `no device lease of this terminal's to pick; host leases here: ${list}. View one with: warden view <leaseId>`;
}

async function defaultConnect(
	ctx: CommandContext,
	lease: ViewLease
): Promise<Result<ViewDriver & { close: () => Promise<void> }>> {
	if (!isHostLease(lease)) {
		const { uiDriver } = await import("../agent-ui/ui-driver");
		const { id: udid, platform, name } = lease.resource;
		const driver = await uiDriver(ctx, { udid, platform, name, lease, action: "own", source: "lease" });
		return driver.success ? ok(driver.data) : err(driver.error.message);
	}
	const { connectHostDriver } = await import("./driver");
	const driver = await connectHostDriver(ctx, lease);
	return driver.success ? ok(driver.data) : err(driver.error.message);
}

/** Until `signal` aborts or the local lease is gone (released, expired, lost); beats the caller's lease meanwhile. */
async function hold(ctx: CommandContext, lease: ViewLease, deps: ViewHostDeps): Promise<"stopped" | "lease_gone"> {
	const tick = deps.tickMs ?? BEAT_MS;
	for (;;) {
		if (deps.signal?.aborted) return "stopped";
		if (!leaseAliveBeat(ctx, lease)) return "lease_gone";
		await new Promise<void>((resolve) => {
			const timer = setTimeout(resolve, tick);
			deps.signal?.addEventListener(
				"abort",
				() => {
					clearTimeout(timer);
					resolve();
				},
				{ once: true }
			);
		});
	}
}

export async function viewHost(
	ctx: CommandContext,
	lease: ViewLease,
	opts: ViewHostOptions,
	deps: ViewHostDeps = {}
): Promise<number> {
	const { name } = lease.resource;
	const host = isHostLease(lease) ? lease.resource.host : undefined;
	const where = host ?? "this Mac";
	const driver = await (deps.connect ?? defaultConnect)(ctx, lease);
	if (!driver.success) {
		reportError(ctx, SCOPE, driver.error);
		return 1;
	}
	let view: HostView | undefined;
	try {
		view = serveHostView({
			driver: driver.data,
			title: host ? `${name} · ${host} · warden` : `${name} · warden`,
			watch: opts.watch,
		});
		emitLine(
			ctx,
			opts.json,
			{
				leaseId: lease.id,
				...(host ? { host } : {}),
				mode: "browser",
				url: view.url,
				watch: opts.watch,
				...(opts.reason ? { reason: opts.reason } : {}),
			},
			`${name} on ${where}: ${view.url}\n(Ctrl-C to stop viewing; ${closeHint(opts.releaseOnClose === true, opts.shutdownOnClose === true)})`
		);
		if (!opts.json) await (deps.open ?? openBrowser)(ctx, view.url);
		const why = await hold(ctx, lease, deps);
		if (why === "lease_gone") {
			reportError(ctx, SCOPE, `lease ${lease.id} ended; the view closed`);
			return 11;
		}
		if (!opts.json && !opts.releaseOnClose) note(ctx, `stopped viewing ${name}; lease ${lease.id} is kept`);
		return 0;
	} finally {
		view?.stop();
		await driver.data.close();
	}
}
