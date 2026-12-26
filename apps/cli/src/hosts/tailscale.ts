import type { Exec } from "@delacour/warden-core/exec";
import { isTailnetAddr } from "./relay-protocol";

/** Where a Mac or Linux box keeps the CLI. Absolute paths too: a LaunchAgent has a bare `PATH`. */
export const TAILSCALE_BINARIES = [
	"tailscale",
	"/opt/homebrew/bin/tailscale",
	"/usr/local/bin/tailscale",
	"/Applications/Tailscale.app/Contents/MacOS/Tailscale",
] as const;

/** where a Tailscale-only runner takes laptops */
export const DIRECT_PORT = 47_600;
export const DIRECT_PORT_ENV = "WARDEN_DIRECT_PORT";
/** On a direct channel only: the tailnet address `__device-stream` must keep its video on. */
export const STREAM_TAILNET_ENV = "WARDEN_STREAM_TAILNET";

const LOOKUP_TIMEOUT_MS = 5_000;
const NOT_FOUND = 127;
/** SIGTERM / SIGKILL: our own timeout ended it */
const TIMED_OUT: readonly number[] = [143, 137];

/** `unknown` = it did not answer in time, which says nothing about the tailnet (a busy Mac). */
export type TailnetLookup =
	| { kind: "up"; ip: string }
	| { kind: "down" }
	| { kind: "not-installed" }
	| { kind: "unknown" };

export function isTailnetIp(ip: string): boolean {
	return isTailnetAddr(`${ip}:1`);
}

/**
 * This machine's own tailnet IPv4, from `tailscale ip -4`. `TAILSCALE_BE_CLI`: the app's binary is the GUI too, and
 * started without a terminal it would open that instead of answering.
 */
export async function tailnetIp(exec: Exec): Promise<TailnetLookup> {
	for (const binary of TAILSCALE_BINARIES) {
		const r = await exec([binary, "ip", "-4"], { timeoutMs: LOOKUP_TIMEOUT_MS, env: { TAILSCALE_BE_CLI: "1" } });
		if (r.exitCode === NOT_FOUND) continue;
		if (TIMED_OUT.includes(r.exitCode)) return { kind: "unknown" };
		const ip = r.stdout.split("\n")[0]?.trim() ?? "";
		return r.exitCode === 0 && isTailnetIp(ip) ? { kind: "up", ip } : { kind: "down" };
	}
	return { kind: "not-installed" };
}

/** `WARDEN_DIRECT_PORT`, or undefined when it is set to something that is no port. */
export function directPort(env: Record<string, string | undefined>): number | undefined {
	const raw = env[DIRECT_PORT_ENV];
	if (raw === undefined || raw === "") return DIRECT_PORT;
	const port = Number(raw);
	return /^\d+$/.test(raw) && port >= 1024 && port <= 65_535 ? port : undefined;
}
