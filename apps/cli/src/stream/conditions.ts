import { activeConditions } from "@delacour/warden-core/conditions/conditions";
import {
	type A11yCondition,
	type ConditionArea,
	isPermissionName,
	type LocationScenario,
	type PermissionName,
	type PermissionState,
	TEXT_SIZE_NAMES,
	type TextSize,
} from "@delacour/warden-core/conditions/conditions.types";
import type { Driver } from "@delacour/warden-e2e/driver/driver.types";
import { err, ok, type Result } from "@delacour/warden-types/result";
import { clearLocation, moveLocation, setPoint } from "../agent-ui/conditions";
import type { ConditionsDeps } from "../agent-ui/conditions-types";
import type { UiDevice } from "../agent-ui/device";
import type { UiError } from "../agent-ui/output";
import type { UiRunEnv } from "../agent-ui/run";
import {
	a11yApply,
	a11yReset,
	appearanceApply,
	appearanceReset,
	permissionApply,
	permissionReset,
} from "../agent-ui/settings";
import { readState } from "../agent-ui/state";
import type { CommandContext } from "../context";

/**
 * The viewer's Tools panel on the device stream: `condition` / `conditionsQuery` / `conditionsReset` frames run through
 * the same recorded paths `warden ui` uses (so the lease holds the condition and `warden release` undoes it) and each
 * is answered with exactly one `{t:"conditions"}` line (`ConditionsLine`).
 */

export type ViewerArea = "appearance" | "a11y" | "permissions" | "location";

const VIEWER_AREAS: readonly ViewerArea[] = ["appearance", "a11y", "permissions", "location"];

/** The lease condition area a viewer area is recorded under. */
const RECORDED_AS: Readonly<Record<ViewerArea, ConditionArea>> = {
	appearance: "appearance",
	a11y: "a11y",
	permissions: "permission",
	location: "location",
};

/** The a11y switches the viewer may set (the platform gaps come back as `skipped`). */
type ViewerA11y = {
	textSize?: TextSize;
	contrast?: "increased" | "normal";
	reduceMotion?: boolean;
	reduceTransparency?: boolean;
	screenReader?: boolean;
	colorInversion?: boolean;
	highContrastText?: boolean;
};

const A11Y_BOOLEANS = [
	"reduceMotion",
	"reduceTransparency",
	"screenReader",
	"colorInversion",
	"highContrastText",
] as const;

type LatLon = { lat: number; lon: number };

export type ConditionSet =
	| { area: "appearance"; value: "light" | "dark" }
	| { area: "a11y"; op: ViewerA11y }
	| { area: "permissions"; grants: Partial<Record<PermissionName, PermissionState>>; bundleId?: string }
	| {
			area: "location";
			op:
				| { kind: "point"; lat: number; lon: number }
				| { kind: "scenario"; name: LocationScenario }
				| { kind: "route"; points: LatLon[]; speedMps?: number; loop?: boolean }
				| { kind: "clear" };
	  };

export type ConditionFrame =
	| { type: "condition"; id: string; set: ConditionSet }
	| { type: "conditionsQuery"; id: string }
	| { type: "conditionsReset"; id: string; area?: ViewerArea }
	/** one app's grants (the panel's Permissions tile), other apps' left as they are */
	| { type: "conditionsReset"; id: string; area: "permissions"; bundleId: string };

export const CONDITION_FRAME_TYPES: readonly ConditionFrame["type"][] = [
	"condition",
	"conditionsQuery",
	"conditionsReset",
];

export const isConditionFrameType = (type: string): type is ConditionFrame["type"] =>
	(CONDITION_FRAME_TYPES as readonly string[]).includes(type);

export type ConditionsLine = {
	t: "conditions";
	id?: string;
	platform: "ios" | "android";
	bundleId?: string;
	appearance?: "light" | "dark";
	a11y: ViewerA11y;
	permissions: Partial<Record<PermissionName, PermissionState>>;
	location?:
		| { kind: "point"; lat: number; lon: number }
		| { kind: "scenario"; name: string }
		| { kind: "route"; points: number };
	changed: ViewerArea[];
	skipped: { setting: string; reason: string }[];
	error?: { code: string; message: string };
};

