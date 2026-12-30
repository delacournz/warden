import type { Owner } from "@delacour/warden-core/types";
import { ok, type Result } from "@delacour/warden-types/result";
import { leasePidFor } from "../claim-flags";
import type { CommandContext } from "../context";
import { acquireHost, replaceMac } from "../hosts/acquire-host";
import { claimOnHost, type HostClaimDeps, hostClaimArgs } from "../hosts/claim";
import { AUTO_HOST } from "../hosts/cloud";
import { ensureKeepalive } from "../hosts/keepalive";
import { type AutoHostError, pickFailureOf } from "../hosts/remote";
import { note } from "../output";
import { claimError, UI_LEASE_LABEL, type UiDevice, type UiDeviceFlags } from "./device";
import { type UiError, uiError } from "./output";

export type RunnerClaimDeps = {
	ready?: HostClaimDeps["ready"];
	/** start the host's detached keepalive (default: `ensureKeepalive`) */
	keepalive?: (ctx: CommandContext, host: string) => void;
};

const RUNNER_HINT = "warden host ls shows the runners you can use; warden claim ios says what is missing";

function noHost({ message, code, billingUrl }: AutoHostError): UiError {
	const billing = billingUrl !== undefined ? { details: { billingUrl } } : {};
	switch (code) {
		case "HOST_UNKNOWN":
			return uiError(code, message, { hint: "sign in with warden login" });
		case "NO_CAPACITY":
			return uiError(code, message, { hint: RUNNER_HINT, details: { capacityReason: "no-runner" } });
		case "credits_exhausted":
		case "machine_required_for_trial":
			return uiError(code, message, billing);
		default:
			return uiError("failed", message);
	}
}

/**
 * `warden ui … --claim` for an iOS simulator on a machine that has none: on the organization's runner, or a Warden Mac,
 * as `warden claim ios` there. `warden ui` is for agents, so nothing is asked.
 */
export async function claimOnRunner(
	ctx: CommandContext,
	owner: Owner,
	{ profile, runtime }: Pick<UiDeviceFlags, "profile" | "runtime">,
	ttlMs: number,
	deps: RunnerClaimDeps = {}
): Promise<Result<UiDevice, UiError>> {
	const got = await acquireHost(ctx, AUTO_HOST, "ios");
	if (!got.success) return { success: false, error: noHost(got.error) };
	if (got.data.note !== undefined) note(ctx, got.data.note);
	const pid = leasePidFor(owner);
	const outcome = await claimOnHost(
		ctx,
		{
			host: got.data.host.name,
			platform: "ios",
			owner,
			ttlMs,
			label: UI_LEASE_LABEL,
			remoteArgs: hostClaimArgs({
				priority: "high",
				...(profile !== undefined ? { profile } : {}),
				...(runtime !== undefined ? { runtime } : {}),
			}),
			onWait: (line, name) => note(ctx, `${name}: ${line}`),
			replace: replaceMac(ctx),
			...(pid !== undefined ? { pid } : {}),
		},
		deps.ready ? { ready: deps.ready } : {}
	);
	if (!outcome.success) {
		const unpicked = pickFailureOf(outcome.error);
		return { success: false, error: unpicked ? noHost(unpicked) : claimError(outcome.error) };
	}
	(deps.keepalive ?? ensureKeepalive)(ctx, outcome.data.host.name);
	const lease = outcome.data.claimed[0]?.lease;
	if (lease === undefined) return { success: false, error: uiError("failed", "claim returned no device") };
	const { id, platform, name } = lease.resource;
	return ok({ udid: id, platform, name, lease, action: "claimed", source: "claim" });
}
