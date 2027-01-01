import { CLAIM_ERRORS, claimError, parseClaimError } from "@delacour/warden-core/claim-errors";
import type { ExecResult } from "@delacour/warden-core/exec";
import { getHost, type HostRecord, type HostRelay, listHosts, putHost } from "@delacour/warden-core/hosts/registry";
import { wardenHome } from "@delacour/warden-core/store";
import type { Platform } from "@delacour/warden-core/types";
import { type ErrorResult, err, ok, type Result } from "@delacour/warden-types/result";
import type { CommandContext } from "../context";
import { sanitizeLine } from "../dev-tui/ansi";
import { note, reportError } from "../output";
import { reportClaimFailure } from "../physical-lock";
import { isUnavailable, type RelayHost } from "../remote/api.types";
import { currentBuild } from "../update/build-info";
import { AUTO_HOST, cannotRun, cloudRecord, findRunner, pickAutoRunner } from "./cloud";
import { dialUrl, parseRelayFailureLine, RELAY_FAILED, type RelayFailureKind, relayKindOfCopy } from "./relay-dial";
import { learnNetwork } from "./runner-network";
import { classifySshFailure, sshArgv } from "./ssh";
import { macRefusal, namedMacWhy } from "./warden-mac";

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

/** The claim code (so the exit code) each relay failure carries. Only `unreachable` and `ticket` are retried. */
type RelayClaimCode = "HOST_AUTH" | "HOST_UNKNOWN" | "HOST_UNREACHABLE";
const RELAY_CLAIM_CODES: readonly RelayClaimCode[] = ["HOST_AUTH", "HOST_UNKNOWN", "HOST_UNREACHABLE"];
const RELAY_FAILURE_CODE: Record<RelayFailureKind, RelayClaimCode> = {
	session: "HOST_AUTH",
	"no-access": "HOST_UNKNOWN",
	"stale-record": "HOST_UNKNOWN",
	offline: "HOST_UNREACHABLE",
	paused: "HOST_UNREACHABLE",
	expired: "HOST_UNREACHABLE",
	unreachable: "HOST_UNREACHABLE",
	closed: "HOST_UNREACHABLE",
	"bad-relay-url": "HOST_UNREACHABLE",
	"direct-only": "HOST_UNREACHABLE",
	"tailnet-down": "HOST_UNREACHABLE",
	"tailnet-off": "HOST_UNREACHABLE",
	"tailnet-unreachable": "HOST_UNREACHABLE",
	"bad-direct-url": "HOST_UNREACHABLE",
	ticket: "HOST_UNREACHABLE",
	runner: "HOST_UNREACHABLE",
	relay: "HOST_UNREACHABLE",
};

/** The relay's own hints (the claim codes' hints are about ssh). */
const RELAY_HINT: Record<RelayClaimCode, string> = {
	HOST_AUTH: "sign in again with warden login",
	HOST_UNKNOWN: "warden host ls lists the runners you can use",
	HOST_UNREACHABLE: "warden host ls shows each runner's status",
};

/** The copy names the command to run; the code's own hint would send the member past the record in the way. */
const STALE_RECORD_HINT = "warden host ls shows your host records and the runners you can use";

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

const PICK_FAILED = "PICK_FAILED\n";

/** An `auto` / `cloud` failure as a claim's error string, whole: `reportHostFailure` prints it as it would the first pick's. */
export function pickFailed(error: AutoHostError): string {
	return `${PICK_FAILED}${JSON.stringify(error)}`;
}

/** The failure {@link pickFailed} put in a claim's error, or undefined for any other error. */
export function pickFailureOf(error: string): AutoHostError | undefined {
	if (!error.startsWith(PICK_FAILED)) return undefined;
	const failure: AutoHostError = JSON.parse(error.slice(PICK_FAILED.length));
	return failure;
}

/** Worth trying again with the same idempotency key: ssh could not connect, or the relay could not be reached. */
export function isRetryableHostFailure(error: string): boolean {
	if (!error.startsWith("HOST_UNREACHABLE:")) return false;
	const relayed = relayFailureOf(error);
	return relayed === undefined || relayed.kind === "unreachable" || relayed.kind === "ticket";
}

