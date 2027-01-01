import type { AsyncResult } from "@delacour/warden-types/result";
import { resolveOwner } from "../claim-flags";
import type { RemoteRun } from "../commands/batch";
import type { CommandContext } from "../context";
import type { LeaseArgs } from "../lease-session";
import { note, reportError } from "../output";
import { hostForCommand, startWaitMs } from "./acquire-host";
import type { HostClaimFlags } from "./claim";
import { HOST_NO_PORT, type HostFlagInput, hostApp, hostFlagRefusal } from "./run-flags";
import { type HostRunDeps, hostRun, pickedHostRefusal } from "./session";

export type HostSideInput = HostFlagInput & {
	/** the command: its name in errors and notes */
	name: "run" | "batch";
	/** `--host <name|auto|cloud>` */
	host: string;
	/** the parsed app, from the run's args */
	app: LeaseArgs["app"];
	/** how many devices the run claims; asked before a host is picked, so what fails here never starts a Warden Mac */
	devices: () => AsyncResult<number>;
};

export type HostSide = { ok: true; remote: RemoteRun } | { ok: false; exit: number };

/** The claim flags the host's claim takes; the count and priority come from the run's parsed (and clamped) args. */
function claimOf({ profile, runtime, max, wait }: HostClaimFlags): HostClaimFlags {
	return {
		...(profile !== undefined ? { profile } : {}),
		...(runtime !== undefined ? { runtime } : {}),
		...(max !== undefined ? { max } : {}),
		...(wait !== undefined ? { wait } : {}),
	};
}

/** Settings a host has no use for, said rather than dropped. */
function hostNotes(ctx: CommandContext, { name, preset }: HostSideInput): void {
	if (preset?.slim) note(ctx, `warden ${name}: slim is not applied on a host's devices`);
	if (preset?.headless) note(ctx, `warden ${name}: headless is not applied: the windows are the host's`);
}

/**
 * `run --host` / `batch --host`: what a host run can't do is refused before anything is claimed or built, then the
 * host is resolved and the session side that claims, installs and releases there is returned.
 */
export async function hostSide(ctx: CommandContext, input: HostSideInput, deps: HostRunDeps): Promise<HostSide> {
	const refuse = (message: string): HostSide => {
		reportError(ctx, input.name, message);
		return { ok: false, exit: 1 };
	};
	const refused = hostFlagRefusal(input);
	if (refused !== undefined) return refuse(refused);
	const { platform } = input;
	if (input.opts.port.length > 0) return refuse(HOST_NO_PORT);
	const waitMs = startWaitMs(input.opts.wait);
	if (!waitMs.success) return refuse(waitMs.error);
	const devices = await input.devices();
	if (!devices.success) return refuse(devices.error);
	const tooMany = pickedHostRefusal(input.host, { devices: devices.data });
	if (tooMany !== undefined) return refuse(tooMany);
	const found = await hostForCommand(ctx, input.name, input.host, platform, { waitMs: waitMs.data });
	if (!found.ok) return { ok: false, exit: found.code };
	hostNotes(ctx, input);
	const remote = hostRun(
		{
			name: input.name,
			host: found.name,
			replace: found.replace,
			platform,
			owner: resolveOwner(ctx),
			claim: claimOf(input.opts),
			...(input.app ? { app: hostApp(input.app, input.preset) } : {}),
		},
		deps
	);
	return { ok: true, remote };
}
