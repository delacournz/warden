import { compareVersions } from "../update/version";
import {
	decodeControl,
	isUpdateVersion,
	UPDATE_REASONS,
	UPDATE_STATES,
	type UpdateReason,
	type UpdateState,
} from "./relay-protocol";

/**
 * What a runner keeps about its own updates, in the store's `meta` table like the policy (`policy.ts`): the uplink
 * writes it, `host doctor` and `host auto-update` read it, and a relay caller's `claim` reads the hold. Light module.
 */

export const UPDATE_META = "host_update";
export const UPDATE_OFF_META = "host_update_off";
export const UPDATE_HOLD_META = "host_update_hold";

/** An update that was installed and has not reached the relay yet. */
export type PendingUpdate = {
	from: string;
	to: string;
	/** times the new version started without reaching the relay */
	starts: number;
};

export type UpdateRecord = {
	state: UpdateState;
	latest: string | null;
	reason: UpdateReason | null;
	checkedAt: number | null;
	/** since when a newer version has waited for the runner to be free */
	waitingSince: number | null;
	pending: PendingUpdate | null;
	/** someone pressed "Update now" and it is not done yet: kept, so a restart meanwhile does not lose it */
	asked: boolean;
	/** a version that was rolled back: never installed again by itself */
	bad: string | null;
	/** failed tries of `latest` in a row, and when the next one may be */
	failures: number;
	retryAt: number | null;
};

export const NO_RECORD: UpdateRecord = {
	state: "current",
	latest: null,
	reason: null,
	checkedAt: null,
	waitingSince: null,
	pending: null,
	asked: false,
	bad: null,
	failures: 0,
	retryAt: null,
};

/** Whether `latest` is worth installing over `current`: newer, and not a version that was rolled back. */
export function newerThan(record: UpdateRecord, current: string): string | undefined {
	const { latest, bad } = record;
	return latest === null || latest === bad || compareVersions(latest, current) <= 0 ? undefined : latest;
}

/** Where updates stand by what is known, with nothing running and nothing turned off. */
export function standing(
	record: UpdateRecord,
	current: string
): { state: "waiting" | "current" | "failed"; reason: UpdateReason | null } {
	if (newerThan(record, current) !== undefined) return { state: "waiting", reason: null };
	const rolledBack = record.bad !== null && record.latest === record.bad;
	return rolledBack ? { state: "failed", reason: "rolled-back" } : { state: "current", reason: null };
}

type MetaReader = { getMeta(key: string): string | undefined };
type MetaStore = MetaReader & { setMeta(key: string, value: string): void; deleteMeta(key: string): void };

function parse(raw: string | undefined): object | undefined {
	if (raw === undefined) return undefined;
	try {
		const value: unknown = JSON.parse(raw);
		return typeof value === "object" && value !== null && !Array.isArray(value) ? value : undefined;
	} catch {
		return undefined;
	}
}

const num = (o: object, key: string): number | null => {
	const v: unknown = Reflect.get(o, key);
	return typeof v === "number" && Number.isFinite(v) ? v : null;
};
const version = (o: object, key: string): string | null => {
	const v: unknown = Reflect.get(o, key);
	return typeof v === "string" && isUpdateVersion(v) ? v : null;
};

function parsePending(value: unknown): PendingUpdate | null {
	if (typeof value !== "object" || value === null) return null;
	const from = version(value, "from");
	const to = version(value, "to");
	return from === null || to === null ? null : { from, to, starts: num(value, "starts") ?? 0 };
}

/** The stored record; anything missing or malformed reads as its default. */
export function readUpdateRecord(store: MetaReader): UpdateRecord {
	const o = parse(store.getMeta(UPDATE_META));
	if (o === undefined) return NO_RECORD;
	return {
		state: UPDATE_STATES.find((s) => s === Reflect.get(o, "state")) ?? "current",
		latest: version(o, "latest"),
		reason: UPDATE_REASONS.find((r) => r === Reflect.get(o, "reason")) ?? null,
		checkedAt: num(o, "checkedAt"),
		waitingSince: num(o, "waitingSince"),
		pending: parsePending(Reflect.get(o, "pending")),
		asked: Reflect.get(o, "asked") === true,
		bad: version(o, "bad"),
		failures: num(o, "failures") ?? 0,
		retryAt: num(o, "retryAt"),
	};
}

/** The record as it is now: once turned on again, "off" is only what the service wrote before it looks again. */
export function currentUpdateRecord(store: MetaReader, current: string): UpdateRecord {
	const record = readUpdateRecord(store);
	const stale = record.state === "off-on-host" && !updatesOffHere(store);
	return stale ? { ...record, ...standing(record, current) } : record;
}

export function saveUpdateRecord(store: MetaStore, record: UpdateRecord): void {
	store.setMeta(UPDATE_META, JSON.stringify(record));
}

/** Turned off on this Mac (`warden host auto-update off`): beats the web app, "Update now" included. */
export function updatesOffHere(store: MetaReader): boolean {
	return store.getMeta(UPDATE_OFF_META) === "1";
}

export function setUpdatesOffHere(store: MetaStore, off: boolean): void {
	if (off) store.setMeta(UPDATE_OFF_META, "1");
	else store.deleteMeta(UPDATE_OFF_META);
}

/**
 * New member claims wait while the runner empties for an update. The hold is a time, renewed while it is wanted, so an
 * uplink that died never leaves the runner refusing claims.
 */
export function setUpdateHold(store: MetaStore, until: number | null): void {
	if (until === null) store.deleteMeta(UPDATE_HOLD_META);
	else store.setMeta(UPDATE_HOLD_META, String(until));
}

export function updateHeld(store: MetaReader, now: number): boolean {
	const until = Number(store.getMeta(UPDATE_HOLD_META) ?? Number.NaN);
	return Number.isFinite(until) && now < until;
}

/** The stored policy's `autoUpdate`; undefined = the relay has never said (it is too old, or the runner is new). */
export function policyAutoUpdate(raw: string | undefined): boolean | undefined {
	const o = parse(raw);
	const frame = o && decodeControl(JSON.stringify({ ...o, t: "policy" }));
	return frame?.t === "policy" ? frame.autoUpdate : undefined;
}