/** Relay failures a relay deploy or a network blip causes, gone once the relay and the runner are back. */
const PASSING_RELAY_FAILURES: ReadonlySet<RelayFailureKind> = new Set(["closed", "offline", "ticket", "unreachable"]);

/** Whether a relay failure of this kind is worth waiting out for something that was already running on the runner. */
export function isPassingRelayFailure(kind: RelayFailureKind | undefined): boolean {
	return kind !== undefined && PASSING_RELAY_FAILURES.has(kind);
}

/**
 * `isPassingRelayFailure` for a host command's error. Wider than `isRetryableHostFailure`: `offline` and `closed` are
 * final for a new command, but a runner that was just live is most likely redialling.
 */
export function passesByWaiting(error: string): boolean {
	return isPassingRelayFailure(relayFailureOf(error)?.kind);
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
		for (const line of text.split("\n")) ctx.err(sanitizeLine(line));
		return HOST_REFUSED_EXIT;
	}
	const unpicked = pickFailureOf(error);
	if (unpicked !== undefined) return reportAutoHostFailure(ctx, scope, unpicked);
	const coded = parseClaimError(error);
	if (coded?.code === "NO_CAPACITY" && coded.capacityReason === "no-runner") {
		return reportAutoHostFailure(ctx, scope, { message: coded.message, code: coded.code, why: "mac" });
	}
	const relayed = relayFailureOf(error);
	if (relayed === undefined) return reportClaimFailure(ctx, scope, error);
	const hint = relayed.kind === "stale-record" ? STALE_RECORD_HINT : RELAY_HINT[relayed.code];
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

export async function signedIn(ctx: CommandContext, relay?: HostRelay): Promise<Result<Authed>> {
	const { authedApi } = await import("../remote/session");
	if (relay === undefined) return authedApi(ctx);
	// a recorded runner is asked about as the account and organization it was recorded for
	return authedApi(ctx, {
		...(relay.account !== undefined ? { account: relay.account } : {}),
		...(relay.organization !== undefined ? { organizationId: relay.organization } : {}),
	});
}

const unlistedMessage = (why: string): string => `your organization's runners: ${why}`;

async function listRunners(authed: Authed): Promise<Result<RelayHost[]>> {
	const listed = await authed.api.listHosts();
	return listed.success ? ok(listed.data) : err(unlistedMessage(listed.error.message));
}

/** Record `runner` as `name`, whole (relay URL checked first: a bad one is refused, nothing written). */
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
	putHost(ctx.store(), record);
	return ok(record);
}

function runnerList(runners: readonly RelayHost[]): string {
	return runners.length === 0
		? "your organization has no runners you can use"
		: `runners you can use: ${runners.map((r) => `${r.name} (${r.status})`).join(", ")}`;
}

/** A name no local record holds: never write over another host (ssh, or a pin to a different runner). */
export function localNameFor(ctx: CommandContext, runner: RelayHost): Result<string> {
	const store = ctx.store();
	const name = [runner.name, `${runner.name}.relay`, `${runner.name}.${runner.id.slice(0, 8)}`].find(
		(n) => getHost(store, n) === undefined
	);
	return name === undefined
		? err(`${runner.name}: every local name for this runner is taken; warden host ls`)
		: ok(name);
}

/** Why the Warden Mac called `name` here takes no `platform` claim now, as a claim error. */
function namedMacRefusal(name: string, runner: RelayHost, platform: Platform): string | undefined {
	const why = platform === "ios" ? namedMacWhy(runner) : "a Warden Mac has no Android emulators";
	return why === undefined ? undefined : macRefusal(name, why);
}

/**
 * A recorded Warden Mac: its record says which one, the API whether it takes claims now. When the API does not answer
 * the record is used, and the dial says what is wrong.
 */
async function resolveMac(
	ctx: CommandContext,
	local: HostRecord & { relay: HostRelay },
	platform: Platform
): Promise<Result<ResolvedHost>> {
	const authed = await signedIn(ctx, local.relay);
	if (!authed.success) return ok({ host: local });
	const got = await authed.data.api.getHost(local.relay.hostId);
	if (!got.success) return ok({ host: local });
	const refused = namedMacRefusal(local.name, got.data, platform);
	if (refused !== undefined) return err(refused);
	const recorded = await recordRunner(ctx, local.name, got.data, authed.data);
	return recorded.success ? ok({ host: recorded.data }) : recorded;
}

