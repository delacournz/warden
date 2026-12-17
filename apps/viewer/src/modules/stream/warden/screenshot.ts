import { DeviceError } from "../../../core/api/device.api.ts";

/** One `__device-stream` reply to a `screenshot` frame: a numbered base64 piece of the PNG, or why there is none. */
export type ScreenshotChunk =
	| { t: "screenshot"; id: string; seq: number; last: boolean; data: string }
	| { t: "screenshot"; id: string; error: string };

const pad = (n: number) => String(n).padStart(2, "0");

/**
 * The save panel's suggested file name: the device's name (the title before ` · `, kept to file-safe characters) and
 * the local time to the second, so a second save doesn't overwrite the first.
 */
export function screenshotName(title: string, at: Date): string {
	const device =
		(title.split(" · ")[0] ?? "")
			.trim()
			.replace(/[^A-Za-z0-9._-]+/g, "-")
			.replace(/^-+|-+$/g, "") || "screenshot";
	const day = `${at.getFullYear()}${pad(at.getMonth() + 1)}${pad(at.getDate())}`;
	const time = `${pad(at.getHours())}${pad(at.getMinutes())}${pad(at.getSeconds())}`;
	return `${device}-${day}-${time}.png`;
}

function decodeBase64(data: string): Uint8Array {
	const binary = atob(data);
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
	return bytes;
}

type Pending = {
	parts: string[];
	resolve: (png: Uint8Array) => void;
	reject: (error: DeviceError) => void;
	timer: ReturnType<typeof setTimeout>;
};

type RequestsDeps = {
	/** send the `{"type":"screenshot","id"}` frame; throws when the input channel isn't open */
	send: (id: string) => Promise<void>;
	timeoutMs?: number;
	setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
	clearTimer?: (timer: ReturnType<typeof setTimeout>) => void;
};

export type ScreenshotRequests = {
	/** the device's screen at native resolution, as PNG bytes */
	request(): Promise<Uint8Array>;
	/** a `screenshot` line from the stream; one for no pending request is ignored */
	accept(chunk: ScreenshotChunk): void;
	/** fail every pending request (the window's stream ended) */
	cancel(): void;
};

/**
 * Native-resolution screenshots over the stream: `request` sends a frame with a fresh id, `accept` collects that id's
 * pieces in order and resolves on the last one. An `error` reply, a piece out of order or no answer in `timeoutMs`
 * (default 15 s) rejects with a `DeviceError`.
 */
export function createScreenshotRequests(deps: RequestsDeps): ScreenshotRequests {
	const setTimer = deps.setTimer ?? setTimeout;
	const clearTimer = deps.clearTimer ?? clearTimeout;
	const pending = new Map<string, Pending>();
	let next = 0;
	const settle = (id: string) => {
		const entry = pending.get(id);
		if (entry) clearTimer(entry.timer);
		pending.delete(id);
		return entry;
	};
	return {
		request() {
			next += 1;
			const id = `s${next}`;
			return new Promise<Uint8Array>((resolve, reject) => {
				const timer = setTimer(
					() => settle(id)?.reject(new DeviceError("SCREENSHOT", "the device didn't send a screenshot in time")),
					deps.timeoutMs ?? 15_000
				);
				pending.set(id, { parts: [], resolve, reject, timer });
				deps.send(id).catch((e: unknown) => {
					settle(id)?.reject(
						e instanceof DeviceError ? e : new DeviceError("NO_INPUT", e instanceof Error ? e.message : String(e))
					);
				});
			});
		},
		accept(chunk) {
			const entry = pending.get(chunk.id);
			if (!entry) return;
			if ("error" in chunk) return settle(chunk.id)?.reject(new DeviceError("SCREENSHOT", chunk.error));
			if (chunk.seq !== entry.parts.length) {
				return settle(chunk.id)?.reject(new DeviceError("SCREENSHOT", "the screenshot arrived out of order"));
			}
			entry.parts.push(chunk.data);
			if (!chunk.last) return;
			settle(chunk.id);
			try {
				entry.resolve(decodeBase64(entry.parts.join("")));
			} catch {
				entry.reject(new DeviceError("SCREENSHOT", "the screenshot was not valid base64"));
			}
		},
		cancel() {
			for (const id of [...pending.keys()]) settle(id)?.reject(new DeviceError("SCREENSHOT", "the stream ended"));
		},
	};
}
