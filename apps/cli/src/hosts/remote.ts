import { mkdirSync } from "node:fs";
import { CLAIM_ERRORS, claimError } from "@delacour/warden-core/claim-errors";
import type { ExecResult } from "@delacour/warden-core/exec";
import { getHost, type HostRecord, listHosts, putHost } from "@delacour/warden-core/hosts/registry";
import { wardenHome } from "@delacour/warden-core/store";
import type { Platform } from "@delacour/warden-core/types";
import { type ErrorResult, err, ok, type Result } from "@delacour/warden-types/result";
import type { CommandContext } from "../context";
import { note, reportError } from "../output";
import { reportClaimFailure } from "../physical-lock";
import type { RelayHost } from "../remote/api.types";
import { currentBuild } from "../update/build-info";
import {
	AUTO_HOST,
	CLOUD_HOST,
	cloudRecord,
	findRunner,
	isManaged,
	isReservedHostName,
	pickAutoRunner,
	refusedWhy,
} from "./cloud";
import { dialUrl, parseRelayFailureLine, RELAY_FAILED, type RelayFailureKind, relayKindOfCopy } from "./relay-dial";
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
	/** aborting ends the ssh (or relay dial) */
	signal?: AbortSignal;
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
	note(ctx, hint);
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

/**
 * How a host command failed to get there, as a claim error for `reportHostFailure`, or undefined when the exit code is
 * the command's own. A relayed host: only the dial's failure line (exit 255) counts, with its relay code (no access 15,
 * session 13, the rest 12), never ssh's classification. An ssh host: ssh's own failure (exit 255).
 */
export function hostTransportFailure(
	host: HostRecord,
	exitCode: number,
	stderr: string,
	lines = 3
): string | undefined {
	if (host.relay !== undefined) {
		const relayed = exitCode === RELAY_FAILED ? parseRelayFailureLine(stderr) : undefined;
		return relayed && claimError({ code: RELAY_FAILURE_CODE[relayed.kind] }, `${host.name}: ${relayed.message}`);
	}
	const failure = classifySshFailure(exitCode, stderr);
	if (failure === undefined) return undefined;
	return claimError({ code: failure }, `${host.name}: ${lastLines(stderr, lines) || `ssh exited ${exitCode}`}`);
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
		...(opts.signal ? { signal: opts.signal } : {}),
	});
	const failure = hostTransportFailure(host, result.exitCode, result.stderr);
	return failure !== undefined ? err(failure) : ok(result);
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

type Authed = import("../remote/session").Authed;
type AuthPin = import("../remote/context").AuthPin;

async function signedIn(ctx: CommandContext, pin?: AuthPin): Promise<Result<Authed>> {
	const { authedApi } = await import("../remote/session");
	return authedApi(ctx, pin);
}

async function listRunners(authed: Authed): Promise<Result<RelayHost[]>> {
	const listed = await authed.api.listHosts();
	return listed.success ? ok(listed.data) : err(`your organization's runners: ${listed.error.message}`);
}

/** Record `runner` as `name` (relay URL checked first: a bad one is refused, nothing written). */
export async function recordRunner(ctx: CommandContext, name: string, runner: RelayHost, authed: Authed) {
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
	const before = getHost(ctx.store(), name);
	const kept =
		before?.relay?.hostId === runner.id && before.version !== undefined
			? { version: before.version, addedAt: before.addedAt }
			: {};
	// written whole, never merged: an end the runner no longer has must not survive
	const written = { ...record, ...kept };
	putHost(ctx.store(), written);
	return ok(written);
}

/** A cloud runner's record another instance took over, with nothing leased on it: its name is free again. */
function isRotatedAway(ctx: CommandContext, record: HostRecord, runner: RelayHost): boolean {
	if (!record.managed || record.relay?.hostId === runner.id || !isManaged(runner)) return false;
	return !ctx
		.store()
		.listLeases()
		.some((l) => l.resource.kind === "host-device" && l.resource.host === record.name);
}

/** A local name for `runner` that writes over no other host and is not a reserved word. */
export function localNameFor(ctx: CommandContext, runner: RelayHost): string | undefined {
	return [runner.name, `${runner.name}.relay`, `${runner.name}.${runner.id.slice(0, 8)}`].find((name) => {
		if (isReservedHostName(name)) return false;
		const record = getHost(ctx.store(), name);
		return record === undefined || isRotatedAway(ctx, record, runner);
	});
}

/** The account and organization a relayed record was made with: what dials it, and what must be asked about it. */
export function recordPin(relay: HostRecord["relay"]): AuthPin {
	return {
		...(relay?.account !== undefined ? { account: relay.account } : {}),
		...(relay?.organization !== undefined ? { organizationId: relay.organization } : {}),
	};
}

