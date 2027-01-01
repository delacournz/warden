import { existsSync, mkdirSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type PidAlive, processAlive } from "@delacour/warden-core/liveness";
import { wardenHome } from "@delacour/warden-core/store";
import { ok, type Result } from "@delacour/warden-types/result";
import { fsSafeId } from "../agent-ui/paths";
import { mayBeRecorded, type ProcessCommand, processCommand } from "../agent-ui/process-identity";
import type { CommandContext } from "../context";

/** How many live views one device serves at once, each with its own encoder and publisher. */
export const MAX_VIEWERS = 5;

/** `$WARDEN_HOME/viewers/<udid>`: one file per running `__device-stream`, named by its pid. */
export function viewersDir(ctx: Pick<CommandContext, "env">, udid: string): string {
	return join(wardenHome(ctx.env), "viewers", fsSafeId(udid));
}

/** This viewer's pid, and how the others' are checked (without `command`, liveness alone decides). */
export type ViewerProcess = { pid: number; alive: PidAlive; command?: ProcessCommand | undefined };

/** What a viewer's command line carries: how its recorded pid is told from one another program now has. */
const VIEWER_MARKS = ["__device-stream"] as const;

const thisProcess: ViewerProcess = { pid: process.pid, alive: processAlive, command: processCommand };

function drop(file: string): void {
	try {
		unlinkSync(file);
	} catch {
		// already gone: another viewer dropped it
	}
}

/** How many live viewers the device has besides `viewer`. A place whose process is gone (killed), or
 * whose pid another program now has, is dropped here. */
export function otherViewers(dir: string, viewer: ViewerProcess = thisProcess): number {
	if (!existsSync(dir)) return 0;
	return readdirSync(dir).filter((name) => {
		if (name === String(viewer.pid)) return false;
		if (mayBeRecorded({ pidAlive: viewer.alive, command: viewer.command }, Number(name), VIEWER_MARKS)) return true;
		drop(join(dir, name));
		return false;
	}).length;
}

/**
 * Take one of the device's {@link MAX_VIEWERS} places until `leave()`. The place is written before the others are
 * counted, so two viewers racing for the last one may both be refused but never both get in.
 */
export function joinViewers(
	dir: string,
	viewer: ViewerProcess = thisProcess
): Result<{ leave: () => void }, "VIEWERS"> {
	const mine = join(dir, String(viewer.pid));
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	writeFileSync(mine, "", { mode: 0o600 });
	if (otherViewers(dir, viewer) < MAX_VIEWERS) return ok({ leave: () => drop(mine) });
	drop(mine);
	return { success: false, error: "VIEWERS" };
}
