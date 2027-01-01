import { openSync, readFileSync } from "node:fs";
import { WriteStream } from "node:tty";
import { createApiClient } from "@delacour/warden-api/client";
import type { JsonBody, JsonReply } from "@delacour/warden-api/wire";
import { readHostFacts } from "@delacour/warden-core/host";
import { type AsyncResult, type ErrorResult, err, ok, type Result } from "@delacour/warden-types/result";
import type { CommandContext } from "../context";
import { isWsl } from "../npm/viewer";
import { emit, note, reportError, success, warn } from "../output";
import { authContext } from "../remote/session";
import { selfCommand } from "../self-command";
import { currentBuild } from "../update/build-info";
import { type BackgroundService, backgroundService, thisMachine } from "./background-service";
import {
	type Enrollment,
	forgetEnrollment,
	readEnrollment,
	readEnrollmentPin,
	saveEnrollment,
	validateRelayUrl,
	writeCredential,
} from "./enroll-store";
import { type CredentialVerdict, verifyCredential } from "./enroll-verify";
import { WSL_KEEPALIVE_DOCS } from "./linux-doctor";
import { describeService, type ServiceEnv, type ServiceState } from "./service";
import { enableLinger, lingerCommand } from "./service-systemd";
import { type TailnetLookup, tailnetIp } from "./tailscale";
import type { Connect } from "./uplink";

/**
 * `warden host enroll`: trade a one-time enrollment code (`wre_…`, made in the web app) for a host credential
 * (`whc_…`), keep it in a 0600 file, pin the enrollment, check that the relay accepts the credential
 * (`enroll-verify.ts`) and start the uplink's background service. The code is read from a
 * hidden prompt, `--token-file` or piped stdin, never argv (argv shows in `ps` and shell history). Neither the code
 * nor the credential is ever printed, logged or put in `--json`; every message that carries text from elsewhere
 * goes through `redact` first.
 */

/** What enroll / service reach beyond the context; tests inject all five. */
export type EnrollDeps = {
	/** a person types on stdin (default `process.stdin.isTTY`); `ctx.ui.interactive` also needs stderr to be a TTY */
	stdinTty?: boolean;
	/** hidden one-line prompt; undefined = cancelled */
	readSecret?: (message: string) => Promise<string | undefined>;
	/** the GUI session's user id (default `process.getuid()`) */
	uid?: number;
	/** the warden argv the background service runs (default: this one) */
	self?: readonly string[];
	/** the credential check's socket to the relay */
	connect?: Connect;
};

export type EnrollFlags = {
	tokenFile?: string;
	api?: string;
	/** commander's `--no-service` */
	service?: boolean;
	json?: true;
};

const SCOPE = "host enroll";
const CODE = /^wre_[A-Za-z0-9_-]{8,256}$/;
const CREDENTIAL = /^whc_[A-Za-z0-9_-]{8,512}$/;
const SECRET = /\bw(?:re|hc|dt)_[A-Za-z0-9_-]+/g;
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const REQUEST_TIMEOUT_MS = 30_000;
/** fetch failures where the request never left, so the code is certainly unspent */
const NEVER_SENT = new Set(["ConnectionRefused", "FailedToOpenSocket", "ECONNREFUSED", "ENOTFOUND"]);
/** a runner made from a spent code keeps its name in the org until it is removed there */
const START_OVER =
	"remove this runner in the web app if it is listed there, then run warden host enroll again with a new code";

/** Strip anything shaped like an enrollment code or host credential (and the given secrets) from a message. */
export function redact(text: string, secrets: readonly string[] = []): string {
	let out = text;
	for (const s of secrets) if (s !== "") out = out.split(s).join("[redacted]");
	return out.replace(SECRET, "[redacted]");
}

function fail(ctx: CommandContext, scope: string, message: string): number {
	reportError(ctx, scope, message);
	return 1;
}

export function serviceEnv(ctx: CommandContext, deps: EnrollDeps): ServiceEnv {
	return {
		env: ctx.env,
		exec: ctx.exec,
		uid: deps.uid ?? process.getuid?.() ?? 0,
		...(ctx.sleep ? { sleep: ctx.sleep } : {}),
	};
}

const osOf = (ctx: CommandContext): NodeJS.Platform => ctx.os ?? process.platform;