/** Why `runner` must not take a `platform` claim as `name`, asked before anything is recorded. */
function refusal(name: string, runner: RelayHost, platform: Platform | undefined): string | undefined {
	const why = platform === undefined ? undefined : refusedWhy(runner, platform);
	if (why === undefined) return undefined;
	const next = isManaged(runner) ? `; warden claim ${platform} --host cloud starts one that can` : "";
	return `${name}: ${why}${next}`;
}

/**
 * Why a recorded relay runner must not take a `platform` claim. Its record holds no OS, so the listing is asked; when
 * that cannot be read, or no longer has it, nothing is refused here and the dial says what is wrong.
 */
async function recordedRefusal(
	ctx: CommandContext,
	local: HostRecord,
	platform: Platform | undefined
): Promise<string | undefined> {
	if (platform === undefined || local.relay === undefined) return undefined;
	const authed = await signedIn(ctx, recordPin(local.relay));
	if (!authed.success) return undefined;
	const runners = await listRunners(authed.data);
	if (!runners.success) return undefined;
	const runner = runners.data.find((h) => h.id === local.relay?.hostId);
	return runner === undefined ? undefined : refusal(local.name, runner, platform);
}

/** A cloud runner's local record only says which one it is: the API is asked for the rest before it is used. */
async function refreshCloudHost(
	ctx: CommandContext,
	local: HostRecord,
	platform: Platform | undefined
): Promise<Result<ResolvedHost>> {
	const fail = (code: "HOST_UNKNOWN" | "HOST_UNREACHABLE", why: string) =>
		err(claimError({ code }, `${local.name}: ${why}`));
	const authed = await signedIn(ctx, recordPin(local.relay));
	if (!authed.success) return fail("HOST_UNKNOWN", `a cloud runner: ${authed.error}`);
	const runners = await listRunners(authed.data);
	if (!runners.success) return fail("HOST_UNREACHABLE", runners.error);
	const runner =
		runners.data.find((h) => h.id === local.relay?.hostId) ??
		runners.data.find((h) => h.name === local.name && isManaged(h));
	if (runner === undefined) {
		return fail("HOST_UNKNOWN", "this cloud runner is gone; warden claim --host cloud starts one");
	}
	const refused = refusal(local.name, runner, platform);
	if (refused !== undefined) return err(refused);
	// a stopped instance may list no relay address: the record stays as it is
	if (runner.relayUrl === undefined) return ok({ host: local });
	const recorded = await recordRunner(ctx, local.name, runner, authed.data);
	return recorded.success ? ok({ host: recorded.data }) : recorded;
}

function runnerList(runners: readonly RelayHost[]): string {
	return runners.length === 0
		? "your organization has no runners you can use"
		: `runners you can use: ${runners.map((r) => `${r.name} (${r.status})`).join(", ")}`;
}

/**
 * The host `--host <name>` means. A local record wins and costs no API call (an ssh host of the same name as a runner
 * is used; `host ls` shows both), except a cloud runner's, which is re-read, and a recorded relay runner asked for a
 * `platform`, whose OS is checked; with none, a signed-in member's organization runner of exactly that name is recorded (so the next call needs no
 * API) and used. `auto` is `resolveAutoHost`'s.
 */
export async function resolveHost(
	ctx: CommandContext,
	name: string,
	platform?: Platform
): Promise<Result<ResolvedHost>> {
	const local = getHost(ctx.store(), name);
	if (local !== undefined) {
		if (local.managed) return refreshCloudHost(ctx, local, platform);
		const refused = await recordedRefusal(ctx, local, platform);
		return refused === undefined ? ok({ host: local }) : err(refused);
	}
	if (name === CLOUD_HOST) {
		return err(
			claimError(
				{ code: "HOST_UNKNOWN" },
				"cloud is not a runner: only warden claim --host cloud starts a cloud runner; claim first, then name it (warden host ls)"
			)
		);
	}
	const unknown = (why: string) => err(claimError({ code: "HOST_UNKNOWN" }, `no host named ${name}; ${why}`));
	const authed = await signedIn(ctx);
	if (!authed.success) return unknown(`to look among your organization's runners: ${authed.error}`);
	const runners = await listRunners(authed.data);
	if (!runners.success) return unknown(runners.error);
	const runner = findRunner(runners.data, name);
	if (runner === undefined) return unknown(runnerList(runners.data));
	const refused = refusal(name, runner, platform);
	if (refused !== undefined) return err(refused);
	const recorded = await recordRunner(ctx, name, runner, authed.data);
	return recorded.success ? ok({ host: recorded.data }) : recorded;
}

/** Why `--host auto` found no runner: `HOST_UNKNOWN` (not signed in, runners not listed, as for `--host <name>`), `NO_CAPACITY` (none can take the device), else uncoded. */
export type AutoHostError = { message: string; code?: "HOST_UNKNOWN" | "NO_CAPACITY" };

