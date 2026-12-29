import { isLeaseAlive, type PidAlive } from "@delacour/warden-core/liveness";
import { type DeviceResource, isPhysicalIosId, type Lease, type Owner, sameOwner } from "@delacour/warden-core/types";
import { ok, type Result } from "@delacour/warden-types/result";
import { borrowHint, type UiDevice } from "../agent-ui/device";
import type { CommandContext } from "../context";
import { isBorrowable } from "../device-lease";
import type { EmbedError, OpenRequest, ViewableLease } from "./types";

const alive = (ctx: CommandContext, lease: Lease, pidAlive: PidAlive) => isLeaseAlive(lease, ctx.now(), pidAlive);

function refuse(code: EmbedError["code"], message: string): { success: false; error: EmbedError } {
	return { success: false, error: { code, message } };
}

/** The device of a lease this machine can stream, or why it cannot. */
function streamable(lease: Lease): Result<DeviceResource, EmbedError> {
	const { resource } = lease;
	switch (resource.kind) {
		case "device":
			return resource.platform === "ios" && isPhysicalIosId(resource.id)
				? refuse("UNSUPPORTED", `${resource.id} is a physical iPhone: live streaming is simulators only`)
				: ok(resource);
		case "host-device":
			return refuse(
				"UNSUPPORTED",
				`lease ${lease.id} is a device on ${resource.host}: only devices on this machine stream here`
			);
		case "remote-device":
			return refuse("UNSUPPORTED", `lease ${lease.id} is a hosted device: only devices on this machine stream here`);
		default:
			return refuse("UNSUPPORTED", `lease ${lease.id} is not a device lease`);
	}
}

/**
 * The device behind `leaseId` when it is `owner`'s, alive and on this machine. Ownership is checked before anything
 * else about the lease, and no owner matches none. `force` also takes a lease a user's shell holds, as `warden ui
 * --force` does: borrowed, so its holder keeps it. Leases are shared fairly between one user's agents this way; it is
 * not a security boundary.
 */
export function openableDevice(
	ctx: CommandContext,
	leaseId: string,
	owner: Owner | undefined,
	pidAlive: PidAlive,
	{ force = false }: Pick<OpenRequest, "force"> = {}
): Result<UiDevice, EmbedError> {
	const lease = ctx.store().getLease(leaseId);
	if (lease === undefined) return refuse("NO_LEASE", `no lease ${leaseId}`);
	const own = owner !== undefined && sameOwner(lease.owner, owner);
	const borrowable = !own && owner !== undefined && isBorrowable(lease, owner);
	if (!own && !(borrowable && force)) {
		const { resource } = lease;
		const hint =
			borrowable && resource.kind === "device" && alive(ctx, lease, pidAlive)
				? ` (${borrowHint(leaseId, resource.platform, owner)})`
				: "";
		return refuse(
			"NOT_OWNER",
			`lease ${leaseId} is not yours: a view opens only devices its own session leased${hint}`
		);
	}
	if (!alive(ctx, lease, pidAlive)) return refuse("LEASE_GONE", `lease ${leaseId} has expired`);
	const device = streamable(lease);
	if (!device.success) return device;
	const { id: udid, platform, name } = device.data;
	return ok({ udid, platform, name, lease, action: own ? "own" : "borrowed", source: "lease" });
}

export function viewableLeases(ctx: CommandContext, owner: Owner | undefined, pidAlive: PidAlive): ViewableLease[] {
	if (owner === undefined) return [];
	return ctx
		.store()
		.listLeasesByOwner(owner)
		.filter((lease) => alive(ctx, lease, pidAlive))
		.flatMap((lease) => {
			const device = streamable(lease);
			if (!device.success) return [];
			const { id: udid, platform, name } = device.data;
			return [{ leaseId: lease.id, platform, udid, name }];
		});
}

export type LeaseWatch = {
	/** why the lease is over, or undefined while it lives */
	gone(): "released" | "expired" | undefined;
	/** keep the lease alive (its owner is watching) */
	beat(): void;
};

/** Watches one lease. A row that vanished counts as expired when it had run out by then (gc swept it). */
export function watchLease(ctx: CommandContext, lease: Lease, pidAlive: PidAlive): LeaseWatch {
	let last = lease;
	return {
		gone() {
			const row = ctx.store().getLease(lease.id);
			if (row !== undefined) last = row;
			if (!alive(ctx, last, pidAlive)) return "expired";
			return row === undefined ? "released" : undefined;
		},
		beat() {
			ctx.store().heartbeat([lease.id], ctx.now());
		},
	};
}