/** The background service of this OS, or why there is none. */
function serviceFor(ctx: CommandContext, deps: EnrollDeps): Result<BackgroundService> {
	const service = backgroundService(osOf(ctx), serviceEnv(ctx, deps));
	if (service !== undefined) return ok(service);
	return err(
		"warden has no background service for this OS (macOS, Linux and WSL2 only): pass --no-service and run warden host uplink yourself"
	);
}

/**
 * `--api`, else `$WARDEN_API_URL`, else the API of the account this command runs as, else the hosted one. A code
 * exists only on the API that made it, so a login that cannot be read is an error, never a silent fall back.
 */
function chooseApi(ctx: CommandContext, api: string | undefined): Result<string> {
	const explicit = api ?? (ctx.env.WARDEN_API_URL || undefined);
	if (explicit !== undefined) return ok(explicit);
	const auth = authContext(ctx);
	if (!auth.success) return err(`${auth.error} (or pass --api <url>: the warden-api that made the code)`);
	return ok(auth.data.apiUrl);
}

/** The API to enroll with (`chooseApi`); https only, except http to this machine. */
export function enrollApi(ctx: CommandContext, api: string | undefined): Result<string> {
	const chosen = chooseApi(ctx, api);
	if (!chosen.success) return chosen;
	const raw = chosen.data.replace(/\/+$/, "");
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		return err(`--api ${raw} is not a URL`);
	}
	if (url.username !== "" || url.password !== "") return err("--api must have no user info");
	if (url.protocol === "https:") return ok(raw);
	if (url.protocol === "http:" && LOCAL_HOSTS.has(url.hostname)) return ok(raw);
	return err(`--api ${url.protocol}//${url.host}: must be https:// (http:// only for localhost)`);
}

/** The terminal itself, for a prompt that must stay visible while stderr goes to a file; undefined = none. */
function openTerminal(): WriteStream | undefined {
	try {
		return new WriteStream(openSync("/dev/tty", "w"));
	} catch {
		return undefined;
	}
}

const defaultReadSecret = async (message: string): Promise<string | undefined> => {
	const { password, isCancel } = await import("@clack/prompts");
	// never closed here: clack still writes to it after it resolves, and the process ends soon after
	const output = process.stderr.isTTY === true ? process.stderr : (openTerminal() ?? process.stderr);
	const value = await password({ message, mask: "•", output });
	return isCancel(value) ? undefined : value;
};

/** The code: `--token-file`, else a hidden prompt when stdin is a terminal (it would echo), else piped stdin. */
async function readCode(ctx: CommandContext, flags: EnrollFlags, deps: EnrollDeps): Promise<Result<string>> {
	let raw: string;
	if (flags.tokenFile !== undefined) {
		try {
			raw = readFileSync(flags.tokenFile, "utf8");
		} catch (e) {
			const why = e instanceof Error && "code" in e ? String(e.code) : "unreadable";
			return err(`--token-file ${flags.tokenFile}: ${why}`);
		}
	} else if (deps.stdinTty ?? process.stdin.isTTY === true) {
		const typed = await (deps.readSecret ?? defaultReadSecret)("Enrollment code (wre_…, from Runners → Add runner)");
		if (typed === undefined) return err("cancelled");
		raw = typed;
	} else {
		raw = await ctx.readStdin();
	}
	return checkCode(raw);
}

/** A typed or piped code, trimmed. The messages never echo what was given. */
export function checkCode(raw: string): Result<string> {
	const code = raw.trim();
	if (code === "") {
		return err("no enrollment code: paste it at the prompt, pipe it on stdin or pass --token-file <file>");
	}
	if (!CODE.test(code))
		return err("that is not an enrollment code (they start with wre_): copy it again from the web app");
	return ok(code);
}

/** `network`: `tailnet` = Tailscale only, as the code was made. Anything else, or left out by an older API, is `any`. */
type EnrollReply = JsonReply<"enrollHost", 200>;

const ID = /^[A-Za-z0-9_.:-]{1,128}$/;

