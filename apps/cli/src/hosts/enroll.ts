import { openSync, readFileSync } from "node:fs";
import { WriteStream } from "node:tty";
import { readHostFacts } from "@delacour/warden-core/host";
import { err, ok, type Result } from "@delacour/warden-types/result";
import type { CommandContext } from "../context";
import { emit, note, reportError, success, warn } from "../output";
import { authContext } from "../remote/session";
import { selfCommand } from "../self-command";
import { currentBuild } from "../update/build-info";
import {
	type Enrollment,
	forgetEnrollment,
	readEnrollment,
	readEnrollmentPin,
	saveEnrollment,
	validateRelayUrl,
	writeCredential,
} from "./enroll-store";
import {
	describeService,
	installService,
	type ServiceEnv,
	type ServiceState,
	servicePaths,
	serviceStatus,
	startService,
	stopService,
	uninstallService,
} from "./service";
import { stopDetached, uninstallSystemdUnit } from "./service-linux";

/**
 * `warden host enroll`: trade a one-time enrollment code (`wre_…`, made in the web app) for a host credential
 * (`whc_…`), keep it in a 0600 file, pin the enrollment and start the uplink LaunchAgent. The code is read from a
 * hidden prompt, `--token-file` or piped stdin, never argv (argv shows in `ps` and shell history). Neither the code
 * nor the credential is ever printed, logged or put in `--json`; every message that carries text from elsewhere
 * goes through `redact` first.
 */

/** What enroll / service reach beyond the context; tests inject all four. */
export type EnrollDeps = {
	/** a person types on stdin (default `process.stdin.isTTY`); `ctx.ui.interactive` also needs stderr to be a TTY */
	stdinTty?: boolean;
	/** hidden one-line prompt; undefined = cancelled */
	readSecret?: (message: string) => Promise<string | undefined>;
	/** the GUI session's user id (default `process.getuid()`) */
	uid?: number;
	/** the warden argv the LaunchAgent runs (default: this one) */
	self?: readonly string[];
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
const SECRET = /\bw(?:re|hc)_[A-Za-z0-9_-]+/g;
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const REQUEST_TIMEOUT_MS = 30_000;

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

function serviceEnv(ctx: CommandContext, deps: EnrollDeps): ServiceEnv {
	return { env: ctx.env, exec: ctx.exec, uid: deps.uid ?? process.getuid?.() ?? 0 };
}

const isMac = (ctx: CommandContext) => (ctx.os ?? process.platform) === "darwin";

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

type EnrollReply = { hostId: string; credential: string; organizationId: string; relayUrl: string };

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
	return ok({ hostId, credential, organizationId, relayUrl: relay.data });
}

/** Why the API refused: `error` in warden-api's own replies, `message` in better-auth's and proxies'. */
async function serverMessage(res: Response, secrets: readonly string[]): Promise<string> {
	try {
		const body: unknown = await res.json();
		if (typeof body !== "object" || body === null) return "";
		const texts: unknown[] = [Reflect.get(body, "error"), Reflect.get(body, "message")];
		const msg = texts.find((t): t is string => typeof t === "string" && t !== "");
		return msg === undefined ? "" : `: ${redact(msg, secrets).slice(0, 200)}`;
	} catch {
		return "";
	}
}

function httpError(status: number, api: string, detail: string): string {
	if (status === 501) return `warden-api at ${api} does not support host enrollment yet (HTTP 501)`;
	if (status === 429)
		return `warden-api is limiting enrollment attempts (HTTP 429${detail}): wait a minute and try again`;
	if (status >= 400 && status < 500) {
		return `warden-api at ${api} refused the enrollment code (HTTP ${status}${detail}): a code works once, for 15 minutes, and only on the warden that made it. Made on another one (staging, local)? Pass --api <url>. Otherwise codes are single-use: ask an org owner or admin for a new one (Runners → Add runner)`;
	}
	return `warden-api failed (HTTP ${status}${detail}): try again shortly`;
}

