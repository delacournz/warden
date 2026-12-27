import { createFrameActions } from "../frame-actions";
import { type DisplayOrientation, type Point, type Rect, type Size, toInteractionPoint } from "../geometry";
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
};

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
		const { box, picture, device, orientation } = place;
		return toInteractionPoint(x, y, box, picture, device, { clamp, orientation });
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
