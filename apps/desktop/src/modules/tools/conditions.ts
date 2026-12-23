import {
	type A11ySettings,
	type Appearance,
	type ConditionArea,
	type ConditionFrame,
	type ConditionSet,
	type DeviceConditions,
	type LocationScenario,
	type LocationState,
	PERMISSION_NAMES,
	type PermissionName,
	type PermissionState,
	TEXT_SIZE_NAMES,
	type TextSize,
	type TextSizeName,
} from "../../core/api/conditions.types.ts";
import type { Platform } from "../../core/api/device.api.ts";
import { type Coordinates, LOCATION_PRESETS } from "../interaction/location.ts";

/** What the Tools window asks the device window to do; it turns each into a frame (`frameFor`). */
export type ToolsIntent =
	| { kind: "set"; set: ConditionSet }
	| { kind: "reset"; area?: ConditionArea }
	/** the grants of one app (the Permissions tile's app), leaving other apps' alone */
	| { kind: "resetPermissions"; bundleId: string }
	| { kind: "query" };

export function frameFor(intent: ToolsIntent, id: string): ConditionFrame {
	if (intent.kind === "set") return { type: "condition", id, set: intent.set };
	if (intent.kind === "query") return { type: "conditionsQuery", id };
	if (intent.kind === "resetPermissions") {
		return { type: "conditionsReset", id, area: "permissions", bundleId: intent.bundleId };
	}
	return intent.area ? { type: "conditionsReset", id, area: intent.area } : { type: "conditionsReset", id };
}

const AREAS: ReadonlySet<string> = new Set(["appearance", "a11y", "permissions", "location"]);
const STATES: ReadonlySet<string> = new Set(["granted", "denied", "unset"]);
const PERMISSIONS: ReadonlySet<string> = new Set(PERMISSION_NAMES);
const SIZES: ReadonlySet<string> = new Set(TEXT_SIZE_NAMES);

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): v is string => typeof v === "string";
const bool = (v: unknown): v is boolean => typeof v === "boolean";
const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

function textSizeOf(v: unknown): TextSize | undefined {
	if (num(v) && v > 0) return v;
	return str(v) && SIZES.has(v) ? (v as TextSizeName) : undefined;
}

function a11yOf(v: unknown): A11ySettings {
	if (!isObj(v)) return {};
	const textSize = textSizeOf(v.textSize);
	return {
		...(textSize !== undefined ? { textSize } : {}),
		...(v.contrast === "increased" || v.contrast === "normal" ? { contrast: v.contrast } : {}),
		...(bool(v.reduceMotion) ? { reduceMotion: v.reduceMotion } : {}),
		...(bool(v.reduceTransparency) ? { reduceTransparency: v.reduceTransparency } : {}),
		...(bool(v.screenReader) ? { screenReader: v.screenReader } : {}),
		...(bool(v.colorInversion) ? { colorInversion: v.colorInversion } : {}),
		...(bool(v.highContrastText) ? { highContrastText: v.highContrastText } : {}),
	};
}

function permissionsOf(v: unknown): Partial<Record<PermissionName, PermissionState>> {
	if (!isObj(v)) return {};
	const entries = Object.entries(v).filter(([k, s]) => PERMISSIONS.has(k) && str(s) && STATES.has(s));
	return Object.fromEntries(entries) as Partial<Record<PermissionName, PermissionState>>;
}

function locationOf(v: unknown): LocationState | undefined {
	if (!isObj(v)) return undefined;
	if (v.kind === "point" && num(v.lat) && num(v.lon)) return { kind: "point", lat: v.lat, lon: v.lon };
	if (v.kind === "scenario" && str(v.name)) return { kind: "scenario", name: v.name };
	if (v.kind === "route" && num(v.points)) return { kind: "route", points: v.points };
	return undefined;
}

function skippedOf(v: unknown): DeviceConditions["skipped"] {
	if (!Array.isArray(v)) return [];
	return v.filter((s): s is { setting: string; reason: string } => isObj(s) && str(s.setting) && str(s.reason));
}

/** A `conditions` line from `__device-stream` as the viewer uses it; undefined without a platform. */
export function parseConditions(value: unknown): DeviceConditions | undefined {
	if (!isObj(value)) return undefined;
	if (value.platform !== "ios" && value.platform !== "android") return undefined;
	const location = locationOf(value.location);
	const error = isObj(value.error) && str(value.error.message) ? value.error : undefined;
	return {
		...(str(value.id) ? { id: value.id } : {}),
		platform: value.platform,
		...(str(value.bundleId) ? { bundleId: value.bundleId } : {}),
		...(value.appearance === "light" || value.appearance === "dark"
			? { appearance: value.appearance as Appearance }
			: {}),
		a11y: a11yOf(value.a11y),
		permissions: permissionsOf(value.permissions),
		...(location ? { location } : {}),
		changed: Array.isArray(value.changed)
			? value.changed.filter((a): a is ConditionArea => str(a) && AREAS.has(a))
			: [],
		skipped: skippedOf(value.skipped),
		...(error ? { error: { code: str(error.code) ? error.code : "ERROR", message: String(error.message) } } : {}),
	};
}