type Failure = { code: string; message: string };

/** Longest route the viewer may send (a decoded polyline well under the data channel's message size). */
const MAX_ROUTE_POINTS = 500;
const MAX_SPEED_MPS = 200;
const SCENARIOS: readonly LocationScenario[] = ["city-run", "city-bike", "freeway"];
const STATES: readonly PermissionState[] = ["granted", "denied", "unset"];
const BUNDLE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$/;

const field = (value: unknown, key: string): unknown =>
	typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const bad = (message: string) => ({ success: false as const, error: { message } });

type Bad = { message: string };

function parseLatLon(value: unknown): Result<LatLon, string> {
	const lat = field(value, "lat");
	const lon = field(value, "lon");
	if (typeof lat !== "number" || typeof lon !== "number" || !Number.isFinite(lat) || !Number.isFinite(lon)) {
		return err("a location needs numeric lat and lon");
	}
	if (lat < -90 || lat > 90 || lon < -180 || lon > 180) return err("lat is -90..90 and lon is -180..180");
	return ok({ lat, lon });
}

/** Sets one a11y key on `out`, or says why its value is not allowed. */
function setA11yKey(out: ViewerA11y, key: string, value: unknown): string | undefined {
	if (key === "textSize") {
		const named = typeof value === "string" && (TEXT_SIZE_NAMES as readonly string[]).includes(value);
		const scaled = typeof value === "number" && Number.isFinite(value) && value > 0 && value <= 10;
		if (!named && !scaled) return "textSize is a size name or a font scale number";
		out.textSize = value as TextSize;
		return undefined;
	}
	if (key === "contrast") {
		if (value !== "increased" && value !== "normal") return "contrast is increased or normal";
		out.contrast = value;
		return undefined;
	}
	if (!(A11Y_BOOLEANS as readonly string[]).includes(key)) return `a11y has no setting ${key.slice(0, 40)}`;
	if (typeof value !== "boolean") return `${key} is true or false`;
	out[key as (typeof A11Y_BOOLEANS)[number]] = value;
	return undefined;
}

function parseA11y(op: unknown): Result<ViewerA11y, string> {
	if (!isRecord(op)) return err("a11y needs an op object");
	const out: ViewerA11y = {};
	for (const [key, value] of Object.entries(op)) {
		const problem = setA11yKey(out, key, value);
		if (problem !== undefined) return err(problem);
	}
	return Object.keys(out).length === 0 ? err("a11y needs at least one setting") : ok(out);
}

function parsePermissions(frame: unknown): Result<ConditionSet, string> {
	const grants = field(frame, "grants");
	if (!isRecord(grants) || Object.keys(grants).length === 0) return err("permissions needs grants");
	const out: Partial<Record<PermissionName, PermissionState>> = {};
	for (const [name, state] of Object.entries(grants)) {
		if (!isPermissionName(name)) return err(`${name.slice(0, 40)} is not a permission`);
		if (typeof state !== "string" || !(STATES as readonly string[]).includes(state)) {
			return err("a permission is granted, denied or unset");
		}
		out[name] = state as PermissionState;
	}
	const bundleId = field(frame, "bundleId");
	if (bundleId === undefined) return ok({ area: "permissions", grants: out });
	if (typeof bundleId !== "string" || !BUNDLE_ID.test(bundleId)) return err("bundleId is not a bundle id");
	return ok({ area: "permissions", grants: out, bundleId });
}

