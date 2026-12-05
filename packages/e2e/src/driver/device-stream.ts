import type { DriverResult, Platform } from "./driver.types";
import { driverError } from "./errors";
import type { StreamService } from "./remote/remote-server";

/**
 * A running live stream of one device, whichever platform makes it: the unix socket the `warden-stream` publisher
 * reads access units from (`u32 length, u8 flags, u64 pts_us`, Annex-B), plus the keyframe and stop it needs.
 */
export type DeviceStream = {
	platform: Platform;
	/** the socket `stream.start` answered */
	auSocket: string;
	/** `stream.start`'s whole reply (`width`, `height`, `fps`, `bitrate`, …) */
	reply: Record<string, unknown>;
	keyframe(): DriverResult<unknown>;
	stats(): DriverResult<unknown>;
	/** `stream.stop`, once; later calls do nothing */
	stop(): Promise<void>;
};

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** `stream.start` on `service` (iOS `iosStreamService`, Android `androidStreamService`) → a `DeviceStream`. */
export async function openDeviceStream(
	platform: Platform,
	service: StreamService,
	params: Record<string, unknown>
): DriverResult<DeviceStream> {
	const started = await service.start(params);
	if (!started.success) return started;
	let stopped = false;
	const stop = async () => {
		if (stopped) return;
		stopped = true;
		await service.stop().catch(() => undefined);
	};
	const reply = started.data;
	if (!isRecord(reply) || typeof reply.path !== "string" || reply.path.length === 0) {
		await stop();
		return {
			success: false,
			error: driverError("E_INTERNAL", "stream.start answered without a socket path", { detail: { reply } }),
		};
	}
	return {
		success: true,
		data: {
			platform,
			auSocket: reply.path,
			reply,
			keyframe: () => service.keyframe(),
			stats: () => service.stats(),
			stop,
		},
	};
}
