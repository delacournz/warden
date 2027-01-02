import type { Command as Commander } from "@commander-js/extra-typings";
import type { CommandContext } from "../context";
import type { DevLogsDeps } from "./dev-logs";

/**
 * Wires `logs` onto `warden dev`; `deps` is the test seam. Only the commander wiring lives here: `dev-logs.ts` (the
 * e2e package's redactor) is imported when the command runs, so `warden dev --help` does not load it.
 */
export function registerDevLogs(
	cmd: Commander,
	ctx: CommandContext,
	done: (code: number) => void,
	deps?: DevLogsDeps
): void {
	cmd
		.command("logs")
		.description("Metro output of a running `warden dev` session, classified (bundle errors, HMR, warnings)")
		.option(
			"--udid <udid>",
			"the session on this device, or with this lease id (a `dev --host` one whose id is also used here)"
		)
		.option(
			"--since <when>",
			"30s | 5m | ISO time: entries seen since (metro.log has no per-line times, so this only skips a log not written since, and filters followed entries)"
		)
		.option("--tail <n>", "only the last N matching entries")
		.option("--grep <regexp>", "entries whose text matches (case-insensitive)")
		.option("--kind <kinds>", "comma list of bundle_start,bundle_done,bundle_failed,hmr,error,warn,info")
		.option("--follow", "keep printing new entries until interrupted")
		.option("--show-secrets", "print passwords, tokens and keys as they are (default: [redacted])")
		.option("--json", "one JSON object per line")
		.action(async (opts) => {
			const { devLogs } = await import("./dev-logs");
			done(await devLogs(ctx, opts, deps));
		});
}
