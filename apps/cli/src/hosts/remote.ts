import { mkdirSync } from "node:fs";
import { CLAIM_ERRORS, claimError } from "@delacour/warden-core/claim-errors";
import type { ExecResult } from "@delacour/warden-core/exec";
import { getHost, type HostRecord, listHosts, putHost } from "@delacour/warden-core/hosts/registry";
import { wardenHome } from "@delacour/warden-core/store";
import type { Platform } from "@delacour/warden-core/types";
import { type ErrorResult, err, ok, type Result } from "@delacour/warden-types/result";
import type { CommandContext } from "../context";
import { reportError } from "../output";
import { reportClaimFailure } from "../physical-lock";
import type { RelayHost } from "../remote/api.types";
import { currentBuild } from "../update/build-info";
import { AUTO_HOST, cloudRecord, findRunner, pickAutoRunner } from "./cloud";
import { dialUrl, parseRelayFailureLine, type RelayFailureKind, relayKindOfCopy } from "./relay-dial";
import { classifySshFailure, hostControlDir, sshArgv } from "./ssh";

/**
 * Running warden on a host over ssh. Failures are coded claim-error strings (`HOST_UNREACHABLE: …`), so
 * `reportClaimFailure` prints them with their hint and exit code like any claim failure.
 */

export type RunOnHostOptions = {
	trustNew?: boolean;
	timeoutMs?: number;
	onLine?: (line: string) => void;
	/** a relayed runner's own refusal (stderr + exit 2, no JSON) comes back as `hostRefused`, for `reportHostFailure` */
	passRefusal?: true;
};

/** The claim code (so the exit code) each relay failure carries. Only `unreachable` is retried. */
type RelayClaimCode = "HOST_AUTH" | "HOST_UNKNOWN" | "HOST_UNREACHABLE";
const RELAY_CLAIM_CODES: readonly RelayClaimCode[] = ["HOST_AUTH", "HOST_UNKNOWN", "HOST_UNREACHABLE"];
const RELAY_FAILURE_CODE: Record<RelayFailureKind, RelayClaimCode> = {
	session: "HOST_AUTH",
	"no-access": "HOST_UNKNOWN",
	offline: "HOST_UNREACHABLE",
	paused: "HOST_UNREACHABLE",
	expired: "HOST_UNREACHABLE",
	unreachable: "HOST_UNREACHABLE",
	closed: "HOST_UNREACHABLE",
	"bad-relay-url": "HOST_UNREACHABLE",
	relay: "HOST_UNREACHABLE",
};

/** The relay's own hints (the claim codes' hints are about ssh). */
const RELAY_HINT: Record<RelayClaimCode, string> = {
	HOST_AUTH: "sign in again with warden login",
	HOST_UNKNOWN: "warden host ls lists the runners you can use",
	HOST_UNREACHABLE: "warden host ls shows each runner's status",
};

/** `HOST_X: <host>: <relay copy>` → the code and the relay failure kind, when the message is a relay failure. */
function relayFailureOf(error: string): { code: RelayClaimCode; kind: RelayFailureKind } | undefined {
	const m = /^([A-Z_]+): [^:\n]+: (.*)$/s.exec(error);
	const code = RELAY_CLAIM_CODES.find((c) => c === m?.[1]);
	const kind = m?.[2] !== undefined ? relayKindOfCopy(m[2]) : undefined;
	return code !== undefined && kind !== undefined ? { code, kind } : undefined;
}

/** A relayed runner refused the command itself: one stderr line and exit 2 (its uplink's refusals, the policy's). */
const HOST_REFUSED_EXIT = 2;
const HOST_REFUSED = "HOST_REFUSED\n";

/** A runner's own refusal, printed unchanged by `reportHostFailure` with exit 2. */
export function hostRefused(text: string): string {
	return `${HOST_REFUSED}${text}`;
}

/** Worth trying again with the same idempotency key: ssh could not connect, or the relay could not be reached. */
export function isRetryableHostFailure(error: string): boolean {
	if (!error.startsWith("HOST_UNREACHABLE:")) return false;
	const relayed = relayFailureOf(error);
	return relayed === undefined || relayed.kind === "unreachable";
}

/**
 * Print a host command's failure and return its exit code. A relay failure gets its own fixed copy (not the ssh
 * hints of its claim code), a runner's own refusal is printed as the runner wrote it with exit 2, and anything else
 * goes through `reportClaimFailure`.
 */
