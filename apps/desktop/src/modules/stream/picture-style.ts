import type { DisplayOrientation } from "@delacour/warden-embed/geometry";
import type { CSSProperties } from "react";

/** The screen area around the screen box: a size container, so `screenBoxStyle` can fit the box inside it. */
export const SCREEN_AREA_STYLE: CSSProperties = { containerType: "size" };

/**
 * The screen box's size inside the screen area: the largest box with the device's displayed `aspect` (width / height),
 * centred by the area. Whatever size the window ends up at (a resize the aspect lock never saw, maximise, a snap
 * layout), the picture fills its box and the spare room is the window's own background, never black bars. Before the
 * first frame (no aspect yet) the box fills the area.
 */
export function screenBoxStyle(aspect: number | undefined): CSSProperties {
	if (aspect === undefined || !Number.isFinite(aspect) || aspect <= 0) return { width: "100%", height: "100%" };
	const a = Number(aspect.toFixed(6));
	return { width: `min(100cqw, calc(100cqh * ${a}))`, height: `min(100cqh, calc(100cqw / ${a}))` };
}

/** Container style that makes `cqw`/`cqh` in `pictureStyle` resolve against the screen box. */
export const PICTURE_CONTAINER_STYLE: CSSProperties = { containerType: "size" };

/**
 * Inline style for the `<video>`/`<canvas>`. A source may keep the frame portrait when the device
 * rotates, with the landscape UI turned clockwise inside it. Landscape therefore lays the element
 * out swapped (the screen box's height as its width) and turns it -90° so the UI is upright, then
 * `object-fit: contain` letterboxes it inside the box as usual.
 */
export function pictureStyle(orientation: DisplayOrientation): CSSProperties | undefined {
	if (orientation === "portrait") return undefined;
	return {
		position: "absolute",
		left: "50%",
		top: "50%",
		width: "100cqh",
		height: "100cqw",
		transform: "translate(-50%, -50%) rotate(-90deg)",
	};
}
