import { readFileSync } from "node:fs";
import { err, ok, type Result } from "@delacour/warden-types/result";
import type { CommandContext } from "../context";
import { note, reportError } from "../output";
import { DEFAULT_API_URL } from "../remote/credentials";
import { readEnrollment } from "./enroll-store";
import { runUplink, UPLINK_FINAL_CODES } from "./uplink";

export type UplinkFlags = { api?: string; tokenFile?: string };

const SCOPE = "host uplink";

/** The host token: `--token-file`, else `WARDEN_HOST_TOKEN` (never a flag value: argv is world-readable in ps). */
export function hostToken(env: Record<string, string | undefined>, tokenFile: string | undefined): Result<string> {
	if (tokenFile !== undefined) {
		try {
			const token = readFileSync(tokenFile, "utf8").trim();
			return token ? ok(token) : err(`--token-file ${tokenFile} is empty`);
		} catch (e) {
			return err(`--token-file ${tokenFile}: ${e instanceof Error ? e.message : String(e)}`);
		}
	}
	const token = env.WARDEN_HOST_TOKEN?.trim();
	return token ? ok(token) : err("no host token: set WARDEN_HOST_TOKEN or pass --token-file <file>");
}

export function uplinkApi(env: Record<string, string | undefined>, api: string | undefined): string {
	return (api ?? env.WARDEN_API_URL ?? DEFAULT_API_URL).replace(/\/+$/, "");
}

/**
 * Where the uplink dials and which credential file it reads. An explicit `--api` or `WARDEN_HOST_TOKEN` wins; otherwise
 * an enrolled host (`warden host enroll`) dials the relay its pin names with the stored credential, so the service's
 * `--token-file` and a bare `warden host uplink` reach the relay the enroll reply pinned, not the default API.
 */
export function uplinkTarget(
	ctx: Pick<CommandContext, "env" | "store">,
	flags: UplinkFlags
): { apiUrl: string; tokenFile: string | undefined } {
	const explicit =
		flags.api !== undefined || (flags.tokenFile === undefined && Boolean(ctx.env.WARDEN_HOST_TOKEN?.trim()));
	const pin = explicit ? undefined : readEnrollment(ctx);
	if (pin !== undefined) return { apiUrl: pin.relayUrl, tokenFile: flags.tokenFile ?? pin.tokenFile };
	return { apiUrl: uplinkApi(ctx.env, flags.api), tokenFile: flags.tokenFile };
}

/** `warden host uplink`: hold the uplink (redialling) until Ctrl-C / SIGTERM or warden-api ends it for good. */
export async function uplinkHost(ctx: CommandContext, flags: UplinkFlags): Promise<number> {
	const target = uplinkTarget(ctx, flags);
	const token = hostToken(ctx.env, target.tokenFile);
	if (!token.success) {
		reportError(ctx, SCOPE, token.error);
		return 1;
	}
	const stop = new AbortController();
	const onSignal = () => stop.abort();
	process.on("SIGINT", onSignal);
	process.on("SIGTERM", onSignal);
	const { WARDEN_HOST_TOKEN: _, ...env } = ctx.env;
	try {
		const code = await runUplink({
			apiUrl: target.apiUrl,
			hostToken: token.data,
			env,
			signal: stop.signal,
			log: (line) => note(ctx, `${SCOPE}: ${line}`),
		});
		return UPLINK_FINAL_CODES.includes(code) ? 1 : 0;
	} finally {
		process.off("SIGINT", onSignal);
		process.off("SIGTERM", onSignal);
	}
}
