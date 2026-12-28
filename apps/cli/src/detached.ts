/**
 * Set for every worker `spawnDetached` starts (`autogc.ts`): its output goes nowhere, so it leaves what a person should
 * read to the next command. Its own module, because every relay dial loads it.
 */
export const DETACHED_ENV = "WARDEN_DETACHED";

/** Nobody sees what this process prints. */
export function isDetached(env: Record<string, string | undefined>): boolean {
	return env[DETACHED_ENV] === "1";
}
