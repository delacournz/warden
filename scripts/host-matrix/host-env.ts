/** The env the host's warden needs that a sshd session does not carry. Names only from this list. */

export const HOST_ENV_FILE = "host-matrix-env.json";
export const HOST_ENV_MARKER = "WARDEN_HOST_MATRIX_ENV";

// PATH, DEVELOPER_DIR, ANDROID_HOME, ANDROID_SDK_ROOT and JAVA_HOME can go once `host attach` bakes its tool env (#379)
const HOST_ENV_KEYS = [
	"PATH",
	"DEVELOPER_DIR",
	"ANDROID_HOME",
	"ANDROID_SDK_ROOT",
	"JAVA_HOME",
	"WARDEN_CAPACITY_HEADROOM_GB",
	"WARDEN_AUTO_GC",
	"WARDEN_GOLDEN",
	"WARDEN_TELEMETRY_DISABLED",
	"DO_NOT_TRACK",
] as const;

export function pickHostEnv(env: unknown): Record<string, string> {
	if (typeof env !== "object" || env === null) return {};
	return Object.fromEntries(
		HOST_ENV_KEYS.flatMap((key) => {
			const value: unknown = Reflect.get(env, key);
			return typeof value === "string" ? [[key, value]] : [];
		})
	);
}