function parseRoute(op: unknown): Result<ConditionSet, string> {
	const raw = field(op, "points");
	if (!Array.isArray(raw) || raw.length === 0) return err("a route needs points");
	if (raw.length > MAX_ROUTE_POINTS) return err(`a route takes at most ${MAX_ROUTE_POINTS} points`);
	const points: LatLon[] = [];
	for (const item of raw) {
		const at = parseLatLon(item);
		if (!at.success) return at;
		points.push(at.data);
	}
	const speed = field(op, "speedMps");
	if (speed !== undefined && (typeof speed !== "number" || !(speed > 0) || speed > MAX_SPEED_MPS)) {
		return err(`speedMps is a number of metres per second up to ${MAX_SPEED_MPS}`);
	}
	const loop = field(op, "loop");
	if (loop !== undefined && typeof loop !== "boolean") return err("loop is true or false");
	return ok({
		area: "location",
		op: {
			kind: "route",
			points,
			...(typeof speed === "number" ? { speedMps: speed } : {}),
			...(loop === true ? { loop: true } : {}),
		},
	});
}

function parseLocation(op: unknown): Result<ConditionSet, string> {
	const kind = field(op, "kind");
	switch (kind) {
		case "clear":
			return ok({ area: "location", op: { kind: "clear" } });
		case "point": {
			const at = parseLatLon(op);
			return at.success ? ok({ area: "location", op: { kind: "point", ...at.data } }) : at;
		}
		case "scenario": {
			const name = field(op, "name");
			const known = SCENARIOS.find((s) => s === name);
			return known === undefined
				? err(`scenario is ${SCENARIOS.join(", ")}`)
				: ok({ area: "location", op: { kind: "scenario", name: known } });
		}
		case "route":
			return parseRoute(op);
		case "gpx":
			return err("a gpx file is not taken from the viewer");
		default:
			return err("location is point, scenario, route or clear");
	}
}

function parseSet(set: unknown): Result<ConditionSet, string> {
	switch (field(set, "area")) {
		case "appearance": {
			const value = field(set, "value");
			return value === "light" || value === "dark"
				? ok({ area: "appearance", value })
				: err("appearance is light or dark");
		}
		case "a11y": {
			const op = parseA11y(field(set, "op"));
			return op.success ? ok({ area: "a11y", op: op.data }) : op;
		}
		case "permissions":
			return parsePermissions(set);
		case "location":
			return parseLocation(field(set, "op"));
		default:
			return err("area is appearance, a11y, permissions or location");
	}
}

/** A `conditionsReset` frame: every area, one area, or one app's permissions (`bundleId`, only with that area). */
function parseReset(frame: unknown, id: string): Result<Extract<ConditionFrame, { type: "conditionsReset" }>, string> {
	const area = field(frame, "area");
	const bundleId = field(frame, "bundleId");
	if (bundleId !== undefined) {
		if (area !== "permissions") return err("bundleId goes with area permissions");
		if (typeof bundleId !== "string" || !BUNDLE_ID.test(bundleId)) return err("bundleId is not a bundle id");
		return ok({ type: "conditionsReset", id, area, bundleId });
	}
	if (area === undefined) return ok({ type: "conditionsReset", id });
	const known = VIEWER_AREAS.find((a) => a === area);
	return known === undefined
		? err("area is appearance, a11y, permissions or location")
		: ok({ type: "conditionsReset", id, area: known });
}

/**
 * A condition frame as typed data, or why it is not one (with its `id` when it has one, so the viewer's pending
 * request still gets its answer). Messages never quote the frame.
 */
export function parseConditionFrame(type: string, frame: unknown): Result<ConditionFrame, Bad & { id?: string }> {
	const rawId = field(frame, "id");
	const id = typeof rawId === "string" && rawId.length > 0 && rawId.length <= 128 ? rawId : undefined;
	if (id === undefined) return bad(`${type} needs an id`);
	const fail = (message: string) => ({ success: false as const, error: { id, message } });
	switch (type) {
		case "condition": {
			const set = parseSet(field(frame, "set"));
			return set.success ? ok({ type, id, set: set.data }) : fail(set.error);
		}
		case "conditionsQuery":
			return ok({ type, id });
		case "conditionsReset": {
			const reset = parseReset(frame, id);
			return reset.success ? reset : fail(reset.error);
		}
		default:
			return fail(`${type} is not a conditions frame`);
	}
}

type Records = ReturnType<typeof activeConditions>;

function recordIn<A extends ConditionArea>(records: Records, area: A) {
	return records.find((r): r is Extract<Records[number], { area: A }> => r.area === area);
}

