import { readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ensurePrivateDir } from "@delacour/warden-core/private-fs";
import { wardenHome } from "@delacour/warden-core/store";
import { err, ok, type Result } from "@delacour/warden-types/result";

type Env = Record<string, string | undefined>;

/** Who has a lease's one embedded stream: the last `open`, in whichever process. */
export type Holder = { sessionId: string; viewerId: string; pid: number; at: number };

const dirOf = (env: Env) => join(wardenHome(env), "embed");
const pathOf = (env: Env, leaseId: string) => join(dirOf(env), `${leaseId}.json`);

/** Record `holder` as the lease's viewer, atomically. Whoever was there before sees it is no longer them. */
export function takeHold(env: Env, leaseId: string, holder: Holder): Result<void> {
	try {
		const dir = ensurePrivateDir(dirOf(env));
		if (!dir.success) return dir;
		const tmp = `${pathOf(env, leaseId)}.${holder.sessionId}.tmp`;
		writeFileSync(tmp, JSON.stringify(holder), { mode: 0o600 });
		renameSync(tmp, pathOf(env, leaseId));
		return ok(undefined);
	} catch (error) {
		return err(error);
	}
}

/** The last viewer to open the lease, whether or not it still runs: a viewer that closes leaves its record. */
export function holderOf(env: Env, leaseId: string): Holder | undefined {
	try {
		const holder: unknown = JSON.parse(readFileSync(pathOf(env, leaseId), "utf8"));
		return typeof holder === "object" && holder !== null ? (holder as Holder) : undefined;
	} catch {
		return undefined;
	}
}

/** Whether `sessionId` still has the lease's stream. */
export function holds(env: Env, leaseId: string, sessionId: string): boolean {
	return holderOf(env, leaseId)?.sessionId === sessionId;
}

/**
 * Drop the records of leases that are gone. A viewer that closes leaves its own: removing it could delete the record
 * of one that opened in between.
 */
export function sweepHolders(env: Env, alive: (leaseId: string) => boolean): void {
	try {
		for (const file of readdirSync(dirOf(env))) {
			if (file.endsWith(".json") && !alive(file.slice(0, -".json".length)))
				rmSync(join(dirOf(env), file), { force: true });
		}
	} catch {
		// no directory yet, or one that cannot be read: `takeHold` reports what matters
	}
}
