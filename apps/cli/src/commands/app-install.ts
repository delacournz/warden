import { basename, resolve } from "node:path";
import { type AppArtifact, deviceBuildError, readArtifact } from "@delacour/warden-core/builds/artifact";
import { forgetInstall } from "@delacour/warden-core/builds/cache";
import { installArtifact } from "@delacour/warden-core/builds/install";
import { wardenHome } from "@delacour/warden-core/store";
import { isPhysicalIosId, type Lease, type Owner, type Platform, sameOwner } from "@delacour/warden-core/types";
import { err, ok, type Result } from "@delacour/warden-types/result";
import { parsePlatform, resolveOwner } from "../claim-flags";
import type { CommandContext, FailureExtra } from "../context";
import type { AppInstallJson } from "../contracts/app.schema";
import { SCHEMA_VERSIONS } from "../contracts/versions";
import { type DeviceLeaseError, ensureCallerLease } from "../device-lease";
import { hostLeaseFor } from "../hosts/app";
import type { HostLease } from "../hosts/claim";
import { emit, heading, reportError } from "../output";
import { withSpinner } from "../spinner-context";
import type { AppDeps } from "./app";

/**
 * `app install <path>` (and `app ensure --artifact <path>`): a prebuilt `.app` / `.apk` onto a device the caller leases,
 * here or on a host, with no project, config or fingerprint.
 */
export type InstallOpts = { udid?: string; lease?: string; json?: true };

type LeaseCode = DeviceLeaseError["code"] | "lease_not_found";

/**
 * A lease problem exits 2 (as `warden ui`) with its code leading the message; `usage` (wrong flags or not an app) and
 * everything else exit 1.
 */
type Refusal = { message: string; code?: LeaseCode | "usage" };

type Target = { platform: Platform; deviceId: string; leaseId: string } & (
	| { where: "local"; physical: boolean }
	| { where: "host"; lease: HostLease; physical: boolean }
);

const refusal = (message: string, code?: Refusal["code"]): Result<never, Refusal> => ({
	success: false,
	error: {
		message: code === undefined || code === "usage" ? message : `${code}: ${message}`,
		...(code ? { code } : {}),
	},
});

const hosted = (id: string): Result<never, Refusal> =>
	refusal(`lease ${id} is a hosted device: app install does not reach hosted devices yet`);

/** The caller's local device lease that `--lease` / `--udid` names, checked (and heartbeated) like `warden ui` does. */
function localTarget(
	ctx: CommandContext,
	deps: AppDeps,
	owner: Owner,
	platform: Platform,
	deviceId: string
): Result<Target, Refusal> {
	const held = ensureCallerLease(ctx.store(), owner, platform, deviceId, {
		now: ctx.now(),
		pidAlive: deps.pidAlive,
		claim: false,
		label: "app install",
		home: wardenHome(ctx.env),
	});
	if (!held.success)
		return { success: false, error: { ...held.error, message: `${held.error.code}: ${held.error.message}` } };
	const { lease } = held.data;
	const resource = lease.resource;
	const physical =
		(resource.kind === "device" && resource.physical !== undefined) ||
		(platform === "ios" && isPhysicalIosId(deviceId));
	return ok({ where: "local", platform, deviceId, leaseId: lease.id, physical });
}

function hostTarget(lease: HostLease): Target {
	const { platform, id } = lease.resource;
	return {
		where: "host",
		lease,
		platform,
		deviceId: id,
		leaseId: lease.id,
		physical: platform === "ios" && isPhysicalIosId(id),
	};
}

/** `--lease <id>` that is not one of the caller's host leases. */
function byLease(ctx: CommandContext, deps: AppDeps, owner: Owner, id: string): Result<Target, Refusal> {
	const lease: Lease | undefined = ctx.store().getLease(id);
	if (lease === undefined) return refusal(`no device lease ${id}`, "lease_not_found");
	const resource = lease.resource;
	if (resource.kind === "remote-device") return hosted(id);
	if (resource.kind === "host-device") {
		return refusal(`lease ${id} is someone else's (a device on ${resource.host})`, "device_foreign");
	}
	if (resource.kind !== "device") return refusal(`lease ${id} is not a device lease`, "lease_not_found");
	// an expired lease of another owner reads as unleased below; a live one as foreign
	return localTarget(ctx, deps, owner, resource.platform, resource.id);
}

