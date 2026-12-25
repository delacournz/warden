import type { BatchPreset } from "@delacour/warden-core/batch/preset";
import type { Platform } from "@delacour/warden-core/types";
import type { ClaimFlagValues, PhysicalOptionValues } from "../claim-flags";
import type { AppFlagValues } from "../lease-session";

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

/** The first flag or preset setting a host run can't honour, as the error to print. `--port` is judged apart. */
export function hostFlagRefusal(input: HostFlagInput): string | undefined {
	const found = REFUSALS.find((r) => r.on(input));
	return found ? `--host does not support ${found.what}` : undefined;
}

export const HOST_NO_PORT =
	"--host does not support --port: the host's device can't reach a port on this machine (only warden dev --host forwards one, for Metro)";
