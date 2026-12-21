/** Readers for `warden … --json` documents. Input is untrusted JSON: anything malformed reads as empty or `?`. */

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function str(value: unknown): string | undefined {
	return typeof value === "string" ? value : undefined;
}

function num(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function at(value: unknown, ...path: string[]): unknown {
	let current = value;
	for (const key of path) {
		if (!isObject(current)) return undefined;
		current = current[key];
	}
	return current;
}

/** A `--json` failure envelope (`{ error: { code, message } }`) as `code: message`; undefined when there is none. */
export function errorSummary(doc: unknown): string | undefined {
	const code = str(at(doc, "error", "code"));
	const message = str(at(doc, "error", "message"));
	if (!code && !message) return undefined;
	return [code, message].filter((part) => part !== undefined).join(": ");
}

/** `claim --json` → its lease ids. */
export function claimedLeaseIds(doc: unknown): string[] {
	const leases = at(doc, "leases");
	if (!Array.isArray(leases)) return [];
	return leases.flatMap((lease) => {
		const id = str(at(lease, "leaseId"));
		return id ? [id] : [];
	});
}

export type DeviceLeaseKind = "device" | "remote-device" | "host-device";

export type DeviceLease = {
	id: string;
	kind: DeviceLeaseKind;
	platform: string;
	name: string;
	state: string;
	label?: string;
	stopReason?: string;
	host?: string;
};

const DEVICE_KINDS: readonly string[] = ["device", "remote-device", "host-device"] satisfies DeviceLeaseKind[];

function isDeviceKind(kind: string): kind is DeviceLeaseKind {
	return DEVICE_KINDS.includes(kind);
}

/** `ls --json` → its device leases (local, hosted, on a host); ports and builds are left out. */
export function deviceLeases(doc: unknown): DeviceLease[] {
	const leases = at(doc, "leases");
	if (!Array.isArray(leases)) return [];
	return leases.flatMap((lease): DeviceLease[] => {
		const id = str(at(lease, "id"));
		const kind = str(at(lease, "resource", "kind"));
		if (!id || !kind || !isDeviceKind(kind)) return [];
		const label = str(at(lease, "label"));
		const stopReason = str(at(lease, "stopReason"));
		const host = str(at(lease, "resource", "host"));
		return [
			{
				id,
				kind,
				platform: str(at(lease, "resource", "platform")) ?? "?",
				name: str(at(lease, "resource", "name")) ?? "?",
				state: str(at(lease, "state")) ?? "?",
				...(label ? { label } : {}),
				...(stopReason ? { stopReason } : {}),
				...(host ? { host } : {}),
			},
		];
	});
}

const WHERE: Record<DeviceLeaseKind, string> = { device: "local", "remote-device": "cloud", "host-device": "host" };

/** One picker line: `<id> · <where> <platform> <name> · <state> · <label>`. */
export function leaseLabel(lease: DeviceLease): string {
	const where = lease.kind === "host-device" && lease.host ? `host ${lease.host}` : WHERE[lease.kind];
	const state = lease.stopReason ? `stop_reason: ${lease.stopReason}` : lease.state;
	return [`${lease.id}`, `${where} ${lease.platform} ${lease.name}`, state, ...(lease.label ? [lease.label] : [])].join(
		" · "
	);
}

function usd(value: number): string {
	return `$${value.toFixed(2)}`;
}

function row(key: string, value: string): string {
	return `${key.padEnd(10)} ${value}`;
}

/** The Revyl link: its state and active devices, plus the approval code while one is waiting. */
function remoteLines(remote: unknown): string[] {
	if (!isObject(remote)) return [row("revyl", "not connected")];
	const lines = [row("revyl", `${str(remote.state) ?? "?"} · ${num(remote.active) ?? 0} active`)];
	const code = str(at(remote, "approval", "userCode"));
	if (code) lines.push(row("approve", `${code} at ${str(at(remote, "approval", "uri")) ?? "?"}`));
	return lines;
}

/** Prepaid balance (rate, minutes left) and the trial when there is one. */
function billingLines(billing: unknown): string[] {
	const balance = num(at(billing, "balanceUsd"));
	if (balance === undefined) return [row("balance", "billing unavailable")];
	const rate = num(at(billing, "ratePerMinuteUsd"));
	const minutes = num(at(billing, "estMinutesLeft"));
	const parts = [usd(balance)];
	if (rate !== undefined) parts.push(`${usd(rate)}/min`);
	if (minutes !== undefined) parts.push(`~${minutes} min left`);
	const lines = [row("balance", parts.join(" · "))];
	const trial = str(at(billing, "trial", "state"));
	if (!trial || trial === "none") return lines;
	const amount = num(at(billing, "trial", "amountUsd"));
	lines.push(row("trial", amount === undefined ? trial : `${trial} (${usd(amount)})`));
	return lines;
}

/** `whoami --json` → aligned summary lines (api, account, org, Revyl state, approval code, balance, trial). */
export function summarizeWhoami(doc: unknown): string[] {
	const org = at(doc, "organization");
	return [
		row("api", str(at(doc, "apiUrl")) ?? "?"),
		row("account", `${str(at(doc, "account")) ?? "?"} (${str(at(doc, "user", "email")) ?? "?"})`),
		row("org", isObject(org) ? `${str(org.name) ?? "?"} (${str(org.slug) ?? "?"})` : "none"),
		...remoteLines(at(doc, "remote")),
		...billingLines(at(doc, "billing")),
	];
}