/** `POST <api>/v1/hosts/enroll` with the code and this machine's totals; never logs the body. */
async function requestEnroll(
	ctx: CommandContext,
	api: string,
	code: string,
	imageKey: string | undefined
): Promise<Result<EnrollReply>> {
	const facts = await (ctx.hostFacts?.() ?? readHostFacts(ctx.exec));
	const body = {
		token: code,
		version: currentBuild().version,
		os: ctx.os ?? process.platform,
		arch: process.arch,
		hardware: {
			totalMemMb: Math.round(facts.totalMem / (1024 * 1024)),
			perfCores: facts.perfCores,
			effCores: facts.effCores,
		},
		...(imageKey === undefined ? {} : { imageKey }),
	};
	const fetchFn = ctx.fetch ?? fetch;
	let res: Response;
	try {
		res = await fetchFn(`${api}/v1/hosts/enroll`, {
			method: "POST",
			headers: { "content-type": "application/json", accept: "application/json" },
			body: JSON.stringify(body),
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
		});
	} catch (e) {
		return err(`cannot reach warden-api at ${api}: ${redact(e instanceof Error ? e.message : String(e), [code])}`);
	}
	if (!res.ok) return err(httpError(res.status, api, await serverMessage(res, [code])));
	let json: unknown;
	try {
		json = await res.json();
	} catch {
		return err("warden-api sent an unexpected reply to the enrollment (not JSON)");
	}
	return parseReply(json);
}

export type EnrollDoc = Enrollment & { service: ServiceState | null };

/** Why enrollment cannot start here, before any code is read. */
function enrollBlocker(ctx: CommandContext, flags: EnrollFlags): string | undefined {
	if (flags.service !== false && !isMac(ctx)) {
		return "the background service is macOS only: pass --no-service and run warden host uplink yourself";
	}
	const existing = readEnrollmentPin(ctx);
	if (existing !== undefined) {
		return `already enrolled as host ${existing.hostId} (org ${existing.organizationId}): warden host unenroll first`;
	}
	return undefined;
}

export type Enrolled = Omit<Enrollment, "tokenFile"> & { tokenFile: string };

/**
 * Trade the code for a credential, save it and pin the enrollment (no service). `imageKey` names the cached image a
 * provisioned machine started from.
 */
export async function enrollWithCode(
	ctx: CommandContext,
	o: { api: string; code: string; imageKey?: string }
): Promise<Result<Enrolled>> {
	const reply = await requestEnroll(ctx, o.api, o.code, o.imageKey);
	if (!reply.success) return err(redact(reply.error, [o.code]));
	const { credential, ...ids } = reply.data;
	const tokenFile = writeCredential(ctx.env, credential);
	saveEnrollment(ctx, { ...ids, apiUrl: o.api, enrolledAt: ctx.now() });
	return ok({ ...ids, apiUrl: o.api, tokenFile });
}

/** Write the plist from this enrollment and load it. */
async function installAndStart(ctx: CommandContext, deps: EnrollDeps): Promise<Result<ServiceState>> {
	const s = serviceEnv(ctx, deps);
	installService(s, deps.self ?? selfCommand());
	return startService(s);
}

function enrolledNotes(ctx: CommandContext, service: ServiceState | null, tokenFile: string): void {
	if (service === null) {
		note(ctx, `no service installed: run warden host uplink --token-file ${tokenFile}`);
		return;
	}
	success(ctx, `uplink service: ${describeService(service)}`);
	note(ctx, `logs: ${servicePaths(ctx.env).stdout}; check it with warden host doctor`);
}

