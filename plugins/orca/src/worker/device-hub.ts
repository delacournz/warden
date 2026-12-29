import type { Exec } from "../exec";
import type { TabInput } from "../protocol";
import type { AgentLease } from "./leases";

/** Xcode 27's Device Hub sets this in every booted simulator; while it is 1 the simulator drops Orca's taps and keys. */
const INPUT_KEY = "com.apple.coredevice.dtuhidd.active";

/** Whether Orca's taps reach the device: the same read-only check Orca makes. Undefined when the simulator gave no answer. */
export async function readTabInput(
	deps: { exec: Exec; env: Record<string, string | undefined> },
	{ platform, deviceId }: Pick<AgentLease, "platform" | "deviceId">
): Promise<TabInput | undefined> {
	if (platform !== "ios") return "ready";
	const argv = ["xcrun", "simctl", "spawn", deviceId, "notifyutil", "-g", INPUT_KEY];
	const { code, stdout } = await deps.exec(argv, { env: deps.env, timeoutMs: 5_000 });
	if (code !== 0) return undefined;
	return stdout.trim() === `${INPUT_KEY} 1` ? "device-hub" : "ready";
}