/** `--udid` of a device that is not on this machine: the caller's hosted one, or another owner's on a host. */
function notHere(leases: readonly Lease[], owner: Owner, udid: string): Result<never, Refusal> | undefined {
	for (const l of leases) {
		const resource = l.resource;
		if (resource.kind === "remote-device" && resource.id === udid && sameOwner(l.owner, owner)) return hosted(l.id);
		if (resource.kind === "host-device" && resource.id === udid && !sameOwner(l.owner, owner)) {
			return refusal(`device ${udid} on ${resource.host} is leased by someone else`, "device_foreign");
		}
	}
	return undefined;
}

/**
 * An emulator serial repeats across machines: a `--udid` naming more than one of the caller's devices (here, on hosts)
 * is refused rather than guessed.
 */
function ambiguousUdid(ctx: CommandContext, owner: Owner, udid: string): Result<never, Refusal> | undefined {
	const matches = ctx
		.store()
		.listLeasesByOwner(owner)
		.flatMap(({ id, resource }) => {
			if (resource.kind === "device" && resource.id === udid) return [`${id} (this machine)`];
			return resource.kind === "host-device" && resource.id === udid ? [`${id} (on ${resource.host})`] : [];
		});
	return matches.length > 1
		? refusal(`--udid ${udid} matches several of your leases: ${matches.join(", ")}: pass --lease <id>`, "usage")
		: undefined;
}

/** The device `--udid` / `--lease` names, only when the caller leases it. */
function resolveTarget(
	ctx: CommandContext,
	deps: AppDeps,
	opts: InstallOpts,
	fallback: Platform
): Result<Target, Refusal> {
	const owner = resolveOwner(ctx);
	const ambiguous = opts.udid === undefined ? undefined : ambiguousUdid(ctx, owner, opts.udid);
	if (ambiguous) return ambiguous;
	const onHost = hostLeaseFor(ctx, owner, opts);
	if (onHost) return ok(hostTarget(onHost));
	if (opts.lease !== undefined) return byLease(ctx, deps, owner, opts.lease);
	const udid = opts.udid ?? "";
	const leases = ctx.store().listLeases();
	const local = leases.flatMap((l) => (l.resource.kind === "device" && l.resource.id === udid ? [l.resource] : []));
	const [known] = local;
	if (known === undefined) {
		const elsewhere = notHere(leases, owner, udid);
		if (elsewhere) return elsewhere;
	}
	// the lease says which platform the device is; an unleased one is refused under the artifact's
	return localTarget(ctx, deps, owner, known?.platform ?? fallback, udid);
}

/** Everything that can be refused is refused here, before a byte is uploaded or a device is touched. */
function check(ctx: CommandContext, artifact: AppArtifact, target: Target): string | undefined {
	const name = basename(artifact.path);
	if (artifact.platform !== target.platform) {
		return `${name} is an ${artifact.platform} app, but ${target.deviceId} is an ${target.platform} device`;
	}
	const build = deviceBuildError(artifact, target.physical);
	if (build !== undefined) return build;
	// off macOS there is no plutil to read it with: a host's device still takes the build
	const mac = (ctx.os ?? process.platform) === "darwin";
	return mac && artifact.platform === "ios" && artifact.bundleId === undefined
		? `${name}: no CFBundleIdentifier in Info.plist (not an iOS app build)`
		: undefined;
}

