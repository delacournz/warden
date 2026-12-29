import type { Driver, DriverError } from "@delacour/warden-e2e/driver/driver.types";
import type { StreamService } from "@delacour/warden-e2e/driver/remote/remote-server";
import { ok, type Result } from "@delacour/warden-types/result";
import type { UiDevice } from "../agent-ui/device";
import type { CommandContext } from "../context";

/**
 * The device's `stream.*` and whatever must be closed after it (the iOS helper client). `encoder` says who has it:
 * `device` = the one stream of the device's resident helper, which a later `stream.start` from any process replaces
 * (so whoever was replaced must not `stream.stop` it); `own` = this process's child, which only it can stop.
 */
export type OpenedStream = { service: StreamService; encoder?: "device" | "own"; close(): Promise<void> };

/** The leased device's driver, the one `warden ui` uses. */
export async function openLeasedDriver(ctx: CommandContext, device: UiDevice): Promise<Result<Driver, string>> {
	const { uiDriver } = await import("../agent-ui/ui-driver");
	const opened = await uiDriver(ctx, device);
	return opened.success ? ok(opened.data) : { success: false, error: opened.error.message };
}

/**
 * iOS: a second client on the device's resident `warden-simd` (the driver open started it), whose `stream.*` belongs
 * to the helper's device session. Android: the in-process stream service `__android-host` also serves.
 */
export async function openStreamService(
	ctx: CommandContext,
	device: UiDevice
): Promise<Result<OpenedStream, DriverError>> {
	if (device.platform === "android") {
		const { defaultOpenStream: androidStream } = await import("../commands/android-host");
		return ok({ service: androidStream(ctx, device.udid), encoder: "own", close: async () => undefined });
	}
	const { readState } = await import("../agent-ui/state");
	const { socketPathFor } = await import("../agent-ui/helper");
	const { connectSimd } = await import("@delacour/warden-e2e/driver/ios/simd-client");
	const { iosStreamService } = await import("@delacour/warden-e2e/driver/ios/stream/ios-stream");
	const socketPath = readState(ctx, device.udid).helper?.socket ?? socketPathFor(ctx, device.udid);
	const client = await connectSimd({ socketPath });
	if (!client.success) return client;
	return ok({ service: iosStreamService(client.data), encoder: "device", close: () => client.data.close() });
}
