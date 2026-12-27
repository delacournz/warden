import type { RelayPolicy, RelayStat } from "../hosts/relay-protocol";
/**
 * The warden-api shapes the CLI speaks. Provisional: replaced by `@delacour/warden-api` (generated from the
 * server's OpenAPI document) once that package is published; field names here are the contract it must keep.
 */

export type RemotePlatform = "ios" | "android";

export type RemoteDeviceStatus = "starting" | "ready" | "stopping" | "stopped" | "failed";

export type RemoteDevice = {
	id: string;
	platform: RemotePlatform;
	status: RemoteDeviceStatus;
	deviceModel?: string;
	osVersion?: string;
	idleTimeoutS: number;
	startedAt: string;
	readyAt?: string;
	error?: string;
	/** why a stopped device stopped */
	stopReason?: StopReason;
	/** the org's balance, on get and heartbeat */
	billing?: DeviceBilling;
};

export type StopReason = "user" | "idle" | "credits_exhausted" | "error";

export type DeviceBilling = { balanceUsd: number; lowBalance: boolean };

export type TrialState = "none" | "held" | "active" | "revoked";

/** `GET /v1/billing`: the active organization's prepaid balance. */
export type Billing = {
	balanceUsd: number;
	ratePerMinuteUsd: number;
	estMinutesLeft: number;
	lowBalance: boolean;
	trial: { state: TrialState; amountUsd: number };
	/** the web page to top up on */
	billingUrl: string;
};

export type LedgerKind = "grant" | "grant_revoked" | "topup" | "usage" | "refund" | "dispute" | "adjust";

/** One `GET /v1/billing/ledger` entry; a kind this CLI doesn't know reads as `other`. */
export type LedgerEntry = { id: string; kind: LedgerKind | "other"; amountUsd: number; createdAt: string };

export type LedgerPage = { entries: LedgerEntry[]; nextCursor?: string };

/** `POST /v1/billing/topups`: the Stripe Checkout page to pay on. */
export type Topup = { checkoutUrl: string };

export type CreateRemoteDevice = {
	platform: RemotePlatform;
	deviceModel?: string;
	osVersion?: string;
	buildId?: string;
	idleTimeoutS?: number;
};

/** What a viewer window may do: `view` only watches, `drive` also taps, swipes and types. */
export type ViewerScope = "view" | "drive";

/** `POST /v1/devices/:id/viewer-token`: a short-lived bearer valid only for that device's stream (and input, when `drive`). */
export type ViewerToken = { token: string; expiresAt: string };

/** One RTCIceServer as `POST /v1/rtc/ice` answers it (Cloudflare TURN: a STUN entry, then TURN with credentials). */
export type RtcIceServer = { urls: string[]; username?: string; credential?: string };

/** `POST /v1/rtc/ice`: short-lived ICE servers for a live stream; refresh before `expiresAt`. */
export type RtcIce = { iceServers: RtcIceServer[]; expiresAt: string };

export type RemoteConnectionState = "pending" | "connected" | "awaiting_approval" | "failed" | "disconnected";

/** `GET /v1/me`. */
export type Me = {
	user: { id: string; email: string; name?: string };
	organization: { id: string; name: string; slug: string } | null;
	remote: {
		state: RemoteConnectionState;
		concurrencyLimit?: number;
		active: number;
		balanceUsd?: number;
		/** Only while `awaiting_approval`, and only for the org owner: the Revyl connect code. */
		approval?: RevylApproval | null;
		/** Whether this member can open the org's Revyl dashboard from warden-web. */
		dashboard?: boolean;
	} | null;
};

/** The owner already has a Revyl account: they approve warden at `uri` with `userCode` before devices start. */
export type RevylApproval = { userCode: string; uri: string; expiresAt: string };

export type Organization = { id: string; name: string; slug: string };

/** `POST /api/auth/organization/check-slug`, read as whether another organization already has the slug. */
export type SlugAvailability = "available" | "taken";

/** better-auth device authorization (`POST /api/auth/device/code`, RFC 8628). */
export type DeviceCode = {
	deviceCode: string;
	userCode: string;
	verificationUri: string;
	verificationUriComplete?: string;
	expiresIn: number;
	interval: number;
};

