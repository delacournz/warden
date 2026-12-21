/**
 * The device-condition vocabulary the viewer shares with `warden __device-stream` (plan WDN-VT, VT-0). Frames go
 * out on the stream's `input` channel; the device answers each one with a `conditions` line. Names mirror
 * `@delacour/warden-core/conditions/conditions.types` and the driver's `A11yOp`.
 */

export type ConditionArea = "appearance" | "a11y" | "permissions" | "location";
export type Appearance = "light" | "dark";
export type PermissionState = "granted" | "denied" | "unset";

export const TEXT_SIZE_NAMES = [
	"extra-small",
	"small",
	"medium",
	"large",
	"extra-large",
	"extra-extra-large",
	"extra-extra-extra-large",
	"accessibility-medium",
	"accessibility-large",
	"accessibility-extra-large",
	"accessibility-extra-extra-large",
	"accessibility-extra-extra-extra-large",
] as const;
export type TextSizeName = (typeof TEXT_SIZE_NAMES)[number];
/** A named iOS content size category, or an Android font scale where 1 is the default. */
export type TextSize = TextSizeName | number;

export const PERMISSION_NAMES = [
	"location",
	"locationAlways",
	"camera",
	"photos",
	"photosAdd",
	"contacts",
	"contactsLimited",
	"notifications",
	"microphone",
	"calendar",
	"reminders",
	"motion",
	"mediaLibrary",
	"siri",
] as const;
export type PermissionName = (typeof PERMISSION_NAMES)[number];

export type A11ySettings = {
	textSize?: TextSize;
	contrast?: "increased" | "normal";
	reduceMotion?: boolean;
	reduceTransparency?: boolean;
	screenReader?: boolean;
	colorInversion?: boolean;
	/** Android only: High contrast text */
	highContrastText?: boolean;
};

export type LocationScenario = "city-run" | "city-bike" | "freeway";

export type LocationOp =
	| { kind: "point"; lat: number; lon: number }
	| { kind: "scenario"; name: LocationScenario }
	| { kind: "route"; points: { lat: number; lon: number }[]; speedMps?: number; loop?: boolean }
	| { kind: "clear" };

/** What the device reports is simulated now; a route reports its waypoint count. */
export type LocationState =
	| { kind: "point"; lat: number; lon: number }
	| { kind: "scenario"; name: string }
	| { kind: "route"; points: number };

export type ConditionSet =
	| { area: "appearance"; value: Appearance }
	| { area: "a11y"; op: A11ySettings }
	| { area: "permissions"; grants: Partial<Record<PermissionName, PermissionState>>; bundleId?: string }
	| { area: "location"; op: LocationOp };

export type ConditionFrame =
	| { type: "condition"; id: string; set: ConditionSet }
	| { type: "conditionsQuery"; id: string }
	| { type: "conditionsReset"; id: string; area?: ConditionArea }
	| { type: "conditionsReset"; id: string; area: "permissions"; bundleId: string };

/** The device's answer to every condition frame (and an unsolicited push when it has one). */
export type DeviceConditions = {
	id?: string;
	platform: "ios" | "android";
	bundleId?: string;
	appearance?: Appearance;
	a11y: A11ySettings;
	permissions: Partial<Record<PermissionName, PermissionState>>;
	location?: LocationState;
	/** areas the lease has recorded: what `warden release` will undo */
	changed: ConditionArea[];
	skipped: { setting: string; reason: string }[];
	error?: { code: string; message: string };
};
