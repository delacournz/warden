import { createFrameActions } from "../frame-actions";
import {
	type DisplayOrientation,
	type LandscapeTouchSpace,
	type Point,
	type Rect,
	type Size,
	toInteractionPoint,
} from "../geometry";
import type { InputFrame } from "../input-frame";
import { createTouchSession } from "../touch-session";

/** Where the picture is on the page, and what its points mean on the device. */
export type Placement = {
	/** the box the picture is fitted into, in client px */
	box: Rect;
	/** the picture's own pixels */
	picture: Size;
	/** device points */
	device: Size;
	orientation: DisplayOrientation;
	space?: LandscapeTouchSpace;
};

/** What the page knows about the picture it shows. */
export type Shown = {
	box: Rect;
	picture: Size;
	/** device points, upright */
	device: Size;
	platform: "ios" | "android";
	/** the page turned a picture that came upright */
	turned: boolean;
	/** which way the app in front draws itself, when known */
	drawn?: DisplayOrientation;
};

const wide = ({ width, height }: Size) => width > height;

/**
 * The device's touch space for what is shown. Android takes the upright phone's points whichever way it is held. iOS
 * takes the points of the app in front: sideways for one that turned with the phone, upright for one that did not. A
 * still of a turned screen comes sideways already, so it is not turned here but means the same.
 */
export function placementOf({ box, picture, device, platform, turned, drawn }: Shown): Placement {
	const sideways = wide(picture) && !wide(device);
	if (!turned && !sideways) return { box, picture, device, orientation: "portrait" };
	const upright = sideways ? { width: picture.height, height: picture.width } : picture;
	const follows = platform === "ios" && (sideways || drawn === "landscape");
	return { box, picture: upright, device, orientation: "landscape", space: follows ? "rotated" : "native" };
}

export type Touch = {
	/** whether the press landed on the picture */
	down(pointer: number, x: number, y: number): boolean;
	move(pointer: number, x: number, y: number): void;
	up(pointer: number, x: number, y: number): void;
	/** the system took the pointer away */
	cancel(pointer: number): void;
};

/** One finger on the picture, from pointer events in client px. */
export function createTouch(options: {
	place: () => Placement | undefined;
	send: (frame: InputFrame) => void;
	now?: () => number;
}): Touch {
	const now = options.now ?? (() => performance.now());
	const session = createTouchSession(createFrameActions(options.send));
	let held: { pointer: number; client: Point } | undefined;

	const deviceAt = (x: number, y: number, clamp: boolean): Point | null => {
		const place = options.place();
		if (place === undefined) return null;
		const { box, picture, device, orientation, space } = place;
		return toInteractionPoint(x, y, box, picture, device, {
			clamp,
			orientation,
			...(space === undefined ? {} : { space }),
		});
	};

	const up = (pointer: number, x: number, y: number) => {
		if (held?.pointer !== pointer) return;
		held = undefined;
		const point = deviceAt(x, y, true);
		if (point !== null) session.up(point, { x, y }, now());
	};

	return {
		down(pointer, x, y) {
			if (held !== undefined) return false;
			const point = deviceAt(x, y, false);
			if (point === null) return false;
			held = { pointer, client: { x, y } };
			session.down(point, { x, y }, now());
			return true;
		},
		move(pointer, x, y) {
			if (held?.pointer !== pointer) return;
			held.client = { x, y };
			const point = deviceAt(x, y, true);
			if (point !== null) session.move(point, { x, y }, now());
		},
		up,
		cancel(pointer) {
			if (held?.pointer === pointer) up(pointer, held.client.x, held.client.y);
		},
	};
}
