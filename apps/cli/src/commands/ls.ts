import { formatDuration } from "@delacour/warden-core/duration";
import { HOST_OWNER_ENV, parseHostOwner } from "@delacour/warden-core/hosts/registry";
import { isLeaseAlive, processAlive } from "@delacour/warden-core/liveness";
import { ownerTag } from "@delacour/warden-core/store";
import {
	describeOwner,
	type HostOwner,
	type Lease,
	type Owner,
	ownerLocation,
	type Resource,
	sameOwner,
} from "@delacour/warden-core/types";
import { defineCommand } from "../command";
import type { CommandContext } from "../context";
import { emit, plural, table } from "../output";
import type { StopReason } from "../remote/api.types";

export function describeResource(resource: Resource): string {
	switch (resource.kind) {
		case "device":
			return `${resource.platform} ${resource.name} (${resource.id})${resource.physical ? " [physical]" : ""}`;
		case "port":
			return `port ${resource.port}`;
		case "build":
			return `build ${resource.key}`;
		case "remote-device":
			return `remote ${resource.platform} ${resource.name} (${resource.id})`;
		case "host-device":
			return `${resource.platform} ${resource.name} (${resource.id}) on ${resource.host}`;
	}
}

/** Remote leases only: why warden cloud stopped their devices (the module loads only when there are some). */
async function stopReasons(ctx: CommandContext, leases: readonly Lease[]): Promise<Record<string, StopReason>> {
	if (!leases.some((l) => l.resource.kind === "remote-device")) return {};
	return (await import("../remote/claim")).remoteStopReasons(ctx, leases);
}

/** The host a lease's device is on: a warden host's name, else this machine (empty). */
function hostOf(resource: Resource): string {
	return resource.kind === "host-device" ? resource.host : "";
}

/** Another owner's lease as `__host-serve` shows it: a short stable hash in place of every id. */
type OtherOwner = { kind: "other"; id: string };
type ListedOwner = Owner | OtherOwner;
type ListedLease = Omit<Lease, "owner" | "pid"> & { owner: ListedOwner; pid?: number; mine?: boolean };

/**
 * Who asks. `served` = run by `__host-serve` (`WARDEN_HOST_OWNER` set); `owner` absent when that value does not parse,
 * which still redacts everything (fail closed) and marks nothing as the caller's.
 */
type Caller = { served: false } | { served: true; owner?: HostOwner };

function callerOf(env: Record<string, string | undefined>): Caller {
	const raw = env[HOST_OWNER_ENV];
	if (raw === undefined || raw === "") return { served: false };
	const owner = parseHostOwner(raw);
	return owner ? { served: true, owner } : { served: true };
}

/**
 * What one lease shows. Run locally: the lease as stored. Served over `__host-serve`: `mine` on every lease, and
 * another owner's lease loses its owner (→ `OtherOwner`) and its pid.
 */
function present(lease: Lease, caller: Caller): ListedLease {
	if (!caller.served) return lease;
	if (caller.owner !== undefined && sameOwner(lease.owner, caller.owner)) return { ...lease, mine: true };
	const { pid: _pid, owner, ...rest } = lease;
	return { ...rest, owner: { kind: "other", id: ownerTag(owner) }, mine: false };
}

function describeListed(owner: ListedOwner): string {
	return owner.kind === "other" ? `other ${owner.id}` : describeOwner(owner);
}

function locationOf(owner: ListedOwner): string | undefined {
	return owner.kind === "other" ? undefined : ownerLocation(owner);
}

async function list(ctx: CommandContext, json: boolean, hostsOnly: boolean): Promise<number> {
	const { color } = ctx.ui;
	const now = ctx.now();
	const stored = ctx
		.store()
		.listLeases()
		.filter((l) => !hostsOnly || l.resource.kind === "host-device");
	const showHost = stored.some((l) => l.resource.kind === "host-device");
	const reasons = await stopReasons(ctx, stored);
	const caller = callerOf(ctx.env);
	const leases = stored.map((lease) => {
		const stopReason = lease.resource.kind === "remote-device" ? reasons[lease.resource.id] : undefined;
		return {
			...present(lease, caller),
			state: isLeaseAlive(lease, now, processAlive) ? "alive" : "stale",
			...(stopReason ? { stopReason } : {}),
		};
	});
	const rows = leases.map((l) => [
		l.id,
		...(showHost ? [hostOf(l.resource)] : []),
		describeResource(l.resource),
		l.stopReason
			? color.yellow(`stop_reason: ${l.stopReason}`)
			: l.state === "alive"
				? color.green(l.state)
				: color.yellow(l.state),
		describeListed(l.owner),
		locationOf(l.owner) ?? "",
		l.label ?? "",
		formatDuration(now - l.acquiredAt),
		`${formatDuration(now - l.heartbeatAt)} ago`,
	]);
	const text =
		leases.length === 0
			? color.dim("no leases")
			: table(
					ctx,
					[
						"LEASE",
						...(showHost ? ["HOST"] : []),
						"RESOURCE",
						"STATE",
						"OWNER",
						"REPO/WORKTREE",
						"LABEL",
						"AGE",
						"HEARTBEAT",
					],
					rows,
					{ column: showHost ? 5 : 4, keep: "end" }
				);
	const stale = leases.filter((l) => l.state === "stale").length;
	const detail = `${plural(leases.length, "lease")}${stale > 0 ? ` · ${stale} stale` : ""}`;
	emit(ctx, json, { leases }, text, { scope: "ls", detail });
	return 0;
}

export const lsCommand = defineCommand({
	name: "ls",
	group: "Lease",
	summary: "list leases (resource, state, owner, repo/worktree, age, heartbeat)",
	register: (cmd, ctx, done) => {
		cmd
			.option("--hosts", "only leases on warden hosts (claim --host)")
			.option("--json", "machine-readable output")
			.action(async (opts) => done(await list(ctx, opts.json === true, opts.hosts === true)));
	},
});
