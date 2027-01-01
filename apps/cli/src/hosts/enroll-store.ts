import { chmodSync, closeSync, fsyncSync, mkdirSync, openSync, renameSync, rmSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { wardenHome } from "@delacour/warden-core/store";
import { err, ok, type Result } from "@delacour/warden-types/result";
import type { CommandContext } from "../context";

/**
 * What `warden host enroll` leaves on the host: the credential in `$WARDEN_HOME/hosts/uplink.token` (0600) and a
 * pin in the store's `meta` table (like the host's machine id): which host and org it enrolled as, the warden-api
 * it enrolled with and the relay it dials. The pin never holds the credential. Light module (no fetch, no prompts):
 * the uplink reads `readEnrollment` on every start.
 */

type Env = Record<string, string | undefined>;

export const ENROLLMENT_META = "host_enrollment";

/** The stored pin. */
export type EnrollmentPin = {
	hostId: string;
	organizationId: string;
	apiUrl: string;
	relayUrl: string;
	enrolledAt: number;
};

/** What the uplink needs to dial: the pin plus where the credential is. */
export type Enrollment = {
	hostId: string;
	organizationId: string;
	apiUrl: string;
	relayUrl: string;
	tokenFile: string;
};

export function uplinkTokenPath(env: Env): string {
	return join(wardenHome(env), "hosts", "uplink.token");
}

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * The relay base address from the enroll reply: `wss://` (or `ws://` to localhost / 127.0.0.1 for local
 * development), host and port only. Returned without a trailing slash, so `<relayUrl>/v1/hosts/uplink` joins cleanly.
 */
export function validateRelayUrl(raw: string): Result<string> {
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		return err("relayUrl is not a URL");
	}
	if (url.username !== "" || url.password !== "") return err("relayUrl must have no user info");
	const where = `${url.protocol}//${url.host}`;
	if (url.protocol === "ws:") {
		if (!LOCAL_HOSTS.has(url.hostname)) return err(`relayUrl ${where}: ws:// only for localhost; use wss://`);
	} else if (url.protocol !== "wss:") {
		return err(`relayUrl ${where}: must be wss://`);
	}
	if (url.pathname !== "/" && url.pathname !== "") return err(`relayUrl ${where}: no path allowed`);
	if (url.search !== "" || url.hash !== "" || raw.includes("?") || raw.includes("#")) {
		return err(`relayUrl ${where}: no query or fragment allowed`);
	}
	return ok(where);
}

/** Write the credential: a 0600 temp file in a 0700 dir, flushed, then renamed over the old one. */
export function writeCredential(env: Env, credential: string): string {
	const path = uplinkTokenPath(env);
	const dir = dirname(path);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	chmodSync(dir, 0o700);
	const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
	const fd = openSync(tmp, "wx", 0o600);
	try {
		writeSync(fd, `${credential}\n`);
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
	chmodSync(tmp, 0o600);
	renameSync(tmp, path);
	return path;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parsePin(raw: string | undefined): EnrollmentPin | undefined {
	if (raw === undefined) return undefined;
	let value: unknown;
	try {
		value = JSON.parse(raw);
	} catch {
		return undefined;
	}
	if (!isRecord(value)) return undefined;
	const { hostId, organizationId, apiUrl, relayUrl, enrolledAt } = value;
	if (typeof hostId !== "string" || typeof organizationId !== "string") return undefined;
	if (typeof apiUrl !== "string" || typeof relayUrl !== "string" || typeof enrolledAt !== "number") return undefined;
	const relay = validateRelayUrl(relayUrl);
	if (!relay.success) return undefined;
	return { hostId, organizationId, apiUrl, relayUrl: relay.data, enrolledAt };
}

type PinContext = Pick<CommandContext, "env" | "store">;
/** reading needs only the meta rows, so a preflight can hand in a read-only store */
type PinReader = { env: Env; store: () => { getMeta(key: string): string | undefined } };

export function readEnrollmentPin(ctx: PinReader): EnrollmentPin | undefined {
	return parsePin(ctx.store().getMeta(ENROLLMENT_META));
}

/** The host's enrollment for the uplink: `{hostId, organizationId, apiUrl, relayUrl, tokenFile}`, or undefined. */
export function readEnrollment(ctx: PinReader): Enrollment | undefined {
	const pin = readEnrollmentPin(ctx);
	if (pin === undefined) return undefined;
	const { enrolledAt: _, ...rest } = pin;
	return { ...rest, tokenFile: uplinkTokenPath(ctx.env) };
}

export function saveEnrollment(ctx: PinContext, pin: EnrollmentPin): void {
	ctx.store().setMeta(ENROLLMENT_META, JSON.stringify(pin));
}

/** Delete the credential file and the pin. */
export function forgetEnrollment(ctx: PinContext): void {
	rmSync(uplinkTokenPath(ctx.env), { force: true });
	ctx.store().deleteMeta(ENROLLMENT_META);
}
