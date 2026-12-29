import { spawn } from "node:child_process";
import { type AsyncResult, ok, type Result } from "@delacour/warden-types/result";
import { z } from "zod";
import type { Platform } from "../protocol";

export type ClaimRequest = {
	warden: readonly string[];
	platform: Platform;
	/** Unique to this start: the only thing that tells its lease from every other one. */
	label: string;
	cwd: string;
	env: Record<string, string | undefined>;
};
export type ClaimedDevice = { leaseId: string; deviceId: string; name: string };

/** A running `warden claim`. It is undone unless `keep` is called, also when this process dies. */
export type ClaimRun = {
	/** The process that owns the claim, if it started. */
	pid: number | undefined;
	result: AsyncResult<ClaimedDevice>;
	/** Leaves the lease alone. Call it once the lease is written down. */
	keep(): void;
	/** Gives up: ends the wait, or lets a boot finish and shuts the device down again. */
	drop(): void;
	/** Settles when nothing of this claim runs any more. */
	over: Promise<void>;
};
export type RunClaim = (request: ClaimRequest) => ClaimRun;

/**
 * Runs the claim from a process of its own, which outlives this worker: Orca can stop a worker at any moment, and a
 * claim takes minutes. It reads one word from its stdin. `keep` ends it; anything else, or the end of stdin, undoes
 * the claim.
 *
 * - The claim is a child, not `exec`ed, so a lease without a session id is owned by this process and expires by its
 *   TTL once it is gone. Owned by the worker it would be held for as long as Orca runs.
 * - The claim is never killed once it holds a lease: a half-started emulator would be left running, and warden does
 *   not shut down one it has not recorded. It is stopped (SIGSTOP) while that is looked up, so it cannot take a lease
 *   in between.
 * - Its output goes through files: writing to a dead worker's pipe would end the claim halfway.
 */
const SCRIPT = `
label=$1 platform=$2; shift 2
exec 3<&0 </dev/null
trap : PIPE HUP TERM
set -m
out=$(mktemp -d "\${TMPDIR:-/tmp}/warden-orca.XXXXXX") || exit 1
"$@" claim "$platform" --label "$label" --ttl 30m --json 3<&- >"$out/out" 2>"$out/err" &
claim=$!
(
	read -r word <&3
	[ "$word" = keep ] && exit 0
	while kill -STOP -- "-$claim" 2>/dev/null; do
		if leases=$("$@" ls --json 2>/dev/null); then
			case "$leases" in
				*"\\"$label\\""*) ;;
				*) kill -KILL -- "-$claim"; break ;;
			esac
			kill -CONT -- "-$claim"
			break
		fi
		kill -CONT -- "-$claim"
		sleep 1
	done
	exit 1
) >/dev/null 2>&1 &
answer=$!
while kill -0 "$claim" 2>/dev/null; do
	wait "$claim" 2>/dev/null; code=$?
	kill -0 "$claim" 2>/dev/null && sleep 0.1
done
{ cat "$out/err"; printf '\\n%s\\n' "$label"; cat "$out/out"; printf '\\n%s\\n%s\\n' "$label" "$code"; } 2>/dev/null
rm -f "$out/out" "$out/err"; rmdir "$out"
wait "$answer" && exit 0
for _ in 1 2 3 4 5; do
	"$@" release --mine --label "$label" --shutdown --json >/dev/null 2>&1 && exit 0
	sleep 2
done
exit 1
`;

const claimedSchema = z.object({
	leases: z.tuple([z.object({ leaseId: z.string(), udid: z.string(), name: z.string() })]),
});

/** warden's last error line without its mark and command name: the lines above it are progress. */
function failureOf(stderr: string): string {
	const lines = stderr.split("\n").map((line) => line.trim());
	const failed = lines.findLast((line) => line.includes("warden claim: ")) ?? lines.findLast(Boolean);
	return failed?.replace(/^.*?warden claim: /, "") || "warden claim failed without saying why.";
}

function readResult(output: string, label: string): Result<ClaimedDevice> {
	const [stderr = "", stdout = "", code = ""] = output.split(`\n${label}\n`);
	if (code.trim() !== "0") return { success: false, error: failureOf(stderr) };
	try {
		const [{ leaseId, udid, name }] = claimedSchema.parse(JSON.parse(stdout)).leases;
		return ok({ leaseId, deviceId: udid, name });
	} catch {
		return { success: false, error: "warden claim printed an answer this plugin cannot read." };
	}
}

export const runClaim: RunClaim = ({ warden, platform, label, cwd, env }) => {
	const child = spawn("/bin/bash", ["-c", SCRIPT, "warden-orca", label, platform, ...warden], {
		cwd,
		env,
		detached: true,
		stdio: ["pipe", "pipe", "ignore"],
	});
	let output = "";
	const over = new Promise<void>((resolve) => {
		child.on("error", () => resolve());
		child.on("close", () => resolve());
	});
	const result = new Promise<Result<ClaimedDevice>>((resolve) => {
		child.on("error", (error) => resolve({ success: false, error: error.message }));
		child.on("close", () => resolve({ success: false, error: "The start was ended." }));
		child.stdout.setEncoding("utf8").on("data", (text: string) => {
			output += text;
			if (/^\d+\n$/.test(output.split(`\n${label}\n`)[2] ?? "")) resolve(readResult(output, label));
		});
	});
	// It can be gone before it is told anything, and an unheard error would end the worker.
	child.stdin.on("error", () => undefined);
	return {
		pid: child.pid,
		result,
		over,
		keep: () => void child.stdin.end("keep\n"),
		drop: () => void child.stdin.end(),
	};
};