export type ToggleKey =
	| "contrast"
	| "reduceMotion"
	| "reduceTransparency"
	| "screenReader"
	| "colorInversion"
	| "highContrastText";

export type Toggle = { key: ToggleKey; label: string };

const IOS_TOGGLES: readonly Toggle[] = [
	{ key: "contrast", label: "Increase Contrast" },
	{ key: "reduceMotion", label: "Reduce Motion" },
	{ key: "reduceTransparency", label: "Reduce Transparency" },
	{ key: "screenReader", label: "VoiceOver" },
];

const ANDROID_TOGGLES: readonly Toggle[] = [
	{ key: "highContrastText", label: "High Contrast Text" },
	{ key: "reduceMotion", label: "Remove Animations" },
	{ key: "colorInversion", label: "Color Inversion" },
	{ key: "screenReader", label: "TalkBack" },
];

/** The accessibility switches the platform's driver applies (`A11yOp`), in display order. */
export function togglesFor(platform: Platform): readonly Toggle[] {
	return platform === "ios" ? IOS_TOGGLES : ANDROID_TOGGLES;
}

export function toggleOn(a11y: A11ySettings, key: ToggleKey): boolean {
	return key === "contrast" ? a11y.contrast === "increased" : a11y[key] === true;
}

export function toggleOp(key: ToggleKey, on: boolean): A11ySettings {
	return key === "contrast" ? { contrast: on ? "increased" : "normal" } : { [key]: on };
}

const ANDROID_SCALES = [0.85, 1, 1.15, 1.3, 1.5, 1.75, 2] as const;

/** Approximate font scale of each iOS category (warden-core `TEXT_SIZE_SCALE`), to place a name on Android's scale. */
const NAME_SCALE: Record<TextSizeName, number> = {
	"extra-small": 0.82,
	small: 0.88,
	medium: 0.94,
	large: 1,
	"extra-large": 1.12,
	"extra-extra-large": 1.24,
	"extra-extra-extra-large": 1.35,
	"accessibility-medium": 1.6,
	"accessibility-large": 1.9,
	"accessibility-extra-large": 2.35,
	"accessibility-extra-extra-large": 2.75,
	"accessibility-extra-extra-extra-large": 3.1,
};

/** Slider stops: the 12 content size categories on iOS, Android's own font scales. */
export function textSizeSteps(platform: Platform): readonly TextSize[] {
	return platform === "ios" ? TEXT_SIZE_NAMES : ANDROID_SCALES;
}

function nearest(steps: readonly number[], value: number): number {
	let best = 0;
	steps.forEach((s, i) => {
		if (Math.abs(s - value) < Math.abs((steps[best] ?? 0) - value)) best = i;
	});
	return best;
}

/** Which stop shows `size`; the platform default (`large` / 1) when unset, the nearest stop for a stray value. */
export function textSizeIndex(platform: Platform, size: TextSize | undefined): number {
	if (platform === "ios") {
		if (size === undefined) return TEXT_SIZE_NAMES.indexOf("large");
		if (typeof size === "string") return TEXT_SIZE_NAMES.indexOf(size);
		return nearest(
			TEXT_SIZE_NAMES.map((n) => NAME_SCALE[n]),
			size
		);
	}
	if (size === undefined) return 1;
	return nearest(ANDROID_SCALES, typeof size === "number" ? size : NAME_SCALE[size]);
}

const SHORT: Record<TextSizeName, string> = {
	"extra-small": "XS",
	small: "S",
	medium: "M",
	large: "Default",
	"extra-large": "XL",
	"extra-extra-large": "XXL",
	"extra-extra-extra-large": "XXXL",
	"accessibility-medium": "AX M",
	"accessibility-large": "AX L",
	"accessibility-extra-large": "AX XL",
	"accessibility-extra-extra-large": "AX XXL",
	"accessibility-extra-extra-extra-large": "AX XXXL",
};

export function textSizeLabel(size: TextSize): string {
	if (typeof size === "string") return SHORT[size];
	return size === 1 ? "Default" : `${Math.round(size * 100)}%`;
}

export type PermissionRow = { name: PermissionName; label: string };

