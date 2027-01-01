import type { DisplayOrientation } from "../geometry";

/** Which way the page shows the phone, and which way the iPhone app in front draws itself. */
export type Turn = {
	readonly orientation: DisplayOrientation;
	/** undefined until the server says */
	readonly drawn: DisplayOrientation | undefined;
	/** a new stream: its phone may be turned already */
	restart(): void;
	/** the server's look at the app in front */
	read(way: DisplayOrientation): void;
	/** the user pressed Rotate; returns what to ask the device for */
	press(): DisplayOrientation;
};

/**
 * The page follows the app: a stream that starts turned, and any later change of `drawn` (an agent, or the app itself,
 * turned it). The same answer again changes nothing, so a portrait-only app stays turned once the user turned the phone.
 */
export function createTurn(): Turn {
	let orientation: DisplayOrientation = "portrait";
	let drawn: DisplayOrientation | undefined;
	/** the first answer decides, unless the user pressed Rotate before it */
	let adopt = false;
	return {
		get orientation() {
			return orientation;
		},
		get drawn() {
			return drawn;
		},
		restart() {
			drawn = undefined;
			adopt = true;
		},
		read(way) {
			const changed = drawn !== undefined && way !== drawn;
			if (changed || (adopt && way === "landscape")) orientation = way;
			drawn = way;
			adopt = false;
		},
		press() {
			orientation = orientation === "portrait" ? "landscape" : "portrait";
			adopt = false;
			return orientation;
		},
	};
}
