import { type DeviceResource, type Lease, sameOwner } from "@delacour/warden-core/types";
import { err, ok, type Result } from "@delacour/warden-types/result";
import { resolveOwner } from "../claim-flags";
import type { CommandContext } from "../context";
import { emit, note, reportError } from "../output";
import { openBrowser } from "../remote/browser";
import { type HostLease, hostLeases } from "./claim";
import { type HostView, serveHostView, type ViewDriver } from "./view";

/**
 * `warden view`'s screenshot page: the device in a browser tab on this Mac. A host's device takes frames and input over
 * the same `__driver-serve` channel `warden ui` uses over ssh; a local lease over its own driver. The fallback when the
 * live stream can't connect, and `--browser`. Holds until Ctrl-C or the lease ends; the lease is left as it is.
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
 * False once `lease` is gone; beats it while it lives only when it is the caller's. A lease viewed by id from another
 * terminal (any owner on this Mac may be viewed) lives on its owner's terms, never kept alive by a view.
 */
export function leaseAliveBeat(ctx: CommandContext, lease: ViewLease): boolean {
	const row = ctx.store().getLease(lease.id);
	if (row === undefined) return false;
	if (sameOwner(row.owner, resolveOwner(ctx))) ctx.store().heartbeat([lease.id], ctx.now());
	return true;
}

const SCOPE = "view";
const BEAT_MS = 30_000;

export type ViewHostOptions = {
	watch: boolean;
	json: boolean;
	/** why the live stream is not used (the fallback), in the JSON document */
	reason?: string;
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
		emit(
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
			`${name} on ${where}: ${view.url}\n(Ctrl-C to stop viewing; the lease stays yours)`
		);
		if (!opts.json) await (deps.open ?? openBrowser)(ctx, view.url);
		const why = await hold(ctx, lease, deps);
		if (why === "lease_gone") {
			reportError(ctx, SCOPE, `lease ${lease.id} ended; the view closed`);
			return 11;
		}
		if (!opts.json) note(ctx, `stopped viewing ${name}; lease ${lease.id} is still yours`);
		return 0;
	} finally {
		view?.stop();
		await driver.data.close();
	}
}