function parseReply(value: unknown): Result<EnrollReply> {
	const bad: Result<EnrollReply> = err(
		"warden-api sent an unexpected reply to the enrollment (no host id, credential or relay)"
	);
	if (typeof value !== "object" || value === null) return bad;
	const hostId: unknown = Reflect.get(value, "hostId");
	const credential: unknown = Reflect.get(value, "credential");
	const organizationId: unknown = Reflect.get(value, "organizationId");
	const relayUrl: unknown = Reflect.get(value, "relayUrl");
	if (typeof hostId !== "string" || !ID.test(hostId)) return bad;
	if (typeof organizationId !== "string" || !ID.test(organizationId)) return bad;
	if (typeof credential !== "string" || !CREDENTIAL.test(credential)) return bad;
	if (typeof relayUrl !== "string") return bad;
	const relay = validateRelayUrl(relayUrl);
	if (!relay.success) return err(`warden-api sent a relay address warden will not use: ${relay.error}`);
	const network = Reflect.get(value, "network") === "tailnet" ? "tailnet" : "any";
	return ok({ hostId, credential, organizationId, relayUrl: relay.data, network });
}

/** Why the API refused: `error` in warden-api's own replies, `message` in better-auth's and proxies'. */
function serverMessage(body: unknown, secrets: readonly string[]): string {
	if (typeof body !== "object" || body === null) return "";
	const texts: unknown[] = [Reflect.get(body, "error"), Reflect.get(body, "message")];
	const msg = texts.find((t): t is string => typeof t === "string" && t !== "");
	return msg === undefined ? "" : `: ${redact(msg, secrets).slice(0, 200)}`;
}

/** Why a code was not traded for a credential. No text here holds the code. */
export type EnrollFailure =
	/** `detail`: the API's own words, `: <text>` or empty. `billingUrl`: where to pick a plan, on a 402 or a 409 a plan would lift */
	| { kind: "http"; status: number; detail: string; billingUrl?: string }
	/** `unsent`: the request never left, so the code is certainly unspent */
	| { kind: "unreachable"; why: string; unsent: boolean }
	/** answered 200 with something unusable: the code is spent */
	| { kind: "bad-reply"; why: string };

/** The https page a refusal says to pay on. */
function billingPage(body: unknown): string | undefined {
	const url: unknown = typeof body === "object" && body !== null ? Reflect.get(body, "billingUrl") : undefined;
	return typeof url === "string" && URL.canParse(url) && new URL(url).protocol === "https:" ? url : undefined;
}

type HttpFailure = Extract<EnrollFailure, { kind: "http" }>;

function httpError(api: string, { status, detail, billingUrl }: HttpFailure): string {
	// the API checks the plan before it uses the code
	if (status === 402) {
		const where = billingUrl === undefined ? "" : ` at ${billingUrl}`;
		return `warden-api at ${api} did not enroll this Mac (HTTP 402${detail}). The code was not used: pick a plan${where}, then enroll with the same code (it lasts 15 minutes from when it was made), or make a new code for a Tailscale only runner, which needs no paid plan`;
	}
	// the API answers 409 for a taken name or too many runners, and rolls the code back
	if (status === 409) {
		const where = billingUrl === undefined ? "" : ` (plans: ${billingUrl})`;
		return `warden-api at ${api} did not enroll this Mac (HTTP 409${detail})${where}. The code was not used: once an org owner or admin has sorted that out, enroll with the same code (it lasts 15 minutes from when it was made)`;
	}
	if (status === 501) return `warden-api at ${api} does not support host enrollment yet (HTTP 501)`;
	if (status === 429)
		return `warden-api is limiting enrollment attempts (HTTP 429${detail}): wait a minute and try again`;
	if (status >= 400 && status < 500) {
		return `warden-api at ${api} refused the enrollment code (HTTP ${status}${detail}): a code works once, for 15 minutes, and only on the warden that made it. Made on another one (staging, local)? Pass --api <url>. Otherwise codes are single-use: ask an org owner or admin for a new one (Runners → Add runner)`;
	}
	return `warden-api failed (HTTP ${status}${detail}): try again shortly`;
}

/** The failure for the person at the Mac: what happened to the code and what to do. */
function describeEnrollFailure(api: string, failure: EnrollFailure): string {
	switch (failure.kind) {
		case "http":
			return httpError(api, failure);
		case "unreachable": {
			const spent = failure.unsent ? "" : `. The code may be spent: if it is refused next time, ${START_OVER}`;
			return `cannot reach warden-api at ${api}: ${failure.why}${spent}`;
		}
		case "bad-reply":
			return `${failure.why}. The code is spent: ${START_OVER}`;
	}
}

const failed = (error: EnrollFailure): ErrorResult<EnrollFailure> => ({ success: false, error });