/**
 * The host `--host <name>` means. A local record wins and costs no API call (an ssh host of the same name as a runner
 * is used; `host ls` shows both); with none, a signed-in member's organization runner of exactly that name is recorded (so the next call needs no
 * API) and used. With a `platform` the host is to be claimed on, so a Warden Mac that takes no claims now is refused.
 * `auto` and `cloud` are `acquireHost`'s.
 */
export async function resolveHost(
	ctx: CommandContext,
	name: string,
	platform?: Platform
): Promise<Result<ResolvedHost>> {
	const local = getHost(ctx.store(), name);
	if (local !== undefined) {
		const { relay } = local;
		if (local.managed !== true || relay === undefined || platform === undefined) return ok({ host: local });
		return resolveMac(ctx, { ...local, relay }, platform);
	}
	const unknown = (why: string) => err(claimError({ code: "HOST_UNKNOWN" }, `no host named ${name}; ${why}`));
	const authed = await signedIn(ctx);
	if (!authed.success) return unknown(`to look among your organization's runners: ${authed.error}`);
	const runners = await listRunners(authed.data);
	if (!runners.success) return unknown(runners.error);
	const runner = findRunner(runners.data, name);
	if (runner === undefined) return unknown(runnerList(runners.data));
	const refused =
		runner.provider === "managed" && platform !== undefined ? namedMacRefusal(name, runner, platform) : undefined;
	if (refused !== undefined) return err(refused);
	const recorded = await recordRunner(ctx, name, runner, authed.data);
	return recorded.success ? ok({ host: recorded.data }) : recorded;
}

/** Why `--host auto` / `cloud` found no runner: `HOST_UNKNOWN` (not signed in, runners not listed, as for `--host <name>`), `NO_CAPACITY` (none can take the device), `credits_exhausted` (no credit for a Warden Mac), `machine_required_for_trial` (a free trial this machine cannot unlock), else uncoded. */
export type AutoHostError = {
	message: string;
	code?: "HOST_UNKNOWN" | "NO_CAPACITY" | "credits_exhausted" | "machine_required_for_trial";
	why: AutoHostWhy;
	billingUrl?: string;
	/** `unlisted` because the API could not answer (network, server error), not because of the login */
	unreadable?: true;
	/**
	 * No Warden Mac is to be had here (the server has none, or not for this organization or member now), so whatever a claim
	 * did before they existed is still its answer.
	 */
	notOffered?: true;
};

/**
 * `session`: the login has expired. `unlisted`: not signed in, or the runners could not be read. `no-runners`: the organization has none this member may
 * use. `none-free`: it has some, none can take the device now. `unusable`: the picked one cannot be recorded or dialled.
 * `mac`: no Warden Mac could be had.
 */
export type AutoHostWhy = "session" | "unlisted" | "no-runners" | "none-free" | "unusable" | "mac";

/** The runner-side hints (`NO_CAPACITY`'s and `HOST_UNKNOWN`'s own are about one host). */
const AUTO_HINT: Record<Extract<NonNullable<AutoHostError["code"]>, "HOST_UNKNOWN" | "NO_CAPACITY">, string> = {
	HOST_UNKNOWN: "sign in with warden login; warden host ls lists the runners you can use",
	NO_CAPACITY: "warden host ls shows each runner's status: start or resume one, or retry once devices free up",
};

/** There is no runner to start, resume or wait for. */
const NO_RUNNERS_HINT =
	"warden host ls lists the runners you can use; an owner or admin adds one in the web app, and iOS needs a Mac";

/** `--host cloud` with no Warden Mac to be had: waiting changes nothing, another kind of device does. */
const NO_MACS_HINT =
	"--host auto takes one of your organization's runners (warden host ls lists them); warden claim ios --remote falls back to a hosted simulator";

