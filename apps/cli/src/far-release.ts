import { processAlive } from "@delacour/warden-core/liveness";
import type { FarResource, HostDeviceResource, RemoteDeviceResource } from "@delacour/warden-core/types";
import type { CommandContext } from "./context";

/** What a far side said about the releases sent to it: `ended` are done with, each of the rest has a note. */
export type FarEnd = { ended: FarResource[]; notes: string[] };

export type FarReleaseOptions = {
	/** how long the hosted device API may take per device */
	timeoutMs?: number;
};

const describe = (r: FarResource): string =>
	r.kind === "host-device" ? `${r.name} on ${r.host} (${r.remoteLeaseId})` : `hosted device ${r.id}`;

const NOTHING: FarEnd = { ended: [], notes: [] };

/**
 * Send the far releases that are due (`core/far-releases.ts`): one try each, and one that fails stays recorded for a
 * later pass. Returns a note per failure and per release given up. Never throws for a far side it cannot reach.
 */
export async function sendFarReleases(ctx: CommandContext, opts: FarReleaseOptions = {}): Promise<string[]> {
	const store = ctx.store();
	const { due, gaveUp } = store.takeFarReleases(ctx.now());
	const onHosts = due.filter((r): r is HostDeviceResource => r.kind === "host-device");
	const hosted = due.filter((r): r is RemoteDeviceResource => r.kind === "remote-device");
	const settle = async (sent: Promise<FarEnd>): Promise<string[]> => {
		try {
			const { ended, notes } = await sent;
			store.settleFarReleases(ended);
			return notes;
		} catch (e) {
			return [e instanceof Error ? e.message : String(e)];
		}
	};
	const notes = await Promise.all([
		settle(onHosts.length > 0 ? (await import("./hosts/claim")).endOnHosts(ctx, onHosts) : Promise.resolve(NOTHING)),
		settle(
			hosted.length > 0
				? (await import("./remote/claim")).endHosted(ctx, hosted, opts.timeoutMs)
				: Promise.resolve(NOTHING)
		),
	]);
	return [
		...notes.flat().map((n) => `expired lease not released there yet: ${n}`),
		...gaveUp.map((r) => `gave up releasing ${describe(r)}: not reached in a day`),
	];
}

/** Drop the expired leases on devices elsewhere, then release them there, with any an earlier pass could not. */
export async function releaseExpiredElsewhere(ctx: CommandContext, opts: FarReleaseOptions = {}): Promise<string[]> {
	ctx.store().reclaimStaleElsewhere(ctx.now(), processAlive);
	return sendFarReleases(ctx, opts);
}
