import { connect } from "node:net";
import { z } from "zod";
import type { Exec } from "../exec";
import type { AgentLease } from "./leases";

export type RunningDevices = {
	/** Ids of the devices asked about that are not running. */
	down: ReadonlySet<string>;
	/** Names of this Mac's simulators by udid. */
	names: ReadonlyMap<string, string>;
};
export type LocalDevice = Pick<AgentLease, "platform" | "deviceId">;

/** The id warden gives a device it is still creating. */
export const isPlaceholder = (deviceId: string) => deviceId.startsWith("pending:");

const simsSchema = z.object({
	devices: z.record(z.string(), z.array(z.object({ udid: z.string(), name: z.string(), state: z.string() }))),
});

function parseSims(stdout: string) {
	try {
		const parsed = simsSchema.safeParse(JSON.parse(stdout));
		return parsed.success ? Object.values(parsed.data.devices).flat() : undefined;
	} catch {
		return undefined;
	}
}

const consolePort = ({ platform, deviceId }: LocalDevice) =>
	platform === "android" ? Number(/^emulator-(\d+)$/.exec(deviceId)?.[1] ?? 0) : 0;

/** Whether nothing listens on a local port. No answer in time is not a refusal. */
export const portRefused = (port: number): Promise<boolean> =>
	new Promise((resolve) => {
		const socket = connect({ host: "127.0.0.1", port, timeout: 1_000 });
		const settle = (refused: boolean) => {
			socket.destroy();
			resolve(refused);
		};
		socket.on("connect", () => settle(false));
		socket.on("timeout", () => settle(false));
		socket.on("error", (error) => settle("code" in error && error.code === "ECONNREFUSED"));
	});

/**
 * Which devices are not running: a lease outlives a simulator that was shut down or an emulator that crashed. warden's
 * own device list takes seconds, so this asks simctl, and the port an emulator's name gives. Unknown counts as running.
 */
export async function readRunning(
	deps: { exec: Exec; env: Record<string, string | undefined>; refused: (port: number) => Promise<boolean> },
	devices: readonly LocalDevice[]
): Promise<RunningDevices> {
	const down = new Set(devices.map((device) => device.deviceId).filter(isPlaceholder));
	const names = new Map<string, string>();
	const simulators = async () => {
		if (!devices.some((device) => device.platform === "ios")) return;
		const argv = ["xcrun", "simctl", "list", "devices", "-j"];
		const { code, stdout } = await deps.exec(argv, { env: deps.env, timeoutMs: 5_000 });
		const sims = code === 0 ? parseSims(stdout) : undefined;
		if (!sims) return;
		for (const { udid, name } of sims) names.set(udid, name);
		const booted = new Set(sims.filter((sim) => sim.state === "Booted").map((sim) => sim.udid));
		for (const { platform, deviceId } of devices) if (platform === "ios" && !booted.has(deviceId)) down.add(deviceId);
	};
	const emulators = devices.map(async (device) => {
		const port = consolePort(device);
		if (port > 0 && (await deps.refused(port))) down.add(device.deviceId);
	});
	await Promise.all([simulators(), ...emulators]);
	return { down, names };
}
