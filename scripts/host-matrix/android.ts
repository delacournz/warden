/** What the Android leg needs on the runner: an SDK with `adb` and `emulator`, and an AVD to boot. */
import { join } from "node:path";

type Env = Readonly<Record<string, string | undefined>>;

export type AndroidSdk = { adb: string; emulator: string };

/** The SDK the variables name, else the platform's default one (as the CLI resolves it). */
export function androidSdk(env: Env): AndroidSdk | undefined {
	const root =
		env.ANDROID_HOME || env.ANDROID_SDK_ROOT || (env.HOME ? join(env.HOME, "Library", "Android", "sdk") : undefined);
	if (root === undefined) return undefined;
	return { adb: join(root, "platform-tools", "adb"), emulator: join(root, "emulator", "emulator") };
}

/** AVD names in `emulator -list-avds` output, without the emulator's own log lines. */
export const avdNames = (output: string): string[] =>
	output
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line !== "" && !/^(INFO|WARNING|ERROR)\s*\|/.test(line));

/** The variables that would send the laptop's `adb` past the logging shim on its PATH. */
export const SDK_VARIABLES = ["ANDROID_HOME", "ANDROID_SDK_ROOT"] as const;