export function reportHostFailure(ctx: CommandContext, scope: string, error: string): number {
	if (error.startsWith(HOST_REFUSED)) {
		const text = error.slice(HOST_REFUSED.length);
		ctx.failure?.record(text);
		for (const line of text.split("\n")) ctx.err(line);
		return HOST_REFUSED_EXIT;
	}
	const relayed = relayFailureOf(error);
	if (relayed === undefined) return reportClaimFailure(ctx, scope, error);
	const hint = RELAY_HINT[relayed.code];
	reportError(ctx, scope, error.slice(relayed.code.length + 2), { code: relayed.code, hint });
	ctx.err(ctx.ui.color.dim(hint));
	return CLAIM_ERRORS[relayed.code].exit;
}

/** The host named `name`, or `HOST_UNKNOWN`. */
export function lookupHost(ctx: CommandContext, name: string): Result<HostRecord> {
	const host = getHost(ctx.store(), name);
	return host ? ok(host) : err(claimError({ code: "HOST_UNKNOWN" }, `no host named ${name}`));
}

/** The argv that runs `args` with the host's warden. */
export function wardenArgv(host: HostRecord, args: readonly string[]): string[] {
	return [host.wardenPath ?? "warden", ...args];
}

export function lastLines(text: string, n = 3): string {
	return text.trim().split("\n").slice(-n).join(" | ");
}

/** `cmd` on the host. ssh's own failure (exit 255) is `HOST_AUTH` / `HOST_UNREACHABLE`; any other exit is the result. */
export async function runOnHost(
	ctx: CommandContext,
	host: HostRecord,
	cmd: readonly string[],
	opts: RunOnHostOptions = {}
): Promise<Result<ExecResult>> {
	const home = wardenHome(ctx.env);
	mkdirSync(hostControlDir(home), { recursive: true, mode: 0o700 });
	const argv = sshArgv(host, cmd, { home, ...(opts.trustNew ? { trustNew: true } : {}) });
	const result = await ctx.exec(argv, {
		timeoutMs: opts.timeoutMs ?? 60_000,
		...(opts.onLine ? { onLine: opts.onLine } : {}),
	});
	if (host.relay !== undefined && result.exitCode === 255) {
		const relayed = parseRelayFailureLine(result.stderr);
		if (relayed !== undefined) {
			return err(claimError({ code: RELAY_FAILURE_CODE[relayed.kind] }, `${host.name}: ${relayed.message}`));
		}
	}
	const failure = classifySshFailure(result.exitCode, result.stderr);
	if (failure !== undefined) {
		const why = lastLines(result.stderr) || `ssh exited ${result.exitCode}`;
		return err(claimError({ code: failure }, `${host.name}: ${why}`));
	}
	return ok(result);
}

/** A `--json` command's stdout: the whole document, else its last line (a JSON line after other output). */
export function parseJsonOutput(stdout: string): unknown {
	for (const candidate of [stdout.trim(), stdout.trim().split("\n").at(-1) ?? ""]) {
		try {
			return JSON.parse(candidate);
		} catch {
			// try the next
		}
	}
	return undefined;
}

/** `warden <args…> --json` on the host, its stdout parsed; a non-zero exit is the remote error message (and code). */
export async function wardenJson(
	ctx: CommandContext,
	host: HostRecord,
	args: readonly string[],
	opts: RunOnHostOptions = {}
): Promise<Result<{ exitCode: number; json: unknown; stderr: string }>> {
	const ran = await runOnHost(ctx, host, wardenArgv(host, args), opts);
	if (!ran.success) return ran;
	const { exitCode, stdout, stderr } = ran.data;
	const json = parseJsonOutput(stdout);
	if (opts.passRefusal && json === undefined && host.relay !== undefined && exitCode === HOST_REFUSED_EXIT) {
		if (stderr.trim() !== "") return err(hostRefused(stderr.trim()));
	}
	if (json === undefined) {
		const why = exitCode === 127 ? "warden is not installed there (warden host setup)" : lastLines(stderr || stdout);
		return err(`${host.name}: \`warden ${args[0] ?? ""}\` exited ${exitCode}: ${why}`);
	}
	return ok({ exitCode, json, stderr });
}

