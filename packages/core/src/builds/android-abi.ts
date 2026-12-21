import { err, ok, type Result } from "@delacour/warden-types/result";

/** The ABIs warden builds Android apps for: one per build (Gradle's `reactNativeArchitectures`), never four. */
export type AndroidAbi = "arm64-v8a" | "x86_64";

export const ANDROID_ABIS = ["arm64-v8a", "x86_64"] as const satisfies readonly AndroidAbi[];

/** Builds for this ABI instead of the machine's own (a host's emulator: `app ensure --lease`, `dev --host` set it). */
export const WARDEN_ANDROID_ABI_ENV = "WARDEN_ANDROID_ABI";

const isAbi = (value: string): value is AndroidAbi => (ANDROID_ABIS as readonly string[]).includes(value);

/** The emulator ABI of a machine: `arm64` (macOS `uname -m`, `process.arch`) and `aarch64` (Linux) are arm64, else x86_64. */
export function machineAbi(machine: string): AndroidAbi {
	return machine === "arm64" || machine === "aarch64" ? "arm64-v8a" : "x86_64";
}

/** The ABI a build targets: `override` (`WARDEN_ANDROID_ABI`) when set, else the machine's own; an unknown override is an error. */
export function androidAbi(machine: string, override: string | undefined): Result<AndroidAbi> {
	if (override === undefined || override === "") return ok(machineAbi(machine));
	if (isAbi(override)) return ok(override);
	return err(`${WARDEN_ANDROID_ABI_ENV} must be ${ANDROID_ABIS.join(" or ")}, got ${override}`);
}

/** The emulator ABI of a host from its `process.arch` (`warden version --json`'s `arch`); undefined when unknown. */
export function abiForArch(arch: string | undefined): AndroidAbi | undefined {
	if (arch === "arm64") return "arm64-v8a";
	if (arch === "x64") return "x86_64";
	return undefined;
}

/**
 * Cache-key salt of an Android build for another ABI than this machine's (`abi:<abi>`), so a host's build and a local one
 * never share an entry. Undefined for the machine's own ABI: those keys stay as they always were.
 */
export function androidAbiSalt(
	env: Record<string, string | undefined>,
	arch: string = process.arch
): Result<string | undefined> {
	const abi = androidAbi(arch, env[WARDEN_ANDROID_ABI_ENV]);
	if (!abi.success) return abi;
	return ok(abi.data === machineAbi(arch) ? undefined : `abi:${abi.data}`);
}

/** Shell twin of `androidAbi`'s refusal: fails the build command before Gradle runs on an unknown `WARDEN_ANDROID_ABI`. */
export const ANDROID_ABI_CHECK =
	`{ case "\${${WARDEN_ANDROID_ABI_ENV}:-}" in ""|${ANDROID_ABIS.join("|")}) ;; ` +
	`*) echo "${WARDEN_ANDROID_ABI_ENV} must be ${ANDROID_ABIS.join(" or ")}, got \${${WARDEN_ANDROID_ABI_ENV}}" >&2; false;; esac; }`;

/** Shell twin of `androidAbi`: `WARDEN_ANDROID_ABI`, else the machine's own from `uname -m` (arm64 / aarch64 → arm64-v8a). */
export const ANDROID_ABI_SHELL = `"\${${WARDEN_ANDROID_ABI_ENV}:-$(m="$(uname -m)"; { [ "$m" = arm64 ] || [ "$m" = aarch64 ]; } && echo arm64-v8a || echo x86_64)}"`;