const PERMISSION_ROWS: readonly (PermissionRow & { platforms: readonly Platform[] })[] = [
	{ name: "camera", label: "Camera", platforms: ["android"] },
	{ name: "microphone", label: "Microphone", platforms: ["ios", "android"] },
	{ name: "photos", label: "Photos", platforms: ["ios", "android"] },
	{ name: "photosAdd", label: "Add to Photos", platforms: ["ios"] },
	{ name: "contacts", label: "Contacts", platforms: ["ios", "android"] },
	{ name: "contactsLimited", label: "Contacts (Limited)", platforms: ["ios"] },
	{ name: "calendar", label: "Calendar", platforms: ["ios", "android"] },
	{ name: "reminders", label: "Reminders", platforms: ["ios"] },
	{ name: "location", label: "Location", platforms: ["ios", "android"] },
	{ name: "locationAlways", label: "Location (Always)", platforms: ["ios", "android"] },
	{ name: "notifications", label: "Notifications", platforms: ["android"] },
	{ name: "motion", label: "Motion & Fitness", platforms: ["ios", "android"] },
	{ name: "mediaLibrary", label: "Media Library", platforms: ["ios", "android"] },
	{ name: "siri", label: "Siri", platforms: ["ios"] },
];

/**
 * The permissions the platform's driver can set: iOS `simctl privacy` has no camera or notifications service,
 * Android has no add-only photos, limited contacts, reminders or Siri.
 */
export function permissionsFor(platform: Platform): readonly PermissionRow[] {
	return PERMISSION_ROWS.filter((r) => r.platforms.includes(platform)).map(({ name, label }) => ({ name, label }));
}

/** The trust strip's line: what `warden release` will undo. */
export function changeSummary(changed: readonly ConditionArea[]): string {
	if (changed.length === 0) return "Device as leased";
	return `${changed.length} ${changed.length === 1 ? "change" : "changes"} · undone on release`;
}

function locationAfter(op: Extract<ConditionSet, { area: "location" }>["op"]): LocationState | undefined {
	if (op.kind === "clear") return undefined;
	if (op.kind === "route") return { kind: "route", points: op.points.length };
	return op;
}

/** The state with `set` applied, shown while its frame is in flight; the device's next line replaces it. */
export function withOptimistic(state: DeviceConditions, set: ConditionSet): DeviceConditions {
	const changed = state.changed.includes(set.area) ? state.changed : [...state.changed, set.area];
	const { error: _error, ...rest } = state;
	const next: DeviceConditions = { ...rest, changed };
	switch (set.area) {
		case "appearance":
			return { ...next, appearance: set.value };
		case "a11y":
			return { ...next, a11y: { ...state.a11y, ...set.op } };
		case "permissions":
			return { ...next, permissions: { ...state.permissions, ...set.grants } };
		case "location": {
			const location = locationAfter(set.op);
			const { location: _old, ...rest } = next;
			return location ? { ...rest, location } : rest;
		}
	}
}

const ALL_AREAS: readonly ConditionArea[] = ["appearance", "a11y", "permissions", "location"];

/** What in-flight intents touch: `a11y.<key>`, `permissions.<name>` or a whole area, for the tiles' pending state. */
export function pendingKeys(intents: readonly ToolsIntent[]): string[] {
	return intents.flatMap((intent): string[] => {
		if (intent.kind === "query") return [];
		if (intent.kind === "reset") return intent.area ? [intent.area] : [...ALL_AREAS];
		if (intent.kind === "resetPermissions") return ["permissions"];
		const { set } = intent;
		if (set.area === "a11y") return Object.keys(set.op).map((k) => `a11y.${k}`);
		if (set.area === "permissions") return Object.keys(set.grants).map((k) => `permissions.${k}`);
		return [set.area];
	});
}

/** Whether `key` (`a11y.reduceMotion`, `a11y`, `location`) is waiting on an answer. */
export function isPending(keys: readonly string[], key: string): boolean {
	return keys.some((k) => k === key || key.startsWith(`${k}.`) || k.startsWith(`${key}.`));
}

/** The device's state with the in-flight sets laid over it, so a tile shows what was asked until the answer lands. */
export function withOverlay(state: DeviceConditions, intents: readonly ToolsIntent[]): DeviceConditions {
	return intents.reduce((acc, intent) => (intent.kind === "set" ? withOptimistic(acc, intent.set) : acc), state);
}

const SCENARIO_LABEL: Record<LocationScenario, string> = {
	"city-run": "Run route",
	"city-bike": "Bike route",
	freeway: "Drive route",
};

const isScenario = (name: string): name is LocationScenario => name in SCENARIO_LABEL;

/** Whether two points are the same place to four decimals (~11 m). */
export const samePlace = (a: { lat: number; lon: number }, b: Coordinates) =>
	Math.abs(a.lat - b.latitude) < 1e-4 && Math.abs(a.lon - b.longitude) < 1e-4;

/** The Location tile's one line: a preset's name, a scenario, a route's size or the raw point. */
export function locationSummary(location: LocationState | undefined): string {
	if (!location) return "Not simulated";
	switch (location.kind) {
		case "scenario":
			return isScenario(location.name) ? SCENARIO_LABEL[location.name] : location.name;
		case "route":
			return `Route · ${location.points} ${location.points === 1 ? "point" : "points"}`;
		case "point":
			return LOCATION_PRESETS.find((p) => samePlace(location, p))?.name ?? `${location.lat}, ${location.lon}`;
	}
}