/** Why no reply came: `e` is what the fetch threw. */
function unreachable(code: string, e: unknown): EnrollFailure {
	const why = redact(e instanceof Error ? e.message : String(e), [code]);
	const unsent = e instanceof Error && "code" in e && NEVER_SENT.has(String(e.code));
	return { kind: "unreachable", why, unsent };
}

type EnrollAnswer = { ok: true; text: string } | { ok: false; status: number; body: unknown };

/** Send the code, once. A reply whose body breaks off is still an answer (the code was used): an empty one. */
async function sendEnroll(
	ctx: CommandContext,
	api: string,
	body: JsonBody<"enrollHost">
): AsyncResult<EnrollAnswer, EnrollFailure> {
	const fetchFn = ctx.fetch ?? fetch;
	const seen: { response?: Response } = {};
	const client = createApiClient({
		baseUrl: api,
		fetch: async (input, init) => {
			seen.response = await fetchFn(input, init);
			return seen.response;
		},
	});
	try {
		const { data, error, response } = await client.POST("/v1/hosts/enroll", {
			body,
			// a 2xx that is not JSON has its own message below
			parseAs: "text",
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
		});
		return ok(response.ok ? { ok: true, text: data ?? "" } : { ok: false, status: response.status, body: error });
	} catch (e) {
		if (seen.response === undefined) return failed(unreachable(body.token, e));
		const { ok: accepted, status } = seen.response;
		return ok(accepted ? { ok: true, text: "" } : { ok: false, status, body: undefined });
	}
}

/** `POST <api>/v1/hosts/enroll` with the code and this machine's totals; never logs the body. */
async function requestEnroll(ctx: CommandContext, api: string, code: string): AsyncResult<EnrollReply, EnrollFailure> {
	const facts = await (ctx.hostFacts?.() ?? readHostFacts(ctx.exec));
	const sent = await sendEnroll(ctx, api, {
		token: code,
		version: currentBuild().version,
		os: ctx.os ?? process.platform,
		arch: process.arch,
		hardware: {
			totalMemMb: Math.round(facts.totalMem / (1024 * 1024)),
			perfCores: facts.perfCores,
			effCores: facts.effCores,
		},
	});
	if (!sent.success) return sent;
	const answer = sent.data;
	if (!answer.ok) {
		const billingUrl = billingPage(answer.body);
		const detail = serverMessage(answer.body, [code]);
		return failed({ kind: "http", status: answer.status, detail, ...(billingUrl !== undefined ? { billingUrl } : {}) });
	}
	let json: unknown;
	try {
		json = JSON.parse(answer.text);
	} catch {
		return failed({ kind: "bad-reply", why: "warden-api sent an unexpected reply to the enrollment (not JSON)" });
	}
	const reply = parseReply(json);
	return reply.success ? reply : failed({ kind: "bad-reply", why: redact(reply.error, [code]) });
}

export type Enrolled = EnrollReply & { apiUrl: string; tokenFile: string };

/** Trade the code for a credential, save it and pin the enrollment. Neither proven with the relay nor started. */
export async function enrollWithCode(
	ctx: CommandContext,
	o: { api: string; code: string }
): AsyncResult<Enrolled, EnrollFailure> {
	const reply = await requestEnroll(ctx, o.api, o.code);
	if (!reply.success) return reply;
	const { credential, network: _, ...ids } = reply.data;
	const tokenFile = writeCredential(ctx.env, credential);
	saveEnrollment(ctx, { ...ids, apiUrl: o.api, enrolledAt: ctx.now() });
	return ok({ ...reply.data, apiUrl: o.api, tokenFile });
}

/** How members reach this runner; `tailscale` = this machine's own Tailscale now, never its address. */
type EnrolledNetwork = { network: "any"; tailscale: null } | { network: "tailnet"; tailscale: TailnetLookup["kind"] };

/** `verified`: the relay accepted the new credential during enrollment; false = it could not be asked. */
export type EnrollDoc = Enrollment & { verified: boolean; service: ServiceState | null } & EnrolledNetwork;

/** Why enrollment cannot start here, before any code is read (it works once). */
async function enrollBlocker(ctx: CommandContext, flags: EnrollFlags, deps: EnrollDeps): Promise<string | undefined> {
	if (flags.service !== false) {
		const service = serviceFor(ctx, deps);
		if (!service.success) return service.error;
		const problem = await service.data.problem();
		if (problem !== undefined) return problem;
	}
	const existing = readEnrollmentPin(ctx);
	if (existing !== undefined) {
		return `already enrolled as host ${existing.hostId} (org ${existing.organizationId}): warden host unenroll first`;
	}
	return undefined;
}

