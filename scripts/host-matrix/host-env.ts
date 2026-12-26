/**
 * `$WARDEN_HOME/host-matrix-env.json`: what the host-side wrapper restores for a served command, and what `host attach`
 * must have handed it by itself. Names only from these two lists.
 */

export const HOST_ENV_FILE = "host-matrix-env.json";
export const HOST_ENV_MARKER = "WARDEN_HOST_MATRIX_ENV";

/** The matrix's own settings, which `host attach` does not carry into a sshd session. */
const HOST_ENV_KEYS = [
	"WARDEN_CAPACITY_HEADROOM_GB",
	"WARDEN_AUTO_GC",
	"WARDEN_GOLDEN",
	"WARDEN_TELEMETRY_DISABLED",
	"DO_NOT_TRACK",
] as const;

/**
 * The tool env `host attach` bakes into its forced command. Never restored here, and listed apart from the CLI's
 * `TOOL_ENV` so that a change there cannot quietly change what the matrix expects.
 */
const TOOL_ENV_KEYS = ["PATH", "DEVELOPER_DIR", "ANDROID_HOME", "ANDROID_SDK_ROOT", "JAVA_HOME"] as const;

export type HostEnvFile = { restore: Record<string, string>; expect: Record<string, string> };

function pick(env: unknown, keys: readonly string[]): Record<string, string> {
	if (typeof env !== "object" || env === null) return {};
	return Object.fromEntries(
		keys.flatMap((key) => {
			const value: unknown = Reflect.get(env, key);
			return typeof value === "string" ? [[key, value]] : [];
		})
	);
}

export const pickHostEnv = (env: unknown): Record<string, string> => pick(env, HOST_ENV_KEYS);

export const pickToolEnv = (env: unknown): Record<string, string> =>
	Object.fromEntries(Object.entries(pick(env, TOOL_ENV_KEYS)).filter(([, value]) => value !== ""));

export const hostEnvFile = (env: unknown): HostEnvFile => ({ restore: pickHostEnv(env), expect: pickToolEnv(env) });

/** The tool variables of the attaching shell that a served command's `env` does not have. */
export function missingToolEnv(file: unknown, env: Readonly<Record<string, string | undefined>>): string[] {
	const expected = typeof file === "object" && file !== null ? Reflect.get(file, "expect") : undefined;
	return Object.entries(pickToolEnv(expected)).flatMap(([key, value]) => (env[key] === value ? [] : [key]));
}