/** The runner-side hints (`NO_CAPACITY`'s and `HOST_UNKNOWN`'s own are about one host). */
const AUTO_HINT: Record<NonNullable<AutoHostError["code"]>, string> = {
	HOST_UNKNOWN: "sign in with warden login; warden host ls lists the runners you can use",
	NO_CAPACITY: "warden host ls shows each runner's status: start or resume one, or retry once devices free up",
};

/** Print a `--host auto` failure (`--json`: its code, `capacityReason` `no-runner`, hint) and return its exit code. */
export function reportAutoHostFailure(ctx: CommandContext, scope: string, error: AutoHostError): number {
	if (error.code === undefined) {
		reportError(ctx, scope, error.message);
		return 1;
	}
	const hint = AUTO_HINT[error.code];
	reportError(
		ctx,
		scope,
		error.message,
		error.code === "NO_CAPACITY" ? { code: error.code, capacityReason: "no-runner", hint } : { code: error.code, hint }
	);
	note(ctx, hint);
	return CLAIM_ERRORS[error.code].exit;
}

/**
 * `--host auto`: the best online runner for `platform` (`hosts/cloud.ts` `pickAutoRunner`), recorded under its name
 * (or `<name>.relay` when a local ssh host holds the name). Nothing usable: why for each runner, as `NO_CAPACITY`.
 */
export async function resolveAutoHost(
	ctx: CommandContext,
	platform: Platform
): Promise<Result<ResolvedHost, AutoHostError>> {
	const fail = (message: string, code?: AutoHostError["code"]): ErrorResult<AutoHostError> => ({
		success: false,
		error: code === undefined ? { message } : { message, code },
	});
	const authed = await signedIn(ctx);
	if (!authed.success)
		return fail(`--host ${AUTO_HOST} picks one of your organization's runners: ${authed.error}`, "HOST_UNKNOWN");
	const runners = await listRunners(authed.data);
	if (!runners.success) return fail(runners.error, "HOST_UNKNOWN");
	const picked = pickAutoRunner(runners.data, platform);
	if (picked.kind === "none") {
		if (picked.reasons.length === 0) return fail(runnerList([]), "NO_CAPACITY");
		const why = picked.reasons.map((r) => `${r.name}: ${r.why}`).join("; ");
		return fail(`no runner can take an ${platform} device now: ${why}`, "NO_CAPACITY");
	}
	const runner = picked.host;
	const pinned = listHosts(ctx.store()).find((h) => h.relay?.hostId === runner.id);
	if (pinned !== undefined) {
		const used = await pinnedRunner(ctx, pinned, runner, authed.data);
		if (!used.success) return fail(used.error);
		return ok({ host: used.data, note: `--host ${AUTO_HOST}: using runner ${runner.name} (here ${used.data.name})` });
	}
	// a name no local record holds: never write over another host (ssh, or a pin to a different runner)
	const name = localNameFor(ctx, runner);
	if (name === undefined) return fail(`${runner.name}: every local name for this runner is taken; warden host ls`);
	const recorded = await recordRunner(ctx, name, runner, authed.data);
	if (!recorded.success) return fail(recorded.error);
	return ok({ host: recorded.data, note: `--host ${AUTO_HOST}: using runner ${name}` });
}

/**
 * This runner's existing local record (an explicit `host add --cloud` pin, or an earlier pick): used as is, except a
 * cloud runner's, which is written afresh.
 */
async function pinnedRunner(ctx: CommandContext, pinned: HostRecord, runner: RelayHost, authed: Authed) {
	if (isManaged(runner)) return recordRunner(ctx, pinned.name, runner, authed);
	const store = ctx.store();
	if (pinned.relay !== undefined && pinned.relay.relayUrl === undefined && runner.relayUrl !== undefined) {
		putHost(store, { ...pinned, relay: { ...pinned.relay, relayUrl: runner.relayUrl } });
	}
	return ok(getHost(store, pinned.name) ?? pinned);
}

/** `--host <name|auto>` for a command: the host's name here (its note printed), or the exit code of why there is none. */
export async function hostForCommand(
	ctx: CommandContext,
	scope: string,
	name: string,
	platform: Platform
): Promise<{ ok: true; name: string } | { ok: false; code: number }> {
	if (name === AUTO_HOST) {
		const auto = await resolveAutoHost(ctx, platform);
		if (!auto.success) return { ok: false, code: reportAutoHostFailure(ctx, scope, auto.error) };
		if (auto.data.note !== undefined) note(ctx, auto.data.note);
		return { ok: true, name: auto.data.host.name };
	}
	const resolved = await resolveHost(ctx, name, platform);
	if (!resolved.success) return { ok: false, code: reportHostFailure(ctx, scope, resolved.error) };
	if (resolved.data.note !== undefined) note(ctx, resolved.data.note);
	return { ok: true, name: resolved.data.host.name };
}