/** A `--json` failure envelope's message and code, if `json` is one. */
export function remoteFailure(json: unknown): { message: string; code?: string } | undefined {
	if (typeof json !== "object" || json === null) return undefined;
	const error: unknown = Reflect.get(json, "error");
	if (typeof error !== "object" || error === null) return undefined;
	const message: unknown = Reflect.get(error, "message");
	const code: unknown = Reflect.get(error, "code");
	return {
		message: typeof message === "string" ? message : "failed",
		...(typeof code === "string" ? { code } : {}),
	};
}

/** The host's CPU (`process.arch` from `warden version --json`): what a laptop builds Android for. Undefined when not reported. */
export async function hostArch(
	ctx: CommandContext,
	host: HostRecord,
	opts: RunOnHostOptions = {}
): Promise<Result<string | undefined>> {
	const ran = await wardenJson(ctx, host, ["version", "--json"], opts);
	if (!ran.success) return ran;
	const arch: unknown =
		typeof ran.data.json === "object" && ran.data.json !== null ? Reflect.get(ran.data.json, "arch") : undefined;
	return ok(typeof arch === "string" ? arch : undefined);
}

/** The host's warden version (`warden version --json`), or `HOST_VERSION_SKEW` when it is not this one's. */
export async function hostVersion(
	ctx: CommandContext,
	host: HostRecord,
	opts: RunOnHostOptions & { allowSkew?: boolean } = {}
): Promise<Result<string>> {
	const ran = await wardenJson(ctx, host, ["version", "--json"], opts);
	if (!ran.success) return ran;
	const version: unknown =
		typeof ran.data.json === "object" && ran.data.json !== null ? Reflect.get(ran.data.json, "version") : undefined;
	if (typeof version !== "string") return err(`${host.name}: \`warden version --json\` gave no version`);
	const mine = currentBuild().version;
	if (!opts.allowSkew && version !== mine) {
		return err(
			claimError({ code: "HOST_VERSION_SKEW" }, `${host.name} runs warden ${version}, this laptop runs ${mine}`)
		);
	}
	return ok(version);
}

/** A host to use: its record, and a line to show when it is worth saying which one was picked. */
export type ResolvedHost = { host: HostRecord; note?: string };

/** How long an ssh claim waits to learn whether an organization runner shares the name; it never fails the claim. */
const SHADOW_CHECK_MS = 1500;

type Authed = import("../remote/session").Authed;

async function signedIn(ctx: CommandContext): Promise<Result<Authed>> {
	const { authedApi } = await import("../remote/session");
	return authedApi(ctx);
}

async function listRunners(authed: Authed): Promise<Result<RelayHost[]>> {
	const listed = await authed.api.listHosts();
	return listed.success ? ok(listed.data) : err(`your organization's runners: ${listed.error.message}`);
}

/** Record `runner` as `name` (relay URL checked first: a bad one is refused, nothing written). */
async function recordRunner(ctx: CommandContext, name: string, runner: RelayHost, authed: Authed) {
	if (runner.relayUrl === undefined) return err(`${runner.name}: the API gave no relay address for this runner`);
	const url = dialUrl(runner.relayUrl, runner.id);
	if (!url.success) return err(`${runner.name}: ${url.error}`);
	const { pinOf } = await import("../remote/session");
	const pin = pinOf(authed);
	const record = cloudRecord(
		name,
		runner,
		{
			apiUrl: authed.apiUrl,
			...(pin.account !== undefined ? { account: pin.account } : {}),
			...(pin.organizationId !== undefined ? { organization: pin.organizationId } : {}),
		},
		ctx.now()
	);
	putHost(ctx.store(), record);
	return ok(record);
}

function runnerList(runners: readonly RelayHost[]): string {
	return runners.length === 0
		? "your organization has no runners you can use"
		: `runners you can use: ${runners.map((r) => `${r.name} (${r.status})`).join(", ")}`;
}

/** Best effort: the organization runner an ssh host's name hides, said once so the member knows which one ran. */
async function shadowNote(ctx: CommandContext, host: HostRecord): Promise<string | undefined> {
	if (ctx.env.WARDEN_TOKEN === undefined && !(await hasSavedLogin(ctx))) return undefined;
	const authed = await signedIn(ctx);
	if (!authed.success) return undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<undefined>((resolve) => {
		timer = setTimeout(() => resolve(undefined), SHADOW_CHECK_MS);
	});
	const listed = await Promise.race([authed.data.api.listHosts().catch(() => undefined), timeout]);
	clearTimeout(timer);
	const runner = listed?.success ? findRunner(listed.data, host.name) : undefined;
	if (runner === undefined) return undefined;
	return `using the local ssh host ${host.name}; your organization's runner ${host.name} is reachable under another name: warden host add <name> --cloud --host-id ${runner.id}`;
}