function autoHint({ why, notOffered }: AutoHostError, code: keyof typeof AUTO_HINT): string {
	if (why === "no-runners") return NO_RUNNERS_HINT;
	return why === "mac" && notOffered ? NO_MACS_HINT : AUTO_HINT[code];
}

/** Print a `--host auto` failure (`--json`: its code, `capacityReason` `no-runner`, hint) and return its exit code. */
export function reportAutoHostFailure(ctx: CommandContext, scope: string, error: AutoHostError): number {
	if (error.code === undefined) {
		reportError(ctx, scope, error.message);
		return 1;
	}
	if (error.code === "credits_exhausted" || error.code === "machine_required_for_trial") {
		const { code, billingUrl } = error;
		reportError(ctx, scope, error.message, { code, ...(billingUrl !== undefined ? { billingUrl } : {}) });
		return 1;
	}
	const hint = autoHint(error, error.code);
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
 * Why no runner could ever take a `platform` device, however long the wait: there is none, or none is a Mac. Only
 * runners somebody enrolled count, as in `pickAutoRunner`: a Warden Mac is asked for, not waited on.
 */
function noRunnerFor(listed: readonly RelayHost[], platform: Platform): string | undefined {
	const runners = listed.filter((r) => r.provider === undefined);
	if (runners.length === 0) return runnerList([]);
	if (!runners.every((r) => cannotRun(r, platform))) return undefined;
	return "your organization's runners run Android emulators only";
}

/**
 * The best online runner somebody enrolled for `platform` (`hosts/cloud.ts` `pickAutoRunner`), recorded under its name
 * (or `<name>.relay` when a local ssh host holds the name). Nothing usable: why for each runner, as `NO_CAPACITY`.
 */
export async function resolveAutoHost(
	ctx: CommandContext,
	platform: Platform
): Promise<Result<ResolvedHost, AutoHostError>> {
	const fail = (why: AutoHostWhy, message: string, code?: AutoHostError["code"]): ErrorResult<AutoHostError> => ({
		success: false,
		error: code === undefined ? { message, why } : { message, code, why },
	});
	const authed = await signedIn(ctx);
	if (!authed.success)
		return fail(
			"unlisted",
			`--host ${AUTO_HOST} picks one of your organization's runners: ${authed.error}`,
			"HOST_UNKNOWN"
		);
	const runners = await authed.data.api.listHosts();
	if (!runners.success) {
		const why = runners.error.kind === "unauthorized" ? "session" : "unlisted";
		const failed = fail(why, unlistedMessage(runners.error.message), "HOST_UNKNOWN");
		return isUnavailable(runners.error) ? { ...failed, error: { ...failed.error, unreadable: true } } : failed;
	}
	const picked = pickAutoRunner(runners.data, platform);
	if (picked.kind === "none") {
		const never = noRunnerFor(runners.data, platform);
		if (never !== undefined) return fail("no-runners", never, "NO_CAPACITY");
		const why = picked.reasons.map((r) => `${r.name}: ${r.why}`).join("; ");
		return fail("none-free", `no runner can take an ${platform} device now: ${why}`, "NO_CAPACITY");
	}
	const runner = picked.host;
	const store = ctx.store();
	const pinned = listHosts(store).find((h) => h.relay?.hostId === runner.id);
	if (pinned?.relay !== undefined) {
		// this runner already has a local record (an explicit `host add --cloud` pin, or an earlier pick): use it as is
		if (pinned.relay.relayUrl === undefined && runner.relayUrl !== undefined) {
			putHost(store, { ...pinned, relay: { ...pinned.relay, relayUrl: runner.relayUrl } });
		}
		learnNetwork(store, { apiUrl: authed.data.apiUrl, hostId: runner.id }, runner.network);
		const host = getHost(store, pinned.name) ?? pinned;
		return ok({ host, note: `--host ${AUTO_HOST}: using runner ${runner.name} (here ${host.name})` });
	}
	const name = localNameFor(ctx, runner);
	if (!name.success) return fail("unusable", name.error);
	const recorded = await recordRunner(ctx, name.data, runner, authed.data);
	if (!recorded.success) return fail("unusable", recorded.error);
	return ok({ host: recorded.data, note: `--host ${AUTO_HOST}: using runner ${name.data}` });
}
