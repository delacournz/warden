import type { CommandContext } from "../context";
import type { HostBootstrapJson } from "../contracts/host-bootstrap.schema";
import { SCHEMA_VERSIONS } from "../contracts/versions";
import { emit, note, reportError } from "../output";
import { selfCommand } from "../self-command";
import {
	checkCode,
	checkCredential,
	type EnrollDeps,
	type EnrollFailure,
	enrollApi,
	enrollWithCode,
	redact,
	serviceEnv,
} from "./enroll";
import { forgetEnrollment, readEnrollment } from "./enroll-store";
import {
	describeService,
	installedEnvironment,
	installService,
	type ServiceEnv,
	serviceStatus,
	startService,
} from "./service";
import { SERVICE_LABEL } from "./service-label";
import { hostToken } from "./uplink-run";

/**
 * `warden host bootstrap`: what a server runs on a Mac it started, with a one-time enrollment code on stdin. Nobody is at
 * the machine, so it never prompts, prints one JSON document either way, and gives each kind of failure its own exit code.
 *
 * It proves the credential with the relay and only then starts the LaunchAgent: a second uplink would end the agent's for
 * good (4409), so once the agent runs nothing here dials. That order also means a running agent had a good credential, and
 * a machine whose agent is down can be bootstrapped again: its credential is tried first, and replaced with the new code
 * only when the relay refuses it. Nothing is decided by the clock, which may jump while the machine is still booting.
 */

export type BootstrapStatus = HostBootstrapJson["status"];
type FailureStatus = Exclude<BootstrapStatus, "serving">;

/** One exit code per failure. Clear of the codes other commands use (0-15, 75, 124, 130). */
export const BOOTSTRAP_EXIT: Record<FailureStatus, number> = {
	failed: 1,
	"code-refused": 30,
	"api-unavailable": 31,
	"relay-unavailable": 32,
	"relay-refused": 33,
	"service-failed": 34,
};

export type BootstrapDeps = {
	stdinTimeoutMs?: number;
	relayTimeoutMs?: number;
};

const SCOPE = "host bootstrap";
/** The caller has the code in hand. With the 30 s API request the whole run stays under two minutes. */
const STDIN_TIMEOUT_MS = 10_000;
const RELAY_TIMEOUT_MS = 15_000;
/** Tries at replacing an agent that is still ending, about 0.2 s apart. */
const REPLACE_POLLS = 150;

type Failure = { status: FailureStatus; message: string };
type Serving = Extract<HostBootstrapJson, { status: "serving" }>;
type Step<T> = { success: true; data: T } | { success: false; error: Failure };
type Deps = EnrollDeps & BootstrapDeps;

const fail = (status: FailureStatus, message: string): { success: false; error: Failure } => ({
	success: false,
	error: { status, message },
});

/** Short: whoever started the machine may show only the end of stderr, to somebody who is not at it. */
function enrollFailure(failure: EnrollFailure): Failure {
	switch (failure.kind) {
		case "http": {
			const answer = `HTTP ${failure.status}${failure.detail}`;
			const refused = failure.status >= 400 && failure.status < 500 && failure.status !== 429;
			return refused
				? { status: "code-refused", message: `the enrollment code was refused (${answer})` }
				: { status: "api-unavailable", message: `the warden API could not enroll this machine (${answer})` };
		}
		case "unreachable":
			return { status: "api-unavailable", message: `cannot reach the warden API: ${failure.why}` };
		case "bad-reply":
			return { status: "api-unavailable", message: failure.why };
	}
}

/** All of stdin, or what there is of it (nothing) when nobody closes it in time. */
async function pipedInput(ctx: CommandContext, deps: Deps): Promise<string> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<string>((resolve) => {
		timer = setTimeout(() => resolve(""), deps.stdinTimeoutMs ?? STDIN_TIMEOUT_MS);
	});
	try {
		return await Promise.race([ctx.readStdin(), timeout]);
	} finally {
		clearTimeout(timer);
	}
}

/** Does the relay take this credential? Only asked while no agent runs. */
async function prove(
	ctx: CommandContext,
	o: { relayUrl: string; credential: string },
	deps: Deps
): Promise<Step<void>> {
	const verdict = await checkCredential(ctx, { ...o, timeoutMs: deps.relayTimeoutMs ?? RELAY_TIMEOUT_MS }, deps);
	switch (verdict.kind) {
		case "accepted":
			return { success: true, data: undefined };
		case "refused":
			return fail("relay-refused", `the relay refused this machine's credential (${verdict.code})`);
		case "unconfirmed":
			return fail("relay-unavailable", `cannot reach the relay: ${verdict.why}`);
	}
}

/**
 * The credential an earlier run left: `kept` when the relay takes it, `none` when there is none or it is refused (then it
 * is forgotten). A relay that does not answer says nothing about it, so it stays and this run ends.
 */