/** One poll of `POST /api/auth/device/token`. */
export type DeviceTokenPoll =
	| { kind: "token"; token: string }
	| { kind: "pending" }
	| { kind: "slow_down" }
	| { kind: "denied" }
	| { kind: "expired" };

export type ApiError =
	| { kind: "network"; message: string }
	| { kind: "unauthorized"; message: string }
	| { kind: "forbidden"; code?: string; message: string }
	| { kind: "not_found"; message: string }
	| { kind: "payment_required"; code?: string; message: string; billingUrl?: string }
	| { kind: "http"; status: number; code?: string; message: string }
	| { kind: "invalid_response"; message: string };

/** `pending` = enrolled, never connected; `paused` = an organization admin paused it (the relay refuses dials). */
export type RelayHostStatus = "pending" | "online" | "offline" | "paused";

/** The runner's last `stat` frame without `t` (`warden capacity` figures, the queue, measured RAM / CPU). */
export type RelayHostCapacity = Omit<RelayStat, "t">;

/** The limits an organization admin set on a runner; null = no limit. */
export type RelayHostPolicy = Omit<RelayPolicy, "t">;

/**
 * Who runs the machine: the organization (`self_hosted`) or warden, in the organization's own cloud workspace
 * (`namespace`). `unknown` is never on the wire: it is what this warden reads a value it does not know as (a newer
 * server), here and in the three types below, so such a runner is listed and refused by name instead of vanishing.
 */
export type RelayHostProvider = "self_hosted" | "namespace" | "unknown";

export type RelayHostOs = "darwin" | "linux" | "unknown";

export type RelayHostArch = "arm64" | "x64" | "unknown";

/** The life of one cloud instance. Only `online` takes a new claim; `draining` finishes its owners and stops. */
export type RelayHostManagedState =
	| "requested"
	| "creating"
	| "booting"
	| "online"
	| "draining"
	| "stopping"
	| "stopped"
	| "failed"
	| "unknown";

/** `boot_timeout` = the machine started but its runner never connected; `unknown` = a reason from a newer server. */
export type RelayHostStartFailureReason = "error" | "boot_timeout" | "unknown";

/** Why warden gave a start up. `message` is the server's own words: one line, at most 300 characters, data only. */
export type RelayHostStartFailure = { reason: RelayHostStartFailureReason; message?: string };

/** The cloud instance behind a runner warden started. Times are epoch ms. */
export type RelayHostManaged = {
	state: RelayHostManagedState;
	/** present only on a start that was given up, while its machine is being stopped (`stopping`) and after (`failed`) */
	failure?: RelayHostStartFailure;
	startedAt?: number;
	/** when the instance ends unless it is extended */
	deadlineAt?: number;
	/** when it stops if nobody uses it before then */
	idleStopAt?: number;
};

/**
 * A runner the signed-in member may use (`GET /v1/hosts`, revoked ones never listed). `relayUrl` is the relay service
 * that carries dials (never derived from the API URL); `capacity` is absent until the runner sent a `stat`;
 * `expiresAt` = when the runner stops taking work (epoch ms): a cloud runner that is draining.
 */
export type RelayHost = {
	id: string;
	name: string;
	status: RelayHostStatus;
	relayUrl?: string;
	capacity?: RelayHostCapacity;
	policy?: RelayHostPolicy;
	/** the warden version the runner last reported */
	version?: string;
	expiresAt?: number;
	/** absent = self-hosted (a server from before cloud runners) */
	provider?: RelayHostProvider;
	/** absent = not reported; a self-hosted runner is a Mac */
	os?: RelayHostOs;
	arch?: RelayHostArch;
	/** present only on a runner warden started */
	managed?: RelayHostManaged;
};

/** What `POST /v1/runners/acquire` says about the cloud instance it gave. */
export type RunnerInstance = { state: RelayHostManagedState; readyEtaS?: number };

/** `assigned` = 200 / 202; `pool_full` = 429 `POOL_AT_MAX`, which still names a runner to queue on. */
export type RunnerAcquired = { kind: "assigned" | "pool_full"; host: RelayHost; instance: RunnerInstance };
