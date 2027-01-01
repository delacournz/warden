import type { JsonBody, JsonReply } from "@delacour/warden-api/wire";
import type { RelayPolicy, RelayStat } from "../hosts/relay-protocol";

/**
 * The warden-api shapes the CLI speaks. Where the CLI uses a reply as the API sends it, the type comes from the
 * contract (`@delacour/warden-api`); the rest are the CLI's own, which the parsers in `api.ts` make from a reply. No
 * type here checks a reply: servers older and newer than the contract answer too.
 */

/** `stopReason` = why a stopped device stopped; `billing` = the org's balance, on get and heartbeat. */
export type RemoteDevice = JsonReply<"getDevice", 200>;

export type RemotePlatform = RemoteDevice["platform"];

export type RemoteDeviceStatus = RemoteDevice["status"];

export type StopReason = NonNullable<RemoteDevice["stopReason"]>;

export type DeviceBilling = NonNullable<RemoteDevice["billing"]>;

export type TrialState = JsonReply<"getBilling", 200>["trial"]["state"];

/** `GET /v1/billing`: the active organization's prepaid balance. */
export type Billing = {
	balanceUsd: number;
	ratePerMinuteUsd: number;
	estMinutesLeft: number;
	lowBalance: boolean;
	trial: { state: TrialState; amountUsd: number };
	/** the web page to top up on */
	billingUrl: string;
	/** what a minute of a Warden Mac costs; left out by an older API */
	macRatePerMinuteUsd?: number;
	/** what a GB of a stopped Warden Mac's saved disk costs for a month; left out by an older API */
	macStorageRatePerGbMonthUsd?: number;
};

/** The kinds this CLI names. `hosted_usage` = hosted devices used other than through warden; an older API calls it by its provider. */
export type LedgerKind =
	| Exclude<JsonReply<"listLedger", 200>["entries"][number]["kind"], "revyl_direct">
	| "hosted_usage";

/** One `GET /v1/billing/ledger` entry; a kind this CLI doesn't know reads as `other`. */
export type LedgerEntry = { id: string; kind: LedgerKind | "other"; amountUsd: number; createdAt: string };

/** `nextBefore` is the next page's `before`; left out on the last one. */
export type LedgerPage = { entries: LedgerEntry[]; nextBefore?: string };

/** `POST /v1/billing/topups`: the Stripe Checkout page to pay on. */
export type Topup = JsonReply<"createTopup", 200>;

export type CreateRemoteDevice = JsonBody<"createDevice">;

/** What a viewer window may do: `view` only watches, `drive` also taps, swipes and types. */
export type ViewerScope = JsonBody<"createViewerToken">["scope"];

/** `POST /v1/devices/:id/viewer-token`: a short-lived bearer valid only for that device's stream (and input, when `drive`). */
export type ViewerToken = JsonReply<"createViewerToken", 200>;

/** `POST /v1/rtc/ice`: short-lived ICE servers for a live stream; refresh before `expiresAt`. */
export type RtcIce = JsonReply<"createIceServers", 200>;

/** One RTCIceServer (Cloudflare TURN: a STUN entry, then TURN with credentials). */
export type RtcIceServer = RtcIce["iceServers"][number];

type WireRemote = NonNullable<JsonReply<"getMe", 200>["remote"]>;

export type RemoteConnectionState = WireRemote["state"];

/** `GET /v1/me`; what an older API may leave out of `remote` is optional. */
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
export type RevylApproval = NonNullable<WireRemote["approval"]>;

export type Organization = Pick<JsonReply<"getAuthOrganizationList", 200>[number], "id" | "name" | "slug">;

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
	| { kind: "forbidden"; code?: string; message: string; billingUrl?: string }
	| { kind: "not_found"; message: string }
	| { kind: "payment_required"; code?: string; message: string; billingUrl?: string }
	| { kind: "http"; status: number; code?: string; message: string }
	| { kind: "invalid_response"; message: string };

/** The API could not answer (network, a server error, a rate limit): not a word about the request or the login. */
export const isUnavailable = (error: ApiError): boolean =>
	error.kind === "network" ||
	error.kind === "invalid_response" ||
	(error.kind === "http" && (error.status >= 500 || error.status === 429));

/** Lets this machine dial one Tailscale-only runner until `expiresAt` (epoch ms). `ticket` is a secret. */
export type DirectTicket = { ticket: string; expiresAt: number; directUrl: string };

type WireHost = JsonReply<"listHosts", 200>[number];

/** `pending` = enrolled, never connected; `paused` = an organization admin paused it (the relay refuses dials). */
export type RelayHostStatus = WireHost["status"];

/**
 * Whether a laptop could dial the runner over Tailscale, as it last reported: `update_required` = its warden cannot,
 * or it has not said yet; `no_address` = it is not on a tailnet.
 */
export type RelayHostDirect = WireHost["direct"];

/** The runner's last `stat` frame without `t` (`warden capacity` figures, the queue, measured RAM / CPU). */
export type RelayHostCapacity = Omit<RelayStat, "t">;

/** The limits an organization admin set on a runner; null = no limit. */
export type RelayHostPolicy = Omit<RelayPolicy, "t">;

/** Where a Warden Mac is; `unknown` = a state from a newer server. It takes claims only while `online`. */
export const MAC_STATES = [
	"requested",
	"creating",
	"booting",
	"online",
	"draining",
	"stopping",
	"stopped",
	"failed",
] as const;
export type MacState = (typeof MAC_STATES)[number] | "unknown";

/** Why a start was given up; `message` is the server's, for a person. */
export type MacStartFailure = { reason: "error" | "boot_timeout"; message: string | null };

/** The Mac behind a Warden Mac's host, now or last. The host outlives it: the next start is another instance. */
export type ManagedMac = { instanceId: string; state: MacState; failure?: MacStartFailure };

/** `readyEtaS`: a rough number of seconds until its first simulator is usable. */
export type MacInstance = { id: string; state: MacState; readyEtaS?: number };

/** `full`: every Mac is busy and no more may start, and this is the one to queue on. */
export type MacAcquired = { full: boolean; host: RelayHost; instance: MacInstance };

/**
 * A runner the signed-in member may use (`GET /v1/hosts`, revoked ones never listed). `relayUrl` is the relay service
 * that carries dials (never derived from the API URL); `capacity` is absent until the runner sent a `stat`;
 * `expiresAt` = a hosted session's end (epoch ms).
 */
export type RelayHost = {
	id: string;
	name: string;
	status: RelayHostStatus;
	relayUrl?: string;
	capacity?: RelayHostCapacity;
	policy?: RelayHostPolicy;
	/** laptops reach it over Tailscale only, never the relay; left out = through the relay */
	network?: "tailnet";
	/** sent for every runner, but it matters only with `network`; left out by an older API */
	direct?: RelayHostDirect;
	/** past the runners its organization may have without a paid plan: the relay refuses new claims; left out = no */
	overLimit?: true;
	/** the warden version the runner last reported */
	version?: string;
	/** its `process.platform` (`darwin`, `linux`); left out by an older API */
	os?: string;
	expiresAt?: number;
	/** `managed` = a Warden Mac, started and stopped by warden; left out = a Mac somebody enrolled */
	provider?: "managed" | "unknown";
	/** Warden Macs only */
	managed?: ManagedMac;
};
