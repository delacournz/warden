import type { Platform } from "../../core/api/device.api.ts";

/** What the app runs on (`dashboard_status`). Only a Mac runs iOS simulators itself. */
export type Os = "macos" | "windows" | "linux";

/** Where a new session runs (`src-tauri/src/dashboard/claim.rs` `Place`; keep the two equal). */
export type Place =
	| { kind: "local" }
	| { kind: "runner"; name: string }
	| { kind: "any-runner" }
	| { kind: "warden-mac" }
	| { kind: "hosted" };

export type PlaceOption = {
	id: string;
	place: Place;
	title: string;
	detail: string;
	/** it costs money, or may: only ever picked by the user */
	billed?: true;
	/** why it cannot be picked now */
	disabled?: string;
};

export type Places = {
	/** this machine; absent when it cannot run the platform */
	local?: PlaceOption;
	/** Macs and PCs the user or their organization run */
	runners: PlaceOption[];
	/** warden's own, billed per minute */
	cloud: PlaceOption[];
	/** why the organization's runners are not listed (signed out, offline) */
	runnersUnavailable?: string;
};

type Runner = { name: string; unusable: Partial<Record<Platform, string>> };

/** `dashboard_places`, read defensively: the CLI may be another version than this app. */
export type PlacesDoc = {
	runners: Runner[];
	runnersUnavailable?: string;
	macRate?: number;
	hostedRate?: number;
};

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null;
const objects = (v: unknown): Obj[] => (Array.isArray(v) ? v.filter(isObj) : []);
const text = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);
const price = (v: unknown): number | undefined => (typeof v === "number" && v > 0 ? v : undefined);

function unusableOf(row: Obj): Runner["unusable"] {
	if (!isObj(row.unusable)) {
		const status = text(row.status);
		return status === undefined || status === "online" ? {} : { ios: status, android: status };
	}
	const ios = text(row.unusable.ios);
	const android = text(row.unusable.android);
	return { ...(ios ? { ios } : {}), ...(android ? { android } : {}) };
}

/** Hosts added here first (ssh ones have no status to show), then the organization's runners, each once. */
function runnersOf(hosts: Obj): Runner[] {
	const added = objects(hosts.hosts)
		.filter((h) => !isObj(h.relay))
		.flatMap((h) => text(h.name) ?? [])
		.map((name): Runner => ({ name, unusable: {} }));
	const enrolled = objects(hosts.runners)
		.filter((r) => r.managed !== true)
		.flatMap((r): Runner[] => {
			const name = text(r.local) ?? text(r.name);
			// a host added here under that name is the one `--host` means
			return name === undefined || added.some((a) => a.name === name) ? [] : [{ name, unusable: unusableOf(r) }];
		});
	return [...added, ...enrolled];
}

export function parsePlaces(doc: unknown): PlacesDoc {
	if (!isObj(doc)) return { runners: [] };
	const hosts = isObj(doc.hosts) ? doc.hosts : {};
	const billing = isObj(doc.billing) && isObj(doc.billing.billing) ? doc.billing.billing : {};
	// the dialog's heading already says whose runners these are
	const unavailable = text(hosts.runnersUnavailable)?.replace(/^your organization's runners: /, "");
	const macRate = price(billing.macRatePerMinuteUsd);
	const hostedRate = price(billing.ratePerMinuteUsd);
	return {
		runners: runnersOf(hosts),
		...(unavailable ? { runnersUnavailable: unavailable } : {}),
		...(macRate ? { macRate } : {}),
		...(hostedRate ? { hostedRate } : {}),
	};
}

/** `billed per minute`, or `$0.10 a minute` when the price is known. */
function billed(rate: number | undefined): string {
	if (rate === undefined) return "billed per minute";
	const cents = rate.toFixed(2);
	return `$${Number(cents) === rate ? cents : Number(rate.toFixed(4))} a minute`;
}

const HERE: Record<Os, string> = { macos: "This Mac", windows: "This PC", linux: "This computer" };

function localOption(platform: Platform, os: Os): PlaceOption | undefined {
	if (platform === "ios" && os !== "macos") return undefined;
	const android = os === "windows" ? "An emulator in WSL. Needs the Android SDK there." : "An emulator. Free.";
	return {
		id: "local",
		place: { kind: "local" },
		title: HERE[os],
		detail: platform === "ios" ? "A simulator. Needs Xcode. Free." : android,
	};
}

function cloudOption(platform: Platform, doc: PlacesDoc): PlaceOption {
	const off = doc.runnersUnavailable ? { disabled: doc.runnersUnavailable } : {};
	if (platform === "ios") {
		return {
			id: "warden-mac",
			place: { kind: "warden-mac" },
			title: "Warden Mac",
			detail: `A Mac in the cloud, ${billed(doc.macRate)} while it runs. Can take a few minutes to start.`,
			billed: true,
			...off,
		};
	}
	return {
		id: "hosted",
		place: { kind: "hosted" },
		title: "Hosted emulator",
		detail: `In the cloud, ${billed(doc.hostedRate)} until you shut it down.`,
		billed: true,
		...off,
	};
}

function runnerOptions(platform: Platform, doc: PlacesDoc): PlaceOption[] {
	const named = doc.runners.map(({ name, unusable }): PlaceOption => {
		const why = unusable[platform];
		return {
			id: `runner:${name}`,
			place: { kind: "runner", name },
			title: name,
			detail: why ?? "Self-hosted runner.",
			...(why ? { disabled: why } : {}),
		};
	});
	if (named.filter((r) => r.disabled === undefined).length < 2) return named;
	const fallback = platform === "ios" ? ` If none is free, this starts a Warden Mac (${billed(doc.macRate)}).` : "";
	const any: PlaceOption = {
		id: "any-runner",
		place: { kind: "any-runner" },
		title: "Any free runner",
		detail: `The least busy one.${fallback}`,
		...(platform === "ios" ? { billed: true as const } : {}),
	};
	return [any, ...named];
}

/** What the New session dialog offers for `platform` on this OS. */
export function placesFor(platform: Platform, os: Os, doc: PlacesDoc): Places {
	const local = localOption(platform, os);
	return {
		...(local ? { local } : {}),
		runners: runnerOptions(platform, doc),
		cloud: [cloudOption(platform, doc)],
		...(doc.runnersUnavailable ? { runnersUnavailable: doc.runnersUnavailable } : {}),
	};
}

/** What the dialog starts on: the first that can be picked and is free. */
export function firstUsable(options: readonly PlaceOption[]): PlaceOption | undefined {
	return options.find((o) => o.disabled === undefined && !o.billed);
}
