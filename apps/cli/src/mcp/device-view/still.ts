import type { DisplayOrientation } from "@delacour/warden-embed/geometry";
import { err, ok, type Result } from "@delacour/warden-types/result";
import type { UiDevice } from "../../agent-ui/device";
import type { CommandContext } from "../../context";
import type { DeviceViewDeps } from "./service";

/** Plenty for a chat, and a photo at a phone's full size could pass the limit of one reply. */
const IOS_SCALE = 0.5;

type OpenDriver = typeof import("../../stream/open-device").openLeasedDriver;

/** Only its shape is read. */
const SHAPE_SCALE = 0.05;

async function pngOf(openDriver: OpenDriver, ctx: CommandContext, device: UiDevice, opts: { scale?: number }) {
	const opened = await openDriver(ctx, device);
	if (!opened.success) return opened;
	try {
		const shot = await opened.data.screenshot(opts);
		if (!shot.success) return err(shot.error.message);
		const { png } = shot.data;
		return png === undefined || png.length === 0 ? err("the device gave no screenshot") : ok(png);
	} finally {
		await opened.data.close();
	}
}

/** One PNG of the leased device's screen, kept in memory: the fallback of a view that cannot decode video. */
export function takeStillWith(openDriver: OpenDriver): DeviceViewDeps["takeStill"] {
	return (ctx, device) => pngOf(openDriver, ctx, device, device.platform === "ios" ? { scale: IOS_SCALE } : {});
}

/** Width and height of a PNG: the first fields of its first chunk. */
function pngSize(png: Uint8Array): { width: number; height: number } | undefined {
	if (png.length < 24) return undefined;
	const view = new DataView(png.buffer, png.byteOffset);
	return { width: view.getUint32(16), height: view.getUint32(20) };
}

/** Which way an iPhone simulator's app in front draws itself. Its screenshot turns with the app, its video does not. */
export function readDrawnWith(openDriver: OpenDriver): DeviceViewDeps["readDrawn"] {
	return async (ctx, device): Promise<Result<DisplayOrientation, string>> => {
		const png = await pngOf(openDriver, ctx, device, { scale: SHAPE_SCALE });
		if (!png.success) return png;
		const size = pngSize(png.data);
		if (size === undefined) return err("the screenshot is not a PNG");
		return ok(size.width > size.height ? "landscape" : "portrait");
	};
}
