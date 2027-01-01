import { existsSync, readFileSync } from "node:fs";
import type { CommandContext } from "../context";
import { authorizedKeysPath } from "../hosts/grant";
import type { DoctorCheck } from "./doctor";

/**
 * `warden doctor` on an ssh host: whether the system sshd lets a granted key open a remote Unix-socket forward
 * (`ssh -R /path.sock:…`). `authorized_keys` cannot limit those (`permitlisten` covers TCP only, and
 * `restrict,port-forwarding` turns them back on), so only sshd's own `AllowStreamLocalForwarding` does. A warning,
 * never a failure; the row is there only where `~/.ssh/authorized_keys` holds a warden grant.
 */

export const SSHD_STREAM_FORWARD = "sshd-stream-forward";
const SSHD = "/usr/sbin/sshd";
const TIMEOUT_MS = 10_000;
const FIX =
	"add `AllowStreamLocalForwarding no` to /etc/ssh/sshd_config and restart sshd (a `Match` block can still change it for some users)";

/** Whether the default `authorized_keys` holds a line a `warden host grant` wrote: the system sshd serves it. */
function hasGrant(ctx: CommandContext): boolean {
	const path = authorizedKeysPath(ctx, undefined);
	try {
		return existsSync(path) && readFileSync(path, "utf8").includes("__host-serve --key ");
	} catch {
		return false;
	}
}

/** `allowstreamlocalforwarding <value>` in `sshd -G` / `sshd -T` output (keywords are printed lower-case). */
export function streamLocalForwarding(config: string): string | undefined {
	return /^\s*allowstreamlocalforwarding\s+(\S+)\s*$/im.exec(config)?.[1]?.toLowerCase();
}

/** sshd's effective configuration: `-G` (OpenSSH 9.3+, needs no host key), else `-T`. */
async function effectiveConfig(ctx: CommandContext): Promise<string | undefined> {
	for (const flag of ["-G", "-T"]) {
		const ran = await ctx.exec([SSHD, flag], { timeoutMs: TIMEOUT_MS });
		if (ran.exitCode === 0 && streamLocalForwarding(ran.stdout) !== undefined) return ran.stdout;
	}
	return undefined;
}

export async function sshdChecks(ctx: CommandContext): Promise<DoctorCheck[]> {
	if (!hasGrant(ctx)) return [];
	const row = (status: DoctorCheck["status"], detail: string): DoctorCheck[] => [
		{ name: SSHD_STREAM_FORWARD, level: "optional", status, detail, ...(status === "warn" ? { hint: FIX } : {}) },
	];
	const config = await effectiveConfig(ctx);
	if (config === undefined) {
		return row(
			"warn",
			`could not read sshd's configuration (${SSHD} -G / -T): a granted key may open remote Unix-socket forwards unless sshd has AllowStreamLocalForwarding no; ${FIX}`
		);
	}
	const value = streamLocalForwarding(config) ?? "yes";
	// `local` leaves only `-L`, which a grant's `permitopen` already holds to nothing
	if (value === "no" || value === "local") return row("ok", `AllowStreamLocalForwarding ${value}`);
	return row(
		"warn",
		`sshd's AllowStreamLocalForwarding is ${value}: a granted key can open a remote Unix-socket forward (ssh -R /path.sock:…) anywhere this user can write; ${FIX}`
	);
}
