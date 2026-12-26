import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { wardenHome } from "@delacour/warden-core/store";
import type { WardenApi } from "../remote/api";
import type { ApiError, DirectTicket } from "../remote/api.types";
import type { RelayFailure } from "./relay-dial";

/**
 * Tickets for Tailscale-only runners, kept between commands (one mint per command would run into the API's rate limit):
 * `$WARDEN_HOME/hosts/tickets/<hostId>.json`, 0600. Never in argv, env or a log line. A ticket is bound to the session
 * and machine that asked for it, so the file names them (hashed) and any other caller ignores it.
 */

type Env = Record<string, string | undefined>;

/** Who a ticket belongs to. */
export type TicketHolder = { apiUrl: string; token: string; organization?: string; machine: string };

export type Minted =
	| { kind: "ticket"; ticket: DirectTicket }
	/** the runner takes laptops through the relay (again) */
	| { kind: "not-direct" }
	/** may be over in a moment: the runner is reconnecting, or the relay was just deployed */
	| { kind: "unavailable"; failure: RelayFailure }
	| { kind: "failed"; failure: RelayFailure };

export type TicketSource = {
	cached: () => DirectTicket | undefined;
	/** ask for a new one, and keep it */
	mint: () => Promise<Minted>;
	drop: () => void;
};

const TICKET = /^wdt_[A-Za-z0-9_-]{43}$/;
const HOST_ID = /^[A-Za-z0-9_-]{1,64}$/;
/** not used this close to its end: the runner still has to have it checked */
const EXPIRY_MARGIN_MS = 30_000;

function ticketPath(env: Env, hostId: string): string | undefined {
	return HOST_ID.test(hostId) ? join(wardenHome(env), "hosts", "tickets", `${hostId}.json`) : undefined;
}

type Stored = DirectTicket & { holder: string };

function read(path: string | undefined): Stored | undefined {
	if (path === undefined) return undefined;
	try {
		const raw: unknown = JSON.parse(readFileSync(path, "utf8"));
		if (typeof raw !== "object" || raw === null) return undefined;
		const field = (key: string): unknown => Reflect.get(raw, key);
		const [ticket, expiresAt, directUrl, holder] = ["ticket", "expiresAt", "directUrl", "holder"].map(field);
		if (typeof ticket !== "string" || typeof directUrl !== "string" || typeof holder !== "string") return undefined;
		return typeof expiresAt === "number" && TICKET.test(ticket) ? { ticket, expiresAt, directUrl, holder } : undefined;
	} catch {
		return undefined;
	}
}

function write(path: string, stored: Stored): void {
	const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
	try {
		mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
		writeFileSync(tmp, JSON.stringify(stored), { mode: 0o600, flag: "wx" });
		renameSync(tmp, path);
	} catch {
		// not kept: the next command asks for its own
		rmSync(tmp, { force: true });
	}
}

/** Forget the runner's ticket (`host rm`, or one that was refused). */
export function dropTicket(env: Env, hostId: string): void {
	const path = ticketPath(env, hostId);
	if (path !== undefined) rmSync(path, { force: true });
}

/** Where the runner was last dialled, for `host doctor`. */
export function lastDirectUrl(env: Env, hostId: string): string | undefined {
	return read(ticketPath(env, hostId))?.directUrl;
}

function mintFailure(error: ApiError): Exclude<Minted, { kind: "ticket" }> {
	switch (error.kind) {
		case "unauthorized":
			return { kind: "failed", failure: { kind: "session" } };
		case "forbidden":
		case "not_found":
			return { kind: "failed", failure: { kind: "no-access" } };
		case "http":
			if (error.code === "HOST_NOT_DIRECT") return { kind: "not-direct" };
			if (error.code === "HOST_PAUSED") return { kind: "failed", failure: { kind: "paused" } };
			if (error.code === "HOST_OFFLINE") return { kind: "unavailable", failure: { kind: "offline" } };
			if (error.code === "HOST_DIRECT_UNAVAILABLE") return { kind: "unavailable", failure: { kind: "tailnet-off" } };
			break;
		default:
			break;
	}
	return { kind: "failed", failure: { kind: "ticket", why: error.message.replace(/\s+/g, " ") } };
}

export function ticketSource(o: {
	env: Env;
	api: Pick<WardenApi, "createDirectTicket">;
	hostId: string;
	holder: TicketHolder;
	now: () => number;
}): TicketSource {
	const path = ticketPath(o.env, o.hostId);
	const { apiUrl, token, organization, machine } = o.holder;
	const holder = createHash("sha256")
		.update(JSON.stringify([apiUrl, token, organization ?? null, machine]))
		.digest("hex");
	return {
		cached: () => {
			const stored = read(path);
			if (stored === undefined || stored.holder !== holder) return undefined;
			return stored.expiresAt - EXPIRY_MARGIN_MS > o.now() ? stored : undefined;
		},
		mint: async () => {
			const minted = await o.api.createDirectTicket(o.hostId, machine);
			if (!minted.success) return mintFailure(minted.error);
			if (!TICKET.test(minted.data.ticket)) {
				return { kind: "failed", failure: { kind: "ticket", why: "an answer this warden does not know" } };
			}
			if (path !== undefined) write(path, { ...minted.data, holder });
			return { kind: "ticket", ticket: minted.data };
		},
		drop: () => dropTicket(o.env, o.hostId),
	};
}