export async function enrollHost(ctx: CommandContext, flags: EnrollFlags, deps: EnrollDeps = {}): Promise<number> {
	const blocked = enrollBlocker(ctx, flags);
	if (blocked !== undefined) return fail(ctx, SCOPE, blocked);
	const api = enrollApi(ctx, flags.api);
	if (!api.success) return fail(ctx, SCOPE, api.error);
	note(ctx, `enrolling with ${api.data}`);
	const code = await readCode(ctx, flags, deps);
	if (!code.success) return fail(ctx, SCOPE, code.error);
	const enrolled = await enrollWithCode(ctx, { api: api.data, code: code.data });
	if (!enrolled.success) return fail(ctx, SCOPE, enrolled.error);
	const { tokenFile, apiUrl, ...ids } = enrolled.data;

	let service: ServiceState | null = null;
	if (flags.service !== false) {
		const started = await installAndStart(ctx, deps);
		if (!started.success) {
			return fail(
				ctx,
				SCOPE,
				`enrolled as host ${ids.hostId}, but the uplink service did not start: ${started.error} (then: warden host service start)`
			);
		}
		service = started.data;
	}
	const doc: EnrollDoc = { ...ids, apiUrl, tokenFile, service };
	const text = `enrolled as host ${ids.hostId} in org ${ids.organizationId} (relay ${ids.relayUrl})`;
	emit(ctx, flags.json === true, doc, text, { scope: SCOPE, detail: ids.hostId });
	if (flags.json !== true) enrolledNotes(ctx, service, tokenFile);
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
	if (isMac(ctx)) {
		const removed = await uninstallService(serviceEnv(ctx, deps));
		if (!removed.success) return fail(ctx, scope, removed.error);
	}
	if ((ctx.os ?? process.platform) === "linux") {
		const removed = await uninstallSystemdUnit(serviceEnv(ctx, deps));
		if (!removed.success) return fail(ctx, scope, removed.error);
		await stopDetached({ env: ctx.env, exec: ctx.exec, os: "linux" });
	}
	forgetEnrollment(ctx);
	if (pin === undefined) {
		emit(ctx, flags.json === true, { unenrolled: false }, "not enrolled: nothing to remove");
		return 0;
	}
	emit(
		ctx,
		flags.json === true,
		{ unenrolled: true, hostId: pin.hostId, stillListed: true, note: STILL_LISTED },
		`unenrolled host ${pin.hostId}: service, credential and pin removed\n${STILL_LISTED}`
	);
	return 0;
}

/** Unenroll is local: no route revokes the credential, so the runner stays in the org until removed there. */
export const STILL_LISTED =
	"this Mac only: the runner stays listed in the web app until an org owner or admin removes it there";

export type ServiceAction = "status" | "start" | "stop";

async function runServiceAction(
	ctx: CommandContext,
	action: ServiceAction,
	deps: EnrollDeps
): Promise<Result<ServiceState>> {
	const s = serviceEnv(ctx, deps);
	if (action === "status") return ok(await serviceStatus(s));
	if (action === "stop") return stopService(s);
	if (readEnrollment(ctx) === undefined) return err("not enrolled: run warden host enroll first");
	return installAndStart(ctx, deps);
}

/** `warden host service status|start|stop`. `start` rewrites the plist from the enrollment first. */
export async function hostService(
	ctx: CommandContext,
	action: ServiceAction,
	flags: { json?: true },
	deps: EnrollDeps = {}
): Promise<number> {
	const scope = `host service ${action}`;
	if (!isMac(ctx)) return fail(ctx, scope, "the background service is macOS only (LaunchAgent)");
	const state = await runServiceAction(ctx, action, deps);
	if (!state.success) return fail(ctx, scope, state.error);
	const { plist } = servicePaths(ctx.env);
	emit(ctx, flags.json === true, { plist, state: state.data }, `uplink service: ${describeService(state.data)}`, {
		scope,
		detail: plist,
	});
	if (action !== "status" || state.data.kind === "running") return 0;
	if (flags.json !== true && readEnrollment(ctx) === undefined) warn(ctx, "not enrolled: warden host enroll");
	return 1;
}
