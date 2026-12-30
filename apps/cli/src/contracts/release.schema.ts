import { z } from "zod";
import { versionOf } from "./common.schema";

/** One lease `release --all` took, as it was just before. */
const releasedLeaseSchema = z.strictObject({
	leaseId: z.string(),
	/** e.g. `device:ios:<udid>`, `port:8091` */
	resource: z.string(),
	/** who held it, as `warden ls` words it */
	owner: z.string(),
	state: z.enum(["alive", "stale"]),
	label: z.string().optional(),
});

/** `warden release --json`. */
export const releaseSchema = z.strictObject({
	schemaVersion: versionOf("warden.release"),
	released: z.array(z.string()),
	shutdown: z.array(z.string()),
	/** hosted (warden cloud) device ids stopped */
	remoteStopped: z.array(z.string()).optional(),
	/** hosted devices warden cloud had already stopped, and why */
	remoteStopReasons: z.record(z.string(), z.enum(["user", "idle", "credits_exhausted", "error"])).optional(),
	/** host-device lease ids released on their warden host */
	hostReleased: z.array(z.string()).optional(),
	deleted: z.array(z.string()),
	quarantined: z.array(z.string()),
	/** ids / udids that matched no lease (exit 1) */
	unknown: z.array(z.string()),
	notes: z.array(z.string()),
	/** set by `--all`: every lease on the machine was released, whoever held it */
	all: z.literal(true).optional(),
	/** with `--all`: the leases released, and who held each */
	leases: z.array(releasedLeaseSchema).optional(),
});

export type ReleaseJson = z.infer<typeof releaseSchema>;
export type ReleasedLeaseJson = z.infer<typeof releasedLeaseSchema>;
