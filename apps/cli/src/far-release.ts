import type { FarRelease } from "@delacour/warden-core/far-releases";
import { processAlive } from "@delacour/warden-core/liveness";
import type { FarResource, HostDeviceResource, RemoteDeviceResource } from "@delacour/warden-core/types";
import type { CommandContext } from "./context";

/** Ends a note about a release that failed: it stays recorded, and a later claim, gc or runner start sends it. */
export const RETRY_NOTE = "will be retried by later claims and warden gc, for up to a day";

/** What a far side said about the releases sent to it: `ended` are done with, each of the rest has a note. */
export type FarEnd = { ended: FarResource[]; notes: string[] };

export type FarReleaseOptions = {
	/** how long the hosted device API may take per device */
	timeoutMs?: number;
};

const describe = (r: FarResource): string =>
	r.kind === "host-device" ? `${r.name} on ${r.host} (${r.remoteLeaseId})` : `hosted device ${r.id}`;

/**
 * Send the far releases that are due (`core/far-releases.ts`): one try each, and one that fails stays recorded for a
 * later pass. Returns a note per failure and per release given up. Never throws for a far side it cannot reach.
 */
export async function sendFarReleases(ctx: CommandContext, opts: FarReleaseOptions = {}): Promise<string[]> {
	const store = ctx.store();
	const { due, gaveUp } = store.takeFarReleases(ctx.now());
	const onHosts = (shutdown: boolean): HostDeviceResource[] =>
		due.flatMap(({ resource: r, shutdown: s }) => (r.kind === "host-device" && s === shutdown ? [r] : []));
	const hosted = due.flatMap(({ resource: r }: FarRelease): RemoteDeviceResource[] =>
		r.kind === "remote-device" ? [r] : []
	);
	const settle = async (sending: readonly FarResource[], send: () => Promise<FarEnd>): Promise<string[]> => {
		if (sending.length === 0) return [];
		let end: FarEnd;
		try {
			end = await send();
		} catch (e) {
			end = { ended: [], notes: [e instanceof Error ? e.message : String(e)] };
		}
		store.settleFarReleases(end.ended);
		store.unsentFarReleases(sending.filter((r) => !end.ended.includes(r)));
		return end.notes;
	};
	const toHosts = (shutdown: boolean) => {
		const resources = onHosts(shutdown);
		return settle(resources, async () => (await import("./hosts/claim")).endOnHosts(ctx, resources, { shutdown }));
	};
	const notes = await Promise.all([
		toHosts(true),
		toHosts(false),
		settle(hosted, async () => (await import("./remote/claim")).endHosted(ctx, hosted, opts.timeoutMs)),
	]);
	return [
		...notes.flat().map((n) => `lease not released there yet: ${n}`),
		...gaveUp.map((r) => `gave up releasing ${describe(r)}: not reached in a day`),
	];
}

/** Drop the expired leases on devices elsewhere, then release them there, with any an earlier pass could not. */
export async function releaseExpiredElsewhere(ctx: CommandContext, opts: FarReleaseOptions = {}): Promise<string[]> {
	ctx.store().reclaimStaleElsewhere(ctx.now(), processAlive);
	return sendFarReleases(ctx, opts);
}
