import { type ApiClient, type ApiFetch, createApiClient } from "@delacour/warden-api/client";
import { type AsyncResult, ok, type Result } from "@delacour/warden-types/result";
import { decodeControl } from "../hosts/relay-protocol";
import type {
	ApiError,
	Billing,
	CreateRemoteDevice,
	DeviceBilling,
	DeviceCode,
	DeviceTokenPoll,
	DirectTicket,
	LedgerEntry,
	LedgerKind,
	LedgerPage,
	Me,
	Organization,
	RelayHost,
	RelayHostCapacity,
	RelayHostDirect,
	RelayHostPolicy,
	RelayHostStatus,
	RemoteConnectionState,
	RemoteDevice,
	RevylApproval,
	RtcIce,
	RtcIceServer,
	SlugAvailability,
	StopReason,
	Topup,
	TrialState,
	ViewerScope,
	ViewerToken,
} from "./api.types";
import {
	MAC_STATES,
	type MacAcquired,
	type MacInstance,
	type MacStartFailure,
	type MacState,
	type ManagedMac,
} from "./api.types";

export type Fetch = ApiFetch;

/** The OAuth client id warden-api's device-authorization plugin accepts for `warden login`. */
export const WARDEN_CLI_CLIENT_ID = "warden-cli";

const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code" as const;

/** Everything the CLI asks warden-api. `token` unset = only the login endpoints work. */
export type WardenApi = {
	deviceCode: () => AsyncResult<DeviceCode, ApiError>;
	deviceToken: (deviceCode: string) => AsyncResult<DeviceTokenPoll, ApiError>;
	me: () => AsyncResult<Me, ApiError>;
	signOut: () => AsyncResult<void, ApiError>;
	listOrganizations: () => AsyncResult<Organization[], ApiError>;
	setActiveOrganization: (organizationId: string) => AsyncResult<void, ApiError>;
	/** better-auth `check-slug`: `taken` is its `ORGANIZATION_SLUG_ALREADY_TAKEN`; any other failure is an error. */
	checkOrganizationSlug: (slug: string) => AsyncResult<SlugAvailability, ApiError>;
	/** Create an organization you own; better-auth makes it the session's active one. */
	createOrganization: (input: { name: string; slug: string }) => AsyncResult<Organization, ApiError>;
	/** `machine` = the hashed machine id, sent as `X-Warden-Machine` (it activates the free trial) */
	createDevice: (request: CreateRemoteDevice, opts?: { machine?: string }) => AsyncResult<RemoteDevice, ApiError>;
	getDevice: (id: string) => AsyncResult<RemoteDevice, ApiError>;
	listDevices: () => AsyncResult<RemoteDevice[], ApiError>;
	stopDevice: (id: string) => AsyncResult<{ stopped: boolean }, ApiError>;
	/** push the device's idle deadline out by its idle timeout (what `warden heartbeat` does for remote leases) */
	heartbeatDevice: (id: string) => AsyncResult<RemoteDevice, ApiError>;
	/** mint a viewer token for one device; `ttlS` is clamped server-side to 60..1800 (default 600) */
	viewerToken: (id: string, scope: ViewerScope, ttlS?: number) => AsyncResult<ViewerToken, ApiError>;
	/** short-lived TURN (+ STUN) servers for a live stream, `ttlS` 60..600 (server default 600) */
	iceServers: (ttlS?: number) => AsyncResult<RtcIce, ApiError>;
	/** record this machine's hashed id against the user (after `warden login`) */
	registerMachine: (hash: string) => AsyncResult<void, ApiError>;
	getBilling: () => AsyncResult<Billing, ApiError>;
	/** newest first; `before` = the last page's `nextBefore` */
	listLedger: (opts?: { limit?: number; before?: string }) => AsyncResult<LedgerPage, ApiError>;
	/** owner/admin only (403 `BILLING_ROLE` otherwise) */
	createTopup: (amountUsd: number) => AsyncResult<Topup, ApiError>;
	/** Macs reachable through the relay: self-hosted ones on `warden host serve --uplink`, and hosted ones */
	listHosts: () => AsyncResult<RelayHost[], ApiError>;
	getHost: (id: string) => AsyncResult<RelayHost, ApiError>;
	/**
	 * a Warden Mac to claim iOS simulators on, started when none has room. `machine` = hashed machine id, sent as
	 * `X-Warden-Machine` as for `createDevice`
	 */
	acquireMac: (opts?: { machine?: string }) => AsyncResult<MacAcquired, ApiError>;
	/** `machine` as on a relayed dial, so leases keep their owner whichever way the runner is reached */
	createDirectTicket: (hostId: string, machine: string) => AsyncResult<DirectTicket, ApiError>;
};