/** Write the service's file from this enrollment and load it. */
async function installAndStart(
	ctx: CommandContext,
	service: BackgroundService,
	deps: EnrollDeps
): Promise<Result<ServiceState>> {
	service.install(deps.self ?? selfCommand());
	const started = await service.start();
	if (started.success && service.kind === "systemd") await stayUp(ctx, deps);
	return started;
}

/** What a systemd user service needs to outlive a logout, a restart and, in WSL2, its last window. Only ever warns. */
async function stayUp(ctx: CommandContext, deps: EnrollDeps): Promise<void> {
	if (!(await enableLinger(serviceEnv(ctx, deps)))) {
		warn(
			ctx,
			`the runner goes offline when you log out, and does not start at boot, until you run: ${lingerCommand(ctx.env)}`
		);
	}
	if (isWsl(osOf(ctx), ctx.env)) {
		warn(
			ctx,
			`Windows stops WSL when its last window closes: add the task that keeps it running (${WSL_KEEPALIVE_DOCS})`
		);
	}
}

/** Ask the relay about the new credential, before the service opens its own uplink with it. */
export function checkCredential(
	ctx: CommandContext,
	o: { relayUrl: string; credential: string; timeoutMs?: number },
	deps: EnrollDeps
): Promise<CredentialVerdict> {
	return verifyCredential({
		...o,
		hello: { version: currentBuild().version, os: ctx.os ?? process.platform, arch: process.arch },
		...(deps.connect !== undefined ? { connect: deps.connect } : {}),
	});
}

function enrolledNotes(ctx: CommandContext, service: ServiceState | null, tokenFile: string): void {
	if (service === null) {
		note(ctx, `no service installed: run warden host uplink --token-file ${tokenFile}`);
		return;
	}
	success(ctx, `uplink service: ${describeService(service)}`);
	const log = backgroundService(osOf(ctx), serviceEnv(ctx, {}))?.log;
	note(ctx, `${log === undefined ? "" : `logs: ${log}; `}check it with warden host doctor`);
}

async function enrolledNetwork(ctx: CommandContext, network: EnrollReply["network"]): Promise<EnrolledNetwork> {
	if (network === "any") return { network, tailscale: null };
	return { network, tailscale: (await tailnetIp(ctx.exec)).kind };
}

/** A Tailscale only runner with no Tailscale is enrolled all the same (the code is spent), so this only ever warns. */
function networkNotes(ctx: CommandContext, enrolled: EnrolledNetwork, json: boolean): void {
	if (enrolled.network === "any") return;
	switch (enrolled.tailscale) {
		case "up":
			if (!json) success(ctx, `Tailscale only: members reach ${thisMachine(osOf(ctx))} over your tailnet`);
			return;
		case "down":
		case "not-installed":
			warn(
				ctx,
				"this runner is Tailscale only, and Tailscale is not connected here: nobody can use it until you connect Tailscale"
			);
			return;
		case "unknown":
			warn(ctx, "this runner is Tailscale only, but warden could not check Tailscale here: run warden host doctor");
			return;
	}
}

