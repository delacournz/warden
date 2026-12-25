import { z } from "zod";
import { platformSchema, versionOf } from "./common.schema";

const ensureBase = {
	schemaVersion: versionOf("warden.app.ensure"),
	/** the cached `.app` / `.apk` ("" only when already installed and the cache no longer has it) */
	appPath: z.string(),
	hash: z.string(),
	source: z.enum(["installed", "cache", "eas", "build"]),
	/** the app is on the device at `hash` (false when no device was given) */
	installed: z.boolean(),
};

const kindName = z.enum(["dev", "simulator", "release"]);

/** `warden app ensure --json`: without `--kind`, or with the kind that was built and what was asked for. */
export const appEnsureSchema = z.union([
	z.strictObject(ensureBase),
	z.strictObject({
		...ensureBase,
		kind: z.literal("simulator"),
		requestedKind: kindName,
		jsKey: z.string(),
		baseHash: z.string(),
		reused: z.boolean(),
		bundleMs: z.number().optional(),
		fromBase: z.literal(true).optional(),
	}),
	z.strictObject({
		...ensureBase,
		kind: z.enum(["dev", "release"]),
		requestedKind: kindName,
		fallbackReason: z.string().optional(),
	}),
]);

export type AppEnsureJson = z.infer<typeof appEnsureSchema>;

const installBase = {
	schemaVersion: versionOf("warden.app.install"),
	/** the artifact installed, absolute, on this machine */
	appPath: z.string(),
	platform: platformSchema,
	/** read from the artifact; absent when this machine cannot (no `plutil` / `aapt2`) */
	bundleId: z.string().optional(),
	leaseId: z.string(),
	deviceId: z.string(),
	installed: z.literal(true),
};

/** `warden app install --json` (and `app ensure --artifact --json`): on a device here, or on a host's. */
export const appInstallSchema = z.union([
	z.strictObject(installBase),
	z.strictObject({ ...installBase, host: z.string(), hostPath: z.string() }),
]);

export type AppInstallJson = z.infer<typeof appInstallSchema>;