/** The recorded a11y settings the viewer can set. */
function a11yOf(records: Records): ViewerA11y {
	const value: A11yCondition = recordIn(records, "a11y")?.value ?? {};
	const out: ViewerA11y = {};
	if (value.textSize !== undefined) out.textSize = value.textSize;
	if (value.contrast !== undefined) out.contrast = value.contrast;
	for (const key of A11Y_BOOLEANS) if (value[key] !== undefined) out[key] = value[key];
	return out;
}

/** The recorded grants of `bundleId`. */
function permissionsOf(records: Records, bundleId: string | undefined): ConditionsLine["permissions"] {
	const out: ConditionsLine["permissions"] = {};
	for (const grant of recordIn(records, "permission")?.value.grants ?? []) {
		if (grant.bundleId === bundleId) out[grant.permission] = grant.state;
	}
	return out;
}

/** The recorded location as the line shows it (a gpx file has no viewer shape). */
function locationOf(records: Records): ConditionsLine["location"] {
	const place = recordIn(records, "location")?.value;
	if (place === undefined) return undefined;
	switch (place.kind) {
		case "point":
			return { kind: "point", lat: place.lat, lon: place.lon };
		case "scenario":
			return { kind: "scenario", name: place.name };
		case "route":
			return { kind: "route", points: place.points.length };
		default:
			return undefined;
	}
}

/** The viewer areas the lease has recorded: what release will undo. */
function changedOf(records: Records): ViewerArea[] {
	return VIEWER_AREAS.filter((area) => {
		const record = recordIn(records, RECORDED_AS[area]);
		if (record === undefined) return false;
		return record.area === "permission" ? record.value.grants.length > 0 : true;
	});
}

/** What the handler needs from `__device-stream`. */
export type ViewerConditionsHost = {
	ctx: CommandContext;
	/** the leased device: its lease is where conditions are recorded */
	device: UiDevice;
	driver: Pick<Driver, "appearance">;
	/** how condition ports open, how a route ticker is spawned (default: real) */
	deps: Required<ConditionsDeps>;
	env: UiRunEnv;
	/** one `conditions` line to the viewer */
	reply: (line: ConditionsLine) => void;
	log: (line: string) => void;
};

export type ViewerConditions = {
	run(frame: ConditionFrame): Promise<void>;
	/** a frame that is not valid but has an id: answered with an error line */
	reject(id: string, message: string): Promise<void>;
};

const failureOf = (error: UiError): Failure => ({ code: error.code, message: error.message });

/** The `skipped` entries of a successful `a11y set` / `permission set` result. */
function skippedOf(done: unknown): { setting: string; reason: string }[] {
	const skipped = field(field(done, "result"), "skipped");
	if (!Array.isArray(skipped)) return [];
	return skipped.flatMap((entry) => {
		const name = field(entry, "setting") ?? field(entry, "permission");
		const reason = field(entry, "reason");
		return typeof name === "string" && typeof reason === "string" ? [{ setting: name, reason }] : [];
	});
}

type Outcome = { error?: Failure; skipped?: { setting: string; reason: string }[]; bundleId?: string };

const NO_APP: Failure = { code: "E_NO_APP", message: "Open an app first (warden ui open <bundleId>)" };