async function earlierEnrollment(ctx: CommandContext, deps: Deps): Promise<Step<"kept" | "none">> {
	const enrollment = readEnrollment(ctx);
	if (enrollment === undefined) return { success: true, data: "none" };
	const credential = hostToken(enrollment.tokenFile);
	if (credential.success) {
		const { relayUrl } = enrollment;
		const proven = await prove(ctx, { relayUrl, credential: credential.data }, deps);
		if (proven.success) return { success: true, data: "kept" };
		if (proven.error.status !== "relay-refused") return proven;
	}
	forgetEnrollment(ctx);
	return { success: true, data: "none" };
}

async function enroll(ctx: CommandContext, api: string, input: string, deps: Deps): Promise<Step<void>> {
	const code = checkCode(input);
	if (!code.success) return fail("code-refused", "no usable enrollment code on stdin");
	const made = await enrollWithCode(ctx, { api, code: code.data });
	if (!made.success) return { success: false, error: enrollFailure(made.error) };
	const proven = await prove(ctx, made.data, deps);
	if (!proven.success && proven.error.status === "relay-refused") forgetEnrollment(ctx);
	return proven;
}

/** The document for the running agent, or undefined when none runs from this enrollment. */
async function serving(ctx: CommandContext, s: ServiceEnv, alreadyEnrolled: boolean): Promise<Serving | undefined> {
	const enrollment = readEnrollment(ctx);
	if (enrollment === undefined) return undefined;
	const state = await serviceStatus(s);
	if (state.kind !== "running") return undefined;
	return {
		schemaVersion: SCHEMA_VERSIONS["warden.host.bootstrap"],
		status: "serving",
		alreadyEnrolled,
		hostId: enrollment.hostId,
		organizationId: enrollment.organizationId,
		service: { label: SERVICE_LABEL, pid: state.pid, environment: await installedEnvironment(s) },
	};
}

async function start(
	ctx: CommandContext,
	s: ServiceEnv,
	self: readonly string[],
	alreadyEnrolled: boolean
): Promise<Step<Serving>> {
	installService(s, self);
	const started = await startService(s);
	if (!started.success) return fail("service-failed", `the uplink service did not start: ${started.error}`);
	const doc = await serving(ctx, s, alreadyEnrolled);
	if (doc !== undefined) return { success: true, data: doc };
	return fail("service-failed", `the uplink service did not stay up: ${describeService(started.data)}`);
}

async function bootstrap(ctx: CommandContext, deps: Deps): Promise<Step<Serving>> {
	if ((ctx.os ?? process.platform) !== "darwin") return fail("failed", "only a Mac can be bootstrapped as a runner");
	if (deps.stdinTty ?? process.stdin.isTTY === true) {
		return fail("failed", "pipe the enrollment code on stdin (at the Mac itself, use warden host enroll)");
	}
	// before any early return: a writer whose pipe closes unread fails
	const input = await pipedInput(ctx, deps);
	// never the login's or the hosted API: a code exists only on the API that made it
	if (!ctx.env.WARDEN_API_URL) return fail("failed", "set WARDEN_API_URL to the API that made the code");
	const api = enrollApi(ctx, ctx.env.WARDEN_API_URL);
	if (!api.success) return fail("failed", api.error);

	const s: ServiceEnv = { ...serviceEnv(ctx, deps), replacePolls: REPLACE_POLLS };
	const running = await serving(ctx, s, true);
	if (running !== undefined) return { success: true, data: running };

	const earlier = await earlierEnrollment(ctx, deps);
	if (!earlier.success) return earlier;
	if (earlier.data === "none") {
		note(ctx, "enrolling this machine");
		const enrolled = await enroll(ctx, api.data, input, deps);
		if (!enrolled.success) return enrolled;
	}
	return start(ctx, s, deps.self ?? selfCommand(), earlier.data === "kept");
}

export async function bootstrapHost(ctx: CommandContext, flags: { json?: true }, deps: Deps = {}): Promise<number> {
	let result: Step<Serving>;
	try {
		result = await bootstrap(ctx, deps);
	} catch (e) {
		result = fail("failed", e instanceof Error ? e.message : String(e));
	}
	const json = flags.json === true;
	if (result.success) {
		const { hostId, organizationId } = result.data;
		emit(ctx, json, result.data, `serving as host ${hostId} in org ${organizationId}`, {
			scope: SCOPE,
			detail: hostId,
		});
		return 0;
	}
	const { status } = result.error;
	const message = redact(result.error.message);
	const doc: HostBootstrapJson = { schemaVersion: SCHEMA_VERSIONS["warden.host.bootstrap"], status, message };
	if (json) ctx.out(JSON.stringify(doc, null, 2));
	reportError(ctx, SCOPE, message);
	return BOOTSTRAP_EXIT[status];
}
