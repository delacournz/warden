import { type Point, zoomDirection } from "./geometry";
import type { FingerTouch, PinchGesture, TouchGesture } from "./input-frame";

/** Where a press goes: frames for a live device (`frame-actions.ts`), or a host's own device calls. */
export type TouchActions = {
	touchDown: (point: Point) => void;
	touchMove: (point: Point) => void;
	touchUp: (release: Point & { durationMs: number; gesture: TouchGesture }) => void;
};

export type MultiTouchActions = {
	multiTouchDown: (press: { touches: FingerTouch[] }) => void;
	multiTouchMove: (press: { touches: FingerTouch[] }) => void;
	multiTouchUp: (release: { touches: FingerTouch[]; gesture: PinchGesture }) => void;
};

export const MOVE_THROTTLE_MS = 8;
export const DRAG_DISTANCE_PX = 12;
export const LONG_PRESS_MS = 500;

/** Drag at 12 CSS px of travel or more, else a hold of 500 ms or more is a long press, else a tap. */
export function classifyRelease(input: { travelPx: number; durationMs: number }): TouchGesture {
	if (input.travelPx >= DRAG_DISTANCE_PX) return "drag";
	return input.durationMs >= LONG_PRESS_MS ? "long_press" : "tap";
}

export type TouchSession = {
	down: (device: Point, client: Point, t: number) => void;
	move: (device: Point, client: Point, t: number) => void;
	up: (device: Point, client: Point, t: number) => TouchGesture | null;
	/** End a press nobody will release here (input went off mid-press), where the finger last was. */
	lift: (t: number) => void;
};

/**
 * One single-finger press. Sends touchDown, throttled touchMove (visuals are not throttled, only
 * the device calls), one final touchMove at the release position, then touchUp with the gesture.
 * Travel is the farthest the pointer got from the press, so a drag that returns is still a drag.
 */
export function createTouchSession(actions: TouchActions): TouchSession {
	let start: { client: Point; t: number } | null = null;
	let last: { device: Point; client: Point } | null = null;
	let lastSent = Number.NEGATIVE_INFINITY;
	let travel = 0;

	const session: TouchSession = {
		down(device, client, t) {
			start = { client, t };
			last = { device, client };
			lastSent = t;
			travel = 0;
			actions.touchDown(device);
		},
		move(device, client, t) {
			if (!start) return;
			last = { device, client };
			travel = Math.max(travel, Math.hypot(client.x - start.client.x, client.y - start.client.y));
			if (t - lastSent < MOVE_THROTTLE_MS) return;
			lastSent = t;
			actions.touchMove(device);
		},
		up(device, client, t) {
			if (!start) return null;
			travel = Math.max(travel, Math.hypot(client.x - start.client.x, client.y - start.client.y));
			const durationMs = Math.max(0, Math.round(t - start.t));
			const gesture = classifyRelease({ travelPx: travel, durationMs });
			start = null;
			actions.touchMove(device);
			actions.touchUp({ x: device.x, y: device.y, durationMs, gesture });
			return gesture;
		},
		lift(t) {
			if (last) session.up(last.device, last.client, t);
		},
	};
	return session;
}

export type MultiTouchSession = {
	down: (touches: FingerTouch[], centreDistance: number, t: number) => void;
	move: (touches: FingerTouch[], centreDistance: number, t: number) => void;
	up: (touches: FingerTouch[], centreDistance: number) => PinchGesture | null;
	/** As the single-finger session's `lift`, for both fingers. */
	lift: () => void;
};

/** The Alt two-finger press: throttled moves, and on release zoom_in or zoom_out by centre distance. */
export function createMultiTouchSession(actions: MultiTouchActions): MultiTouchSession {
	let startDistance: number | null = null;
	let last: { touches: FingerTouch[]; centreDistance: number } | null = null;
	let lastSent = Number.NEGATIVE_INFINITY;

	const session: MultiTouchSession = {
		down(touches, centreDistance, t) {
			startDistance = centreDistance;
			last = { touches, centreDistance };
			lastSent = t;
			actions.multiTouchDown({ touches });
		},
		move(touches, centreDistance, t) {
			if (startDistance === null) return;
			last = { touches, centreDistance };
			if (t - lastSent < MOVE_THROTTLE_MS) return;
			lastSent = t;
			actions.multiTouchMove({ touches });
		},
		up(touches, centreDistance) {
			if (startDistance === null) return null;
			const gesture = zoomDirection(startDistance, centreDistance);
			startDistance = null;
			actions.multiTouchUp({ touches, gesture });
			return gesture;
		},
		lift() {
			if (last) session.up(last.touches, last.centreDistance);
		},
	};
	return session;
}