export async function enrollHost(ctx: CommandContext, flags: EnrollFlags, deps: EnrollDeps = {}): Promise<number> {
	const blocked = await enrollBlocker(ctx, flags, deps);
	if (blocked !== undefined) return fail(ctx, SCOPE, blocked);
	const api = enrollApi(ctx, flags.api);
	if (!api.success) return fail(ctx, SCOPE, api.error);
	note(ctx, `enrolling with ${api.data}`);
	const code = await readCode(ctx, flags, deps);
	if (!code.success) return fail(ctx, SCOPE, code.error);
	const made = await enrollWithCode(ctx, { api: api.data, code: code.data });
	if (!made.success) return fail(ctx, SCOPE, redact(describeEnrollFailure(api.data, made.error), [code.data]));
	const { credential, network, tokenFile, apiUrl, ...ids } = made.data;

	note(ctx, "checking the new credential with the relay");
	const verdict = await checkCredential(ctx, { relayUrl: ids.relayUrl, credential }, deps);
	if (verdict.kind === "refused") {
		forgetEnrollment(ctx);
		return fail(
			ctx,
			SCOPE,
			`the relay refused the new credential (${verdict.code}), so ${thisMachine(osOf(ctx))} is not enrolled: ${START_OVER}`
		);
	}
	if (verdict.kind === "unconfirmed") {
		// kept: the code is spent, and the credential may well be good
		warn(
			ctx,
			`could not confirm that the relay accepts this runner's credential (${verdict.why}): the uplink keeps trying; check it with warden host doctor`
		);
	}

	let service: ServiceState | null = null;
	if (flags.service !== false) {
		const background = serviceFor(ctx, deps);
		const started = background.success ? await installAndStart(ctx, background.data, deps) : background;
		if (!started.success) {
			return fail(
				ctx,
				SCOPE,
				`enrolled as host ${ids.hostId}, but the uplink service did not start: ${started.error} (then: warden host service start)`
			);
		}
		service = started.data;
	}
	const enrolled = await enrolledNetwork(ctx, network);
	const verified = verdict.kind === "accepted";
	const doc: EnrollDoc = { ...ids, apiUrl, tokenFile, verified, service, ...enrolled };
	const text = `enrolled as host ${ids.hostId} in org ${ids.organizationId} (relay ${ids.relayUrl})`;
	emit(ctx, flags.json === true, doc, text, { scope: SCOPE, detail: ids.hostId });
	if (flags.json !== true && verified) success(ctx, "the relay accepted this runner's credential");
	if (flags.json !== true) enrolledNotes(ctx, service, tokenFile);
	networkNotes(ctx, enrolled, flags.json === true);
	return 0;
}

/** `warden host unenroll`: stop and remove the service, delete the credential and the pin. Idempotent. */
export async function unenrollHost(
	ctx: CommandContext,
	flags: { json?: true },
	deps: EnrollDeps = {}
): Promise<number> {
	const scope = "host unenroll";
	const pin = readEnrollmentPin(ctx);
	const service = serviceFor(ctx, deps);
	if (service.success) {
		const removed = await service.data.uninstall();
		if (!removed.success) return fail(ctx, scope, removed.error);
	}
	forgetEnrollment(ctx);
	if (pin === undefined) {
		emit(ctx, flags.json === true, { unenrolled: false }, "not enrolled: nothing to remove");
		return 0;
	}
	const listed = stillListed(osOf(ctx));
	emit(
		ctx,
		flags.json === true,
		{ unenrolled: true, hostId: pin.hostId, stillListed: true, note: listed },
		`unenrolled host ${pin.hostId}: service, credential and pin removed\n${listed}`
	);
	return 0;
}

/** Unenroll is local: no route revokes the credential, so the runner stays in the org until removed there. */
const stillListed = (os: NodeJS.Platform): string =>
	`${thisMachine(os)} only: the runner stays listed in the web app until an org owner or admin removes it there`;

export type ServiceAction = "status" | "start" | "stop";

async function runServiceAction(
	ctx: CommandContext,
	action: ServiceAction,
	service: BackgroundService,
	deps: EnrollDeps
): Promise<Result<ServiceState>> {
	const problem = await service.problem();
	if (problem !== undefined) return err(problem);
	if (action === "status") return ok(await service.status());
	if (action === "stop") return service.stop();
	if (readEnrollment(ctx) === undefined) return err("not enrolled: run warden host enroll first");
	return installAndStart(ctx, service, deps);
}

/** `warden host service status|start|stop`. `start` rewrites the plist or unit from the enrollment first. */
export async function hostService(
	ctx: CommandContext,
	action: ServiceAction,
	flags: { json?: true },
	deps: EnrollDeps = {}
): Promise<number> {
	const scope = `host service ${action}`;
	const service = serviceFor(ctx, deps);
	if (!service.success) return fail(ctx, scope, service.error);
	const { kind, file } = service.data;
	const state = await runServiceAction(ctx, action, service.data, deps);
	if (!state.success) return fail(ctx, scope, state.error);
	const doc = { ...(kind === "launchd" ? { plist: file } : { unit: file }), state: state.data };
	emit(ctx, flags.json === true, doc, `uplink service: ${describeService(state.data)}`, { scope, detail: file });
	if (action !== "status" || state.data.kind === "running") return 0;
	if (flags.json !== true && readEnrollment(ctx) === undefined) warn(ctx, "not enrolled: warden host enroll");
	return 1;
}
