import { abiForArch, WARDEN_ANDROID_ABI_ENV } from "@delacour/warden-core/builds/android-abi";
import type { EnsureResult } from "@delacour/warden-core/builds/resolve";
import type { Owner } from "@delacour/warden-core/types";
import { err, ok, type Result } from "@delacour/warden-types/result";
import type { CommandContext } from "../context";
import { type HostLease, hostLeases } from "./claim";
import { installOnHost } from "./install";

/** The caller's host lease that `--lease <id>` / `--udid <udid>` names, if they name one. */
export function hostLeaseFor(
	ctx: CommandContext,
	owner: Owner,
	flags: { lease?: string; udid?: string }
): HostLease | undefined {
	if (flags.lease === undefined && flags.udid === undefined) return undefined;
	return hostLeases(ctx.store().listLeasesByOwner(owner)).find(
		(l) => l.id === flags.lease || (flags.udid !== undefined && l.resource.id === flags.udid)
	);
}

export type HostEnsured = EnsureResult & { host: string; hostPath: string };

export type HostEnsureDeps = {
	/**
	 * the build for this project and platform, resolved into the cache here (never installed), with `ctx`: the caller's,
	 * its env carrying `WARDEN_ANDROID_ABI` for an Android host
	 */
	resolve: (ctx: CommandContext) => Promise<Result<EnsureResult>>;
	install?: (ctx: CommandContext, lease: HostLease, appPath: string) => Promise<Result<string>>;
	/** the host's `process.arch` (`warden version --json`); undefined when it reports none */
	arch?: (ctx: CommandContext, host: string) => Promise<Result<string | undefined>>;
};

async function defaultArch(ctx: CommandContext, host: string): Promise<Result<string | undefined>> {
	const { hostArch, lookupHost } = await import("./remote");
	const record = lookupHost(ctx, host);
	return record.success ? hostArch(ctx, record.data) : record;
}

/**
 * `ctx` for resolving a build for `lease`'s device: on Android, `WARDEN_ANDROID_ABI` from the host's CPU (an x64 Linux
 * laptop must build arm64 for an Apple-silicon host's emulator). An arch warden can't map leaves the env as it was.
 */
async function hostBuildContext(
	ctx: CommandContext,
	lease: HostLease,
	deps: HostEnsureDeps
): Promise<Result<CommandContext>> {
	if (lease.resource.platform !== "android") return ok(ctx);
	const arch = await (deps.arch ?? defaultArch)(ctx, lease.resource.host);
	if (!arch.success) return arch;
	const abi = abiForArch(arch.data);
	return ok(abi === undefined ? ctx : { ...ctx, env: { ...ctx.env, [WARDEN_ANDROID_ABI_ENV]: abi } });
}

/**
 * `app ensure` on a host's device: resolve here (cache, EAS or a local build; Android for the host's ABI), then send and
 * install it there.
 */
export async function ensureOnHost(
	ctx: CommandContext,
	lease: HostLease,
	deps: HostEnsureDeps
): Promise<Result<HostEnsured>> {
	const buildCtx = await hostBuildContext(ctx, lease, deps);
	if (!buildCtx.success) return buildCtx;
	const resolved = await deps.resolve(buildCtx.data);
	if (!resolved.success) return resolved;
	const { appPath } = resolved.data;
	if (appPath === "") return err(`no cached build at ${resolved.data.hash} to send to ${lease.resource.host}`);
	const installed = await (deps.install ?? installOnHost)(ctx, lease, appPath);
	if (!installed.success) return installed;
	return ok({ ...resolved.data, installed: true, host: lease.resource.host, hostPath: installed.data });
}
