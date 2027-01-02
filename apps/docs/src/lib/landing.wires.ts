/** A laid-out box in stage coordinates (px from the stage's top-left). */
export type Box = { left: number; right: number; top: number; bottom: number };

/**
 * The lease flow's wire from the database to a leased phone, as an SVG path. `x`,`y` is where it leaves the database,
 * `px`,`top` the top centre of the phone. With nothing in the way it is one elbow. When `around` (this Mac) sits between
 * them, as it does when the host Mac stacks under it on a narrow screen, the wire drops into the gutter on the phone's
 * side, runs past the box and comes in just above the phone.
 */
export function outWire({
	x,
	y,
	px,
	top,
	stage,
	around,
}: {
	x: number;
	y: number;
	px: number;
	top: number;
	stage: number;
	around?: Box;
}): string {
	if (!around || around.bottom > top) return `M${x} ${y} V${(y + top) / 2} H${px} V${top}`;
	const gutter = px < stage / 2 ? around.left / 2 : (around.right + stage) / 2;
	return `M${x} ${y} V${(y + around.top) / 2} H${gutter} V${top - 5} H${px} V${top}`;
}
