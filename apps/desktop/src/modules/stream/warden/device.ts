import type { InputFrame } from "../../../core/api/device.api.ts";
import type { DeviceApi, SwipeDirection } from "../../interaction/device-actions.ts";

/** How far a request-path swipe travels, in device points. */
const SWIPE_POINTS = 200;

const SWIPE: Record<SwipeDirection, { dx: number; dy: number }> = {
	up: { dx: 0, dy: -SWIPE_POINTS },
	down: { dx: 0, dy: SWIPE_POINTS },
	left: { dx: -SWIPE_POINTS, dy: 0 },
	right: { dx: SWIPE_POINTS, dy: 0 },
};

/**
 * A `warden` window's request transport. There is no API behind it: every action is input frames on the publisher's
 * data channels (`send` rejects with `NO_INPUT` until they open), and a screenshot is the window's own grab of the
 * picture. A gesture becomes its down / move / up frames.
 */
export function createWardenDevice(deps: {
	send: (frame: InputFrame) => Promise<void>;
	screenshot: () => Promise<unknown>;
}): DeviceApi {
	const { send } = deps;
	const stroke = async (from: { x: number; y: number }, to: { x: number; y: number }) => {
		await send({ type: "touch", phase: "down", x: from.x, y: from.y });
		await send({ type: "touch", phase: "move", x: to.x, y: to.y });
		await send({ type: "touch", phase: "up", x: to.x, y: to.y, gesture: "drag" });
	};
	const tap = async (x: number, y: number) => {
		await send({ type: "touch", phase: "down", x, y });
		await send({ type: "touch", phase: "up", x, y, gesture: "tap" });
	};
	return {
		tap,
		doubleTap: async (x, y) => {
			await tap(x, y);
			await tap(x, y);
		},
		longPress: async (x, y, durationMs = 600) => {
			await send({ type: "touch", phase: "down", x, y });
			await new Promise((r) => setTimeout(r, durationMs));
			await send({ type: "touch", phase: "up", x, y, durationMs, gesture: "long_press" });
		},
		swipe: ({ x, y, direction }) => stroke({ x, y }, { x: x + SWIPE[direction].dx, y: y + SWIPE[direction].dy }),
		drag: ({ fromX, fromY, toX, toY }) => stroke({ x: fromX, y: fromY }, { x: toX, y: toY }),
		pinch: () => Promise.reject(new Error("pinch needs the live stream: wait for it to connect")),
		key: (key) => send({ type: "key", key }),
		goHome: () => send({ type: "goHome" }),
		shake: () => send({ type: "shake" }),
		setLocation: (latitude, longitude) => send({ type: "location", latitude, longitude }),
		input: (text, clearFirst) => send({ type: "input", text, ...(clearFirst ? { clearFirst } : {}) }),
		openUrl: (url) => send({ type: "openUrl", url }),
		screenshot: deps.screenshot,
	};
}
