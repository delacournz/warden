import { type RefObject, useEffect } from "react";
import type { DisplayOrientation } from "../../interaction/geometry.ts";
import { placePicture } from "./native-view.api.ts";

/**
 * Keep the app's picture under the screen box (`pictureRef`'s parent) while `showing`, through resizes and rotations.
 * The box can move without changing size (the window grew on the other axis), so the page's size is watched too.
 */
export function useNativePlace(
	pictureRef: RefObject<HTMLElement | null>,
	showing: boolean,
	orientation: DisplayOrientation
) {
	useEffect(() => {
		const box = pictureRef.current?.parentElement;
		if (!showing || !box) return;
		const place = () => {
			const { x, y, width, height } = box.getBoundingClientRect();
			placePicture({ x, y, width, height, turned: orientation === "landscape" }).catch(() => undefined);
		};
		const observer = new ResizeObserver(place);
		observer.observe(box);
		observer.observe(document.documentElement);
		return () => {
			observer.disconnect();
			placePicture(null).catch(() => undefined);
		};
	}, [pictureRef, showing, orientation]);
}