async function send(
	ctx: CommandContext,
	deps: AppDeps,
	artifact: AppArtifact,
	target: Target
): Promise<Result<AppInstallJson>> {
	const base = {
		schemaVersion: SCHEMA_VERSIONS["warden.app.install"],
		appPath: artifact.path,
		platform: artifact.platform,
		...(artifact.bundleId !== undefined ? { bundleId: artifact.bundleId } : {}),
		leaseId: target.leaseId,
		deviceId: target.deviceId,
		installed: true as const,
	};
	if (target.where === "host") {
		const install = deps.installOnHost ?? (await import("../hosts/install")).installOnHost;
		const sent = await install(ctx, target.lease, artifact.path);
		return sent.success ? ok({ ...base, host: target.lease.resource.host, hostPath: sent.data }) : sent;
	}
	const done = await installArtifact(
		{ exec: ctx.exec, env: ctx.env },
		{ platform: target.platform, deviceId: target.deviceId, ...(target.physical ? { physical: true } : {}) },
		artifact.path,
		artifact.bundleId
	);
	// the build `app ensure` recorded is not what is there now (nor surely after a failure): the next ensure installs
	if (artifact.bundleId !== undefined) {
		forgetInstall(ctx.store(), target.platform, target.deviceId, artifact.bundleId);
	}
	return done.success ? ok(base) : err(done.error);
}

type Planned = { artifact: AppArtifact; target: Target };

/** Read the artifact and find the leased device for it: every refusal happens here, before anything is sent. */
async function plan(
	ctx: CommandContext,
	deps: AppDeps,
	path: string,
	opts: InstallOpts,
	platformArg: string | undefined
): Promise<Result<Planned, Refusal>> {
	if ((opts.udid === undefined) === (opts.lease === undefined)) {
		return refusal("pass exactly one of --udid <udid> or --lease <id>: the device you claimed", "usage");
	}
	const wanted = platformArg === undefined ? undefined : parsePlatform(platformArg);
	if (wanted && !wanted.success) return refusal(wanted.error);
	const read = await readArtifact(ctx.exec, resolve(ctx.cwd, path), ctx.env);
	if (!read.success) return refusal(read.error, "usage");
	const artifact = read.data;
	if (wanted?.success && wanted.data !== artifact.platform) {
		return refusal(`${basename(artifact.path)} is an ${artifact.platform} app, not ${wanted.data}`);
	}
	const target = resolveTarget(ctx, deps, opts, artifact.platform);
	if (!target.success) return target;
	const refused = check(ctx, artifact, target.data);
	return refused === undefined ? ok({ artifact, target: target.data }) : refusal(refused);
}

/** Install the artifact at `path` on the leased device; `platformArg` (of `app ensure`) must agree with the artifact. */
export async function installCmd(
	ctx: CommandContext,
	deps: AppDeps,
	sub: "install" | "ensure",
	path: string,
	opts: InstallOpts,
	platformArg?: string
): Promise<number> {
	const fail = (message: string, exit = 1, extra?: FailureExtra): number => {
		reportError(ctx, `app ${sub}`, message, extra);
		return exit;
	};
	const planned = await plan(ctx, deps, path, opts, platformArg);
	if (!planned.success) {
		const { code, message } = planned.error;
		if (code === "usage") return fail(message, 1, { code });
		if (code !== undefined) ctx.failure?.classify?.(code);
		return fail(message, code === undefined ? 1 : 2);
	}
	const { artifact, target } = planned.data;
	const name = basename(artifact.path);
	const host = target.where === "host" ? target.lease.resource.host : undefined;
	const where = host === undefined ? target.deviceId : `${target.deviceId} (${host})`;
	if (!opts.json) {
		heading(ctx, `app ${sub}`, `${target.platform} · ${target.deviceId}${host ? ` on ${host}` : ""}`);
	}
	const res = await withSpinner(ctx, `installing ${name} on ${where}…`, async (sctx, spinner) => {
		const result = await send(sctx, deps, artifact, target);
		if (result.success) spinner.succeed(`${name} installed on ${where}`);
		else spinner.fail(`${name} not installed on ${where}`);
		return result;
	});
	if (!res.success) return fail(res.error);
	const id = artifact.bundleId === undefined ? "" : ` (${artifact.bundleId})`;
	emit(ctx, opts.json === true, res.data, `${ctx.ui.color.green("installed")} ${name}${id} on ${where}`);
	return 0;
}
