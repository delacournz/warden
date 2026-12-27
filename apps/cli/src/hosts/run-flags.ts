import type { BatchPreset } from "@delacour/warden-core/batch/preset";
import { DEFAULT_E2E_KIND } from "@delacour/warden-core/builds/kinds";
import { isCi } from "@delacour/warden-core/owner";
import type { Platform } from "@delacour/warden-core/types";
import type { ClaimFlagValues, PhysicalOptionValues } from "../claim-flags";
import type { AppFlagValues, LeaseArgs } from "../lease-session";

/**
 * What `warden run --host` / `warden batch --host` can't do. A host run claims and installs over the host's warden:
 * everything here runs simctl / adb / a server on this machine, or would be dropped without a word.
 */

/** Option values after a preset was folded in. */
export type HostRunOpts = ClaimFlagValues &
	AppFlagValues &
	PhysicalOptionValues & {
		port: string[];
		serve?: string;
		serveReady?: string;
		record?: string;
		keychainAcl?: boolean;
	};

export type HostFlagInput = {
	opts: HostRunOpts;
	platform: Platform;
	/** flags typed on the command line */
	passed: ReadonlySet<string>;
	preset?: BatchPreset | undefined;
};

type Refusal = { on: (i: HostFlagInput) => boolean; what: string };

const REFUSALS: readonly Refusal[] = [
	{ on: (i) => i.opts.physical === true, what: "--physical" },
	{ on: (i) => i.opts.physicalSerial !== undefined, what: "--serial" },
	{ on: (i) => i.opts.physicalUdid !== undefined, what: "--udid" },
	{ on: (i) => i.opts.adopt === true, what: "--adopt" },
	{ on: (i) => i.passed.has("headless") && i.opts.headless === true, what: "--headless" },
	{ on: (i) => i.passed.has("slim") && i.opts.slim === true, what: "--slim" },
	{ on: (i) => i.opts.biometrics === true || i.preset?.biometrics === true, what: "--biometrics" },
	{ on: (i) => i.opts.camera === true, what: "--camera" },
	{
		// the shim is an iOS simulator thing; the flag wins over the preset
		on: (i) => i.platform === "ios" && (i.opts.keychainAcl ?? i.preset?.keychainAcl) === true,
		what: "--keychain-acl (keychain ACL)",
	},
	{ on: (i) => i.preset?.reclaim !== undefined && i.preset.reclaim !== "none", what: "the preset's reclaim" },
	{ on: (i) => i.opts.serve !== undefined || i.opts.serveReady !== undefined, what: "--serve" },
	{ on: (i) => i.opts.record !== undefined, what: "--record" },
	{ on: (i) => i.opts.installMode !== undefined, what: "--install-mode" },
	{ on: (i) => i.opts.resetKeychain === true, what: "--reset-keychain" },
	{ on: (i) => i.opts.clean === true, what: "--clean" },
];

export const HOST_NO_DEV =
	"--host can't run a dev build (it needs Metro, which a host run has none of): use --kind simulator (the default) or release, or a --variant that embeds its JS";

/** A dev build asked for by flag or preset; `--variant` wins over the preset's `app.kind`, as `--kind` does. */
function wantsDevBuild({ opts, preset }: HostFlagInput): boolean {
	if (opts.variant === "dev") return true;
	const kind = opts.kind ?? (opts.variant === undefined ? preset?.kind : undefined);
	return kind === "dev";
}

/**
 * The build `--app` sends to a host. With neither a kind nor a variant it is the preset's `app.kind`, else the
 * `simulator` build as `e2e --host`: the project's own build is its dev build on a default project.
 */
export function hostApp(app: NonNullable<LeaseArgs["app"]>, preset: BatchPreset | undefined): LeaseArgs["app"] {
	if (app.kind !== undefined || app.variant !== undefined) return app;
	return { ...app, kind: preset?.kind ?? DEFAULT_E2E_KIND };
}

/** The first flag or preset setting a host run can't honour, as the error to print. `--port` is judged apart. */
export function hostFlagRefusal(input: HostFlagInput): string | undefined {
	if (wantsDevBuild(input)) return HOST_NO_DEV;
	const found = REFUSALS.find((r) => r.on(input));
	return found ? `--host does not support ${found.what}` : undefined;
}

/**
 * Does a host run that succeeded shut its devices down there? As `e2e --host`: yes, so none is left running where
 * nobody sees it, but not with `--no-shutdown` or under CI (the next job re-claims them warm).
 */
export function shutsHostDown(env: Record<string, string | undefined>, shutdown: boolean | undefined): boolean {
	return shutdown !== false && !isCi(env);
}

export const HOST_NO_PORT =
	"--host does not support --port: the host's device can't reach a port on this machine (only warden dev --host forwards one, for Metro)";