/** `organization` (id or slug) is sent as `X-Warden-Organization` with a token: the org this call acts for. */
export type WardenApiOptions = { baseUrl: string; token?: string; organization?: string; fetch?: Fetch };

function fail<E>(error: E): { success: false; error: E } {
	return { success: false, error };
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

/** Map a non-2xx body (warden-api's `{success:false,error,code}` or better-auth's `{message,code}`) to an ApiError. */
function httpError(status: number, body: unknown): ApiError {
	const record = isRecord(body) ? body : {};
	const message = str(record.error) ?? str(record.message) ?? `HTTP ${status}`;
	const code = str(record.code);
	if (status === 401) return { kind: "unauthorized", message };
	if (status === 404) return { kind: "not_found", message };
	if (status === 402 || status === 403) {
		const billingUrl = str(record.billingUrl);
		const kind = status === 402 ? "payment_required" : "forbidden";
		return { kind, ...(code ? { code } : {}), message, ...(billingUrl ? { billingUrl } : {}) };
	}
	return { kind: "http", status, ...(code ? { code } : {}), message };
}

/** better-auth's error code for a slug another organization has. */
export const SLUG_TAKEN = "ORGANIZATION_SLUG_ALREADY_TAKEN";

const STOP_REASONS: readonly StopReason[] = ["user", "idle", "credits_exhausted", "error"];
const TRIAL_STATES: readonly TrialState[] = ["none", "held", "active", "revoked"];
const LEDGER_KINDS: readonly LedgerKind[] = ["grant", "grant_revoked", "topup", "usage", "refund", "dispute", "adjust"];

const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

function oneOf<T extends string>(values: readonly T[], v: unknown): T | undefined {
	return values.find((x) => x === v);
}

function parseDeviceBilling(value: unknown): DeviceBilling | undefined {
	if (!isRecord(value)) return undefined;
	const balanceUsd = num(value.balanceUsd);
	return balanceUsd !== undefined && typeof value.lowBalance === "boolean"
		? { balanceUsd, lowBalance: value.lowBalance }
		: undefined;
}

function parseBilling(value: unknown): Billing | undefined {
	if (!isRecord(value) || !isRecord(value.trial)) return undefined;
	const balanceUsd = num(value.balanceUsd);
	const ratePerMinuteUsd = num(value.ratePerMinuteUsd);
	const estMinutesLeft = num(value.estMinutesLeft);
	const state = oneOf(TRIAL_STATES, value.trial.state);
	const amountUsd = num(value.trial.amountUsd);
	const billingUrl = str(value.billingUrl);
	const macRatePerMinuteUsd = num(value.macRatePerMinuteUsd);
	if (
		balanceUsd === undefined ||
		ratePerMinuteUsd === undefined ||
		estMinutesLeft === undefined ||
		typeof value.lowBalance !== "boolean" ||
		state === undefined ||
		amountUsd === undefined ||
		billingUrl === undefined
	) {
		return undefined;
	}
	return {
		balanceUsd,
		ratePerMinuteUsd,
		estMinutesLeft,
		lowBalance: value.lowBalance,
		trial: { state, amountUsd },
		billingUrl,
		...(macRatePerMinuteUsd !== undefined ? { macRatePerMinuteUsd } : {}),
	};
}

/** Amounts come as `amountUsd`, or as integer `amountMicrousd` (the ledger's unit). */
function parseLedgerEntry(value: unknown): LedgerEntry | undefined {
	if (!isRecord(value)) return undefined;
	const id = str(value.id);
	const createdAt = str(value.createdAt);
	const micro = num(value.amountMicrousd);
	const amountUsd = num(value.amountUsd) ?? (micro !== undefined ? micro / 1_000_000 : undefined);
	if (!id || !createdAt || amountUsd === undefined) return undefined;
	return { id, kind: oneOf(LEDGER_KINDS, value.kind) ?? "other", amountUsd, createdAt };
}

function parseLedgerPage(value: unknown): LedgerPage | undefined {
	const rows = Array.isArray(value)
		? value
		: isRecord(value) && Array.isArray(value.entries)
			? value.entries
			: undefined;
	if (!rows) return undefined;
	const entries = rows.map(parseLedgerEntry);
	if (!entries.every((e) => e !== undefined)) return undefined;
	const nextBefore = isRecord(value) ? str(value.nextBefore) : undefined;
	return { entries: entries.filter((e) => e !== undefined), ...(nextBefore ? { nextBefore } : {}) };
}

function parseDevice(value: unknown): RemoteDevice | undefined {
	if (!isRecord(value)) return undefined;
	const { id, platform, status, idleTimeoutS, startedAt } = value;
	if (typeof id !== "string" || (platform !== "ios" && platform !== "android")) return undefined;
	if (
		status !== "starting" &&
		status !== "ready" &&
		status !== "stopping" &&
		status !== "stopped" &&
		status !== "failed"
	) {
		return undefined;
	}
	if (typeof idleTimeoutS !== "number" || typeof startedAt !== "string") return undefined;
	const optional = (key: "deviceModel" | "osVersion" | "readyAt" | "error") => {
		const v = str(value[key]);
		return v !== undefined ? { [key]: v } : {};
	};
	const stopReason = oneOf(STOP_REASONS, value.stopReason);
	const billing = parseDeviceBilling(value.billing);
	return {
		id,
		platform,
		status,
		idleTimeoutS,
		startedAt,
		...optional("deviceModel"),
		...optional("osVersion"),
		...optional("readyAt"),
		...optional("error"),
		...(stopReason ? { stopReason } : {}),
		...(billing ? { billing } : {}),
	};
}

function parseOrganization(value: unknown): Organization | undefined {
	if (!isRecord(value)) return undefined;
	const id = str(value.id);
	const name = str(value.name);
	const slug = str(value.slug);
	return id && name && slug ? { id, name, slug } : undefined;
}

function parseIceServer(value: unknown): RtcIceServer | undefined {
	if (!isRecord(value)) return undefined;
	const urls = typeof value.urls === "string" ? [value.urls] : value.urls;
	if (!Array.isArray(urls) || urls.length === 0 || !urls.every((u) => typeof u === "string" && u.length > 0)) {
		return undefined;
	}
	if (value.username !== undefined && typeof value.username !== "string") return undefined;
	if (value.credential !== undefined && typeof value.credential !== "string") return undefined;
	return {
		urls,
		...(typeof value.username === "string" ? { username: value.username } : {}),
		...(typeof value.credential === "string" ? { credential: value.credential } : {}),
	};
}

function parseRtcIce(value: unknown): RtcIce | undefined {
	if (!isRecord(value) || !Array.isArray(value.iceServers)) return undefined;
	const expiresAt = str(value.expiresAt);
	const iceServers = value.iceServers.map(parseIceServer);
	if (!expiresAt || !iceServers.every((s) => s !== undefined)) return undefined;
	return { iceServers: iceServers.filter((s) => s !== undefined), expiresAt };
}

function parseViewerToken(value: unknown): ViewerToken | undefined {
	if (!isRecord(value)) return undefined;
	const token = str(value.token);
	const expiresAt = str(value.expiresAt);
	return token && expiresAt ? { token, expiresAt } : undefined;
}

const REMOTE_STATES: readonly RemoteConnectionState[] = [
	"pending",
	"connected",
	"awaiting_approval",
	"failed",
	"disconnected",
];

/** `GET /v1/me`'s `remote`: `null` when not set up, `undefined` when malformed. */
function parseRemote(remote: unknown): Me["remote"] | undefined {
	if (!isRecord(remote)) return null;
	const state = oneOf(REMOTE_STATES, remote.state);
	if (state === undefined) return undefined;
	const balanceUsd = num(remote.balanceUsd);
	const approval = parseApproval(remote.approval);
	return {
		state,
		active: typeof remote.active === "number" ? remote.active : 0,
		...(typeof remote.concurrencyLimit === "number" ? { concurrencyLimit: remote.concurrencyLimit } : {}),
		...(balanceUsd !== undefined ? { balanceUsd } : {}),
		...(approval ? { approval } : {}),
		...(typeof remote.dashboard === "boolean" ? { dashboard: remote.dashboard } : {}),
	};
}

/** `remote.approval`: the Revyl connect code, or `undefined` when absent or malformed. */
function parseApproval(value: unknown): RevylApproval | undefined {
	if (!isRecord(value)) return undefined;
	const userCode = str(value.userCode);
	const uri = str(value.uri);
	const expiresAt = str(value.expiresAt);
	return userCode && uri && expiresAt ? { userCode, uri, expiresAt } : undefined;
}

function parseMe(value: unknown): Me | undefined {
	if (!isRecord(value) || !isRecord(value.user)) return undefined;
	const id = str(value.user.id);
	const email = str(value.user.email);
	if (!id || !email) return undefined;
	const name = str(value.user.name);
	const organization = value.organization === null ? null : parseOrganization(value.organization);
	if (organization === undefined) return undefined;
	const parsedRemote = parseRemote(value.remote);
	if (parsedRemote === undefined) return undefined;
	return { user: { id, email, ...(name ? { name } : {}) }, organization, remote: parsedRemote };
}

function parseDeviceCode(b: unknown): DeviceCode | undefined {
	if (!isRecord(b)) return undefined;
	const deviceCode = str(b.device_code);
	const userCode = str(b.user_code);
	const verificationUri = str(b.verification_uri);
	const complete = str(b.verification_uri_complete);
	if (!deviceCode || !userCode || !verificationUri || typeof b.expires_in !== "number") return undefined;
	return {
		deviceCode,
		userCode,
		verificationUri,
		...(complete ? { verificationUriComplete: complete } : {}),
		expiresIn: b.expires_in,
		interval: typeof b.interval === "number" ? b.interval : 5,
	};
}

const RELAY_HOST_STATUSES: readonly RelayHostStatus[] = ["pending", "online", "offline", "paused"];
const RELAY_HOST_DIRECT: readonly RelayHostDirect[] = ["ready", "update_required", "no_address"];

/** The last `stat`, checked the way the relay codec checks the frame; anything malformed is "no stat yet". */
function parseCapacity(value: unknown): RelayHostCapacity | undefined {
	if (!isRecord(value)) return undefined;
	const frame = decodeControl(JSON.stringify({ ...value, t: "stat" }));
	if (frame?.t !== "stat") return undefined;
	const { t: _t, ...capacity } = frame;
	return capacity;
}

function parsePolicy(value: unknown): RelayHostPolicy | undefined {
	if (!isRecord(value)) return undefined;
	const frame = decodeControl(JSON.stringify({ ...value, t: "policy" }));
	if (frame?.t !== "policy") return undefined;
	const { t: _t, ...policy } = frame;
	return policy;
}

const macState = (v: unknown): MacState => oneOf(MAC_STATES, v) ?? "unknown";

/** A failure this build cannot read is still a failure. */
function parseStartFailure(value: unknown): MacStartFailure | undefined {
	if (!isRecord(value)) return undefined;
	const message = str(value.message)?.trim();
	return { reason: value.reason === "boot_timeout" ? "boot_timeout" : "error", message: message ? message : null };
}

function parseManaged(value: unknown): ManagedMac | undefined {
	const instanceId = isRecord(value) ? str(value.instanceId) : undefined;
	if (!isRecord(value) || instanceId === undefined) return undefined;
	const failure = parseStartFailure(value.failure);
	return { instanceId, state: macState(value.state), ...(failure !== undefined ? { failure } : {}) };
}

function parseProvider(value: unknown): RelayHost["provider"] {
	if (value === undefined || value === "self_hosted") return undefined;
	return value === "managed" ? value : "unknown";
}

function parseAcquired(value: unknown, full: boolean): MacAcquired | undefined {
	if (!isRecord(value) || !isRecord(value.instance)) return undefined;
	const host = parseRelayHost(value.host);
	const id = str(value.instance.id);
	if (host === undefined || id === undefined) return undefined;
	const readyEtaS = num(value.instance.readyEtaS);
	const state = macState(value.instance.state);
	const instance: MacInstance = { id, state, ...(readyEtaS !== undefined ? { readyEtaS } : {}) };
	return { full, host, instance };
}

function parseRelayHost(value: unknown): RelayHost | undefined {
	if (!isRecord(value)) return undefined;
	const { id, name, expiresAt } = value;
	const status = oneOf(RELAY_HOST_STATUSES, value.status);
	if (typeof id !== "string" || typeof name !== "string" || status === undefined) return undefined;
	if (expiresAt !== undefined && typeof expiresAt !== "number") return undefined;
	const relayUrl = str(value.relayUrl);
	const version = str(value.version);
	const capacity = parseCapacity(value.capacity);
	const policy = parsePolicy(value.policy);
	const direct = oneOf(RELAY_HOST_DIRECT, value.direct);
	const provider = parseProvider(value.provider);
	const managed = parseManaged(value.managed);
	return {
		id,
		name,
		status,
		...(relayUrl !== undefined ? { relayUrl } : {}),
		...(capacity !== undefined ? { capacity } : {}),
		...(policy !== undefined ? { policy } : {}),
		...(value.network === "tailnet" ? { network: value.network } : {}),
		...(direct !== undefined ? { direct } : {}),
		...(version !== undefined ? { version } : {}),
		...(typeof expiresAt === "number" ? { expiresAt } : {}),
		...(provider !== undefined ? { provider } : {}),
		...(managed !== undefined ? { managed } : {}),
	};
}

function parseDirectTicket(value: unknown): DirectTicket | undefined {
	if (!isRecord(value)) return undefined;
	const { ticket, directUrl } = value;
	const expiresAt = Date.parse(str(value.expiresAt) ?? "");
	if (typeof ticket !== "string" || typeof directUrl !== "string" || Number.isNaN(expiresAt)) return undefined;
	return { ticket, expiresAt, directUrl };
}

/** Replies are read as text: a 2xx may be empty or not JSON, and what is in it is for the parsers to say. */
const asText = { parseAs: "text" } as const;

/** What the generated client resolves to: `data` is a 2xx's text, `error` another reply's JSON, or its text. */
type Reply = { data?: string; error?: unknown; response: Response };

function parseText(text: string | undefined): unknown {
	try {
		return text ? JSON.parse(text) : undefined;
	} catch {
		return text;
	}
}

/** `asked` = `<method> <path>` */
type Answer = { status: number; body: unknown; asked: string };

export function createWardenApi(options: WardenApiOptions): WardenApi {
	const doFetch: Fetch = options.fetch ?? ((input, init) => fetch(input, init));

	/** One request → its status, parsed body and `<method> <path>`; whatever the client throws is a network error. */
	async function send(ask: (api: ApiClient) => Promise<Reply>): AsyncResult<Answer, ApiError> {
		let asked = "";
		const api = createApiClient({
			...options,
			fetch: (input, init) => {
				const { pathname, search } = new URL(input);
				asked = `${init?.method} ${pathname}${search}`;
				return doFetch(input, init);
			},
		});
		try {
			const { data, error, response } = await ask(api);
			return ok({ status: response.status, body: response.ok ? parseText(data) : error, asked });
		} catch (e) {
			return fail({ kind: "network", message: e instanceof Error ? e.message : String(e) });
		}
	}

	/**
	 * `send` for an operation warden-api has but its CLI contract does not list yet, so nothing checks the request.
	 * Move a call to `send` once `spec:pull` brings its operation.
	 */
	async function sendUnlisted(
		method: "GET" | "POST",
		path: string,
		body?: unknown,
		headers: Record<string, string> = {}
	): AsyncResult<Answer, ApiError> {
		const { token, organization } = options;
		try {
			const res = await doFetch(`${options.baseUrl.replace(/\/+$/, "")}${path}`, {
				method,
				headers: {
					accept: "application/json",
					...(token ? { authorization: `Bearer ${token}` } : {}),
					...(token && organization ? { "x-warden-organization": organization } : {}),
					...(body !== undefined ? { "content-type": "application/json" } : {}),
					...headers,
				},
				...(body !== undefined ? { body: JSON.stringify(body) } : {}),
			});
			return ok({ status: res.status, body: parseText(await res.text()), asked: `${method} ${path}` });
		} catch (e) {
			return fail({ kind: "network", message: e instanceof Error ? e.message : String(e) });
		}
	}

	function read<T>(r: Result<Answer, ApiError>, parse: (body: unknown) => T | undefined): Result<T, ApiError> {
		if (!r.success) return r;
		const { status, body, asked } = r.data;
		if (status < 200 || status >= 300) return fail(httpError(status, body));
		const value = parse(body);
		return value === undefined
			? fail({ kind: "invalid_response", message: `unexpected response from ${asked}` })
			: ok(value);
	}

	const call = async <T>(
		parse: (body: unknown) => T | undefined,
		ask: (api: ApiClient) => Promise<Reply>
	): AsyncResult<T, ApiError> => read(await send(ask), parse);

	const done = (): true => true;
	const asVoid = (r: Result<true, ApiError>): Result<void, ApiError> => (r.success ? ok(undefined) : r);

	return {
		deviceCode: () =>
			call(parseDeviceCode, (api) =>
				api.POST("/api/auth/device/code", { ...asText, body: { client_id: WARDEN_CLI_CLIENT_ID } })
			),

		deviceToken: async (deviceCode) => {
			const r = await send((api) =>
				api.POST("/api/auth/device/token", {
					...asText,
					body: { grant_type: DEVICE_GRANT, device_code: deviceCode, client_id: WARDEN_CLI_CLIENT_ID },
				})
			);
			if (!r.success) return r;
			const { status, body } = r.data;
			const record = isRecord(body) ? body : {};
			const token = str(record.access_token);
			if (status >= 200 && status < 300 && token) return ok({ kind: "token", token });
			switch (str(record.error)) {
				case "authorization_pending":
					return ok({ kind: "pending" });
				case "slow_down":
					return ok({ kind: "slow_down" });
				case "access_denied":
					return ok({ kind: "denied" });
				case "expired_token":
					return ok({ kind: "expired" });
				default:
					return fail(httpError(status, body));
			}
		},

		me: () => call(parseMe, (api) => api.GET("/v1/me", asText)),
		signOut: async () => asVoid(await call(done, (api) => api.POST("/api/auth/sign-out", { ...asText, body: {} }))),
		listOrganizations: () =>
			call(
				(b) => {
					if (!Array.isArray(b)) return undefined;
					const orgs = b.map(parseOrganization);
					return orgs.every((o) => o !== undefined) ? orgs.filter((o) => o !== undefined) : undefined;
				},
				(api) => api.GET("/api/auth/organization/list", asText)
			),
		setActiveOrganization: async (organizationId) =>
			asVoid(
				await call(done, (api) =>
					api.POST("/api/auth/organization/set-active", { ...asText, body: { organizationId } })
				)
			),
		checkOrganizationSlug: async (slug) => {
			const checked = await call(done, (api) =>
				api.POST("/api/auth/organization/check-slug", { ...asText, body: { slug } })
			);
			if (checked.success) return ok("available");
			return "code" in checked.error && checked.error.code === SLUG_TAKEN ? ok("taken") : checked;
		},
		createOrganization: (input) =>
			call(parseOrganization, (api) => api.POST("/api/auth/organization/create", { ...asText, body: input })),
		createDevice: (request, opts) =>
			call(parseDevice, (api) =>
				api.POST("/v1/devices", {
					...asText,
					params: { header: opts?.machine ? { "x-warden-machine": opts.machine } : {} },
					body: request,
				})
			),
		getDevice: (id) => call(parseDevice, (api) => api.GET("/v1/devices/{id}", { ...asText, params: { path: { id } } })),
		listHosts: () =>
			call(
				(b) => {
					if (!Array.isArray(b)) return undefined;
					// a runner this build cannot read (a status it does not know) is left out, not the whole list
					return b.map(parseRelayHost).filter((h) => h !== undefined);
				},
				(api) => api.GET("/v1/hosts", asText)
			),
		getHost: async (id) => read(await sendUnlisted("GET", `/v1/hosts/${encodeURIComponent(id)}`), parseRelayHost),
		acquireMac: async (opts) => {
			const path = "/v1/runners/acquire";
			const headers: Record<string, string> = opts?.machine ? { "x-warden-machine": opts.machine } : {};
			const r = await sendUnlisted("POST", path, { platform: "ios" }, headers);
			if (!r.success) return r;
			const { status, body } = r.data;
			const answered = status >= 200 && status < 300;
			// full, but with a Mac to queue on: an answer, not a refusal
			const full = status === 429 && isRecord(body) && body.code === "POOL_AT_MAX";
			const acquired = answered || full ? parseAcquired(body, full) : undefined;
			if (acquired !== undefined) return ok(acquired);
			return fail(
				answered
					? { kind: "invalid_response", message: `unexpected response from POST ${path}` }
					: httpError(status, body)
			);
		},
		createDirectTicket: (hostId, machine) =>
			call(parseDirectTicket, (api) =>
				api.POST("/v1/hosts/{id}/direct-tickets", {
					...asText,
					params: { path: { id: hostId }, header: { "x-warden-machine": machine } },
				})
			),
		listDevices: () =>
			call(
				(b) => {
					if (!Array.isArray(b)) return undefined;
					const devices = b.map(parseDevice);
					return devices.every((d) => d !== undefined) ? devices.filter((d) => d !== undefined) : undefined;
				},
				(api) => api.GET("/v1/devices", asText)
			),
		heartbeatDevice: (id) =>
			call(parseDevice, (api) =>
				api.POST("/v1/devices/{id}/heartbeat", { ...asText, params: { path: { id } }, body: {} })
			),
		viewerToken: (id, scope, ttlS) =>
			call(parseViewerToken, (api) =>
				api.POST("/v1/devices/{id}/viewer-token", {
					...asText,
					params: { path: { id } },
					body: { scope, ...(ttlS !== undefined ? { ttlS } : {}) },
				})
			),
		iceServers: (ttlS) =>
			call(parseRtcIce, (api) => api.POST("/v1/rtc/ice", { ...asText, body: ttlS !== undefined ? { ttlS } : {} })),
		registerMachine: async (hash) =>
			asVoid(await call(done, (api) => api.POST("/v1/machines", { ...asText, body: { hash } }))),
		getBilling: () => call(parseBilling, (api) => api.GET("/v1/billing", asText)),
		listLedger: (opts = {}) =>
			call(parseLedgerPage, (api) =>
				api.GET("/v1/billing/ledger", {
					...asText,
					params: { query: { limit: opts.limit, ...(opts.before ? { before: opts.before } : {}) } },
				})
			),
		createTopup: (amountUsd) =>
			call(
				(b) => (isRecord(b) && typeof b.checkoutUrl === "string" ? { checkoutUrl: b.checkoutUrl } : undefined),
				(api) => api.POST("/v1/billing/topups", { ...asText, body: { amountUsd } })
			),
		stopDevice: (id) =>
			call(
				(b) => (isRecord(b) && typeof b.stopped === "boolean" ? { stopped: b.stopped } : undefined),
				(api) => api.DELETE("/v1/devices/{id}", { ...asText, params: { path: { id } } })
			),
	};
}
