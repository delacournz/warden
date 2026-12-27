import { err, ok, type Result } from "@delacour/warden-types/result";
import type { UiDevice } from "../../agent-ui/device";
import type { CommandContext } from "../../context";
import type { DeviceViewDeps } from "./service";

type OpenDriver = typeof import("../../stream/open-device").openLeasedDriver;

/** One PNG of the leased device's screen, kept in memory: the fallback of a view that cannot decode video. */
export function takeStillWith(openDriver: OpenDriver): DeviceViewDeps["takeStill"] {
	return async (ctx: CommandContext, device: UiDevice): Promise<Result<Uint8Array, string>> => {
		const opened = await openDriver(ctx, device);
		if (!opened.success) return opened;
		try {
			const shot = await opened.data.screenshot();
			if (!shot.success) return err(shot.error.message);
			const { png } = shot.data;
			return png === undefined || png.length === 0 ? err("the device gave no screenshot") : ok(png);
		} finally {
			await opened.data.close();
		}
	};
}