export function createViewerConditions(host: ViewerConditionsHost): ViewerConditions {
	const { ctx, device, deps, env } = host;
	const leaseId = device.lease.id;
	/** the app permissions last applied to: the line's app when the agent has opened none */
	let lastBundle: string | undefined;

	const appOf = (): string | undefined => {
		try {
			return readState(ctx, device.udid).app;
		} catch {
			return undefined;
		}
	};

	async function snapshot(id: string | undefined, outcome: Outcome): Promise<ConditionsLine> {
		const records = activeConditions(ctx.store(), leaseId);
		const bundleId = outcome.bundleId ?? appOf() ?? lastBundle;
		const location = locationOf(records);
		const appearance = await host.driver.appearance().catch(() => undefined);
		return {
			t: "conditions",
			...(id === undefined ? {} : { id }),
			platform: device.platform,
			...(bundleId === undefined ? {} : { bundleId }),
			...(appearance?.success ? { appearance: appearance.data } : {}),
			a11y: a11yOf(records),
			permissions: permissionsOf(records, bundleId),
			...(location === undefined ? {} : { location }),
			changed: changedOf(records),
			skipped: outcome.skipped ?? [],
			...(outcome.error === undefined ? {} : { error: outcome.error }),
		};
	}

	function fromUi(done: Result<unknown, UiError>): Outcome {
		return done.success ? { skipped: skippedOf(done.data) } : { error: failureOf(done.error) };
	}

	async function setLocation(set: Extract<ConditionSet, { area: "location" }>): Promise<Outcome> {
		const op = set.op;
		switch (op.kind) {
			case "clear":
				return fromUi(await clearLocation(ctx, env, deps, device));
			case "point":
				return fromUi(await setPoint(ctx, env, deps, device, { lat: op.lat, lon: op.lon }, undefined));
			case "scenario":
				return fromUi(await moveLocation(ctx, env, deps, device, "location-scenario", op));
			case "route":
				return fromUi(await moveLocation(ctx, env, deps, device, "location-route", op));
		}
	}

	async function setPermissions(set: Extract<ConditionSet, { area: "permissions" }>): Promise<Outcome> {
		const bundleId = set.bundleId ?? appOf();
		if (bundleId === undefined) return { error: NO_APP };
		const done = await permissionApply(ctx, deps, device, set.grants, bundleId);
		if (done.success) lastBundle = bundleId;
		return { ...fromUi(done), bundleId };
	}

	async function apply(set: ConditionSet): Promise<Outcome> {
		switch (set.area) {
			case "appearance":
				return fromUi(await appearanceApply(ctx, device, host.driver, set.value));
			case "a11y":
				return fromUi(await a11yApply(ctx, deps, device, set.op));
			case "permissions":
				return setPermissions(set);
			case "location":
				return setLocation(set);
		}
	}

	async function resetArea(area: ViewerArea): Promise<Outcome> {
		switch (area) {
			case "appearance":
				return fromUi(await appearanceReset(ctx, device, host.driver));
			case "a11y":
				return fromUi(await a11yReset(ctx, deps, device));
			case "permissions":
				return fromUi(await permissionReset(ctx, deps, device, undefined));
			case "location": {
				if (!activeConditions(ctx.store(), leaseId).some((r) => r.area === "location")) return {};
				return fromUi(await clearLocation(ctx, env, deps, device));
			}
		}
	}

	async function resetAreas(area: ViewerArea | undefined): Promise<Outcome> {
		let first: Failure | undefined;
		const skipped: { setting: string; reason: string }[] = [];
		for (const next of area === undefined ? VIEWER_AREAS : [area]) {
			const done = await resetArea(next);
			first ??= done.error;
			skipped.push(...(done.skipped ?? []));
		}
		return { ...(first === undefined ? {} : { error: first }), skipped };
	}

	async function outcomeOf(frame: ConditionFrame): Promise<Outcome> {
		switch (frame.type) {
			case "condition":
				return apply(frame.set);
			case "conditionsQuery":
				return {};
			case "conditionsReset":
				if ("bundleId" in frame) {
					return { ...fromUi(await permissionReset(ctx, deps, device, frame.bundleId)), bundleId: frame.bundleId };
				}
				return resetAreas(frame.area);
		}
	}

	return {
		async run(frame) {
			let outcome: Outcome;
			try {
				outcome = await outcomeOf(frame);
			} catch (error) {
				host.log(`conditions: ${frame.type} threw: ${error instanceof Error ? error.message : "unknown"}`);
				outcome = { error: { code: "E_INTERNAL", message: "the device could not apply that" } };
			}
			host.reply(await snapshot(frame.id, outcome));
		},
		async reject(id, message) {
			host.reply(await snapshot(id, { error: { code: "E_BAD_FRAME", message } }));
		},
	};
}