async function hasSavedLogin(ctx: CommandContext): Promise<boolean> {
	const { authContext } = await import("../remote/session");
	const auth = authContext(ctx);
	return auth.success && auth.data.kind !== "none";
}

/**
 * The host `--host <name>` means. A local record wins (an ssh host of the same name as a runner is used, with a note);
 * with none, a signed-in member's organization runner of exactly that name is recorded (so the next call needs no
 * API) and used. `auto` is `resolveAutoHost`'s.
 */
export async function resolveHost(
	ctx: CommandContext,
	name: string,
	opts: { checkShadow?: boolean } = {}
): Promise<Result<ResolvedHost>> {
	const local = getHost(ctx.store(), name);
	if (local !== undefined) {
		if (local.relay !== undefined || opts.checkShadow === false) return ok({ host: local });
		const note = await shadowNote(ctx, local);
		return ok({ host: local, ...(note !== undefined ? { note } : {}) });
	}
	const unknown = (why: string) => err(claimError({ code: "HOST_UNKNOWN" }, `no host named ${name}; ${why}`));
	const authed = await signedIn(ctx);
	if (!authed.success) return unknown(`to look among your organization's runners: ${authed.error}`);
	const runners = await listRunners(authed.data);
	if (!runners.success) return unknown(runners.error);
	const runner = findRunner(runners.data, name);
	if (runner === undefined) return unknown(runnerList(runners.data));
	const recorded = await recordRunner(ctx, name, runner, authed.data);
	return recorded.success ? ok({ host: recorded.data }) : recorded;
}

export type AutoHostError = { message: string; exit: number };

/**
 * `--host auto`: the best online runner for `platform` (`hosts/cloud.ts` `pickAutoRunner`), recorded under its name
 * (or `<name>.relay` when a local ssh host holds the name). Nothing usable: why for each runner, with
 * `NO_CAPACITY`'s exit code.
 */
export async function resolveAutoHost(
	ctx: CommandContext,
	platform: Platform
): Promise<Result<ResolvedHost, AutoHostError>> {
	const fail = (message: string, exit = 1): ErrorResult<AutoHostError> => ({
		success: false,
		error: { message, exit },
	});
	const authed = await signedIn(ctx);
	if (!authed.success) return fail(`--host ${AUTO_HOST} picks one of your organization's runners: ${authed.error}`);
	const runners = await listRunners(authed.data);
	if (!runners.success) return fail(runners.error);
	const picked = pickAutoRunner(runners.data, platform);
	if (picked.kind === "none") {
		if (picked.reasons.length === 0) return fail(runnerList([]), CLAIM_ERRORS.NO_CAPACITY.exit);
		const why = picked.reasons.map((r) => `${r.name}: ${r.why}`).join("; ");
		return fail(`no runner can take an ${platform} device now: ${why}`, CLAIM_ERRORS.NO_CAPACITY.exit);
	}
	const runner = picked.host;
	const store = ctx.store();
	const pinned = listHosts(store).find((h) => h.relay?.hostId === runner.id);
	if (pinned?.relay !== undefined) {
		// this runner already has a local record (an explicit `host add --cloud` pin, or an earlier pick): use it as is
		if (pinned.relay.relayUrl === undefined && runner.relayUrl !== undefined) {
			putHost(store, { ...pinned, relay: { ...pinned.relay, relayUrl: runner.relayUrl } });
		}
		const host = getHost(store, pinned.name) ?? pinned;
		return ok({ host, note: `--host ${AUTO_HOST}: using runner ${runner.name} (here ${host.name})` });
	}
	// a name no local record holds: never write over another host (ssh, or a pin to a different runner)
	const name = [runner.name, `${runner.name}.relay`, `${runner.name}.${runner.id.slice(0, 8)}`].find(
		(n) => getHost(store, n) === undefined
	);
	if (name === undefined) return fail(`${runner.name}: every local name for this runner is taken; warden host ls`);
	const recorded = await recordRunner(ctx, name, runner, authed.data);
	if (!recorded.success) return fail(recorded.error);
	return ok({ host: recorded.data, note: `--host ${AUTO_HOST}: using runner ${name}` });
}
