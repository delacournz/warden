import type { Exec } from "@delacour/warden-core/exec";
import { isTailnetAddr } from "./relay-protocol";

/** Where a Mac or Linux box keeps the CLI. Absolute paths too: a LaunchAgent has a bare `PATH`. */
export const TAILSCALE_BINARIES = [
	"tailscale",
	"/opt/homebrew/bin/tailscale",
	"/usr/local/bin/tailscale",
	"/Applications/Tailscale.app/Contents/MacOS/Tailscale",
] as const;

/** A laptop may be Windows, or WSL2, which reaches the tailnet through the Windows app. */
export const LAPTOP_TAILSCALE_BINARIES = [
	...TAILSCALE_BINARIES,
	"tailscale.exe",
	"C:\\Program Files\\Tailscale\\tailscale.exe",
	"/mnt/c/Program Files/Tailscale/tailscale.exe",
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

/** A `tailscale status --json` answer. Its shape is not promised, so one this cannot read is `unknown`. */
function lookupOf(stdout: string): TailnetLookup {
	let status: unknown;
	try {
		status = JSON.parse(stdout);
	} catch {
		return { kind: "unknown" };
	}
	if (typeof status !== "object" || status === null) return { kind: "unknown" };
	const state: unknown = Reflect.get(status, "BackendState");
	if (typeof state !== "string") return { kind: "unknown" };
	const ips: unknown = Reflect.get(status, "TailscaleIPs");
	const ip = Array.isArray(ips) ? ips.find((i): i is string => typeof i === "string" && isTailnetIp(i)) : undefined;
	return state === "Running" && ip !== undefined ? { kind: "up", ip } : { kind: "down" };
}

/**
 * This machine's own tailnet IPv4 while Tailscale is connected. Not from `tailscale ip -4`: that prints the address
 * after `tailscale down` too. `TAILSCALE_BE_CLI`: the app's binary is the GUI too, and started without a terminal it
 * would open that instead of answering.
 */
export async function tailnetIp(exec: Exec, binaries: readonly string[] = TAILSCALE_BINARIES): Promise<TailnetLookup> {
	for (const binary of binaries) {
		const cmd = [binary, "status", "--json", "--peers=false"];
		const r = await exec(cmd, { timeoutMs: LOOKUP_TIMEOUT_MS, env: { TAILSCALE_BE_CLI: "1" } });
		if (r.exitCode === NOT_FOUND) continue;
		if (TIMED_OUT.includes(r.exitCode)) return { kind: "unknown" };
		return r.exitCode === 0 ? lookupOf(r.stdout) : { kind: "down" };
	}
	return { kind: "not-installed" };
}

/** How this computer's packets reach a peer: straight, or through one of Tailscale's DERP relays (`region`). */
export type TailnetPath = { kind: "direct" } | { kind: "derp"; region: string } | { kind: "unknown" };

/** From `tailscale ping`. Its exit code is 1 for a peer it reached through DERP only, so the text decides. */
export async function tailnetPath(exec: Exec, ip: string): Promise<TailnetPath> {
	for (const binary of LAPTOP_TAILSCALE_BINARIES) {
		const cmd = [binary, "ping", "--c", "3", "--timeout", "3s", ip];
		const r = await exec(cmd, { timeoutMs: 15_000, env: { TAILSCALE_BE_CLI: "1" } });
		if (r.exitCode === NOT_FOUND) continue;
		const last = r.stdout
			.split("\n")
			.filter((line) => line.startsWith("pong from "))
			.at(-1);
		if (last === undefined) return { kind: "unknown" };
		const region = / via DERP\(([^)]+)\)/.exec(last)?.[1];
		return region === undefined ? { kind: "direct" } : { kind: "derp", region };
	}
	return { kind: "unknown" };
}

/** `WARDEN_DIRECT_PORT`, or undefined when it is set to something that is no port. */
export function directPort(env: Record<string, string | undefined>): number | undefined {
	const raw = env[DIRECT_PORT_ENV];
	if (raw === undefined || raw === "") return DIRECT_PORT;
	const port = Number(raw);
	return /^\d+$/.test(raw) && port >= 1024 && port <= 65_535 ? port : undefined;
}
