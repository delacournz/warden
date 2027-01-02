import { describe, expect, test } from "bun:test";
import { type Box, outWire } from "./landing.wires";

/** A 360-wide stage at 390px: "this Mac" spans 12..348, stacked over the host Mac. */
const STAGE = 360;
const LOCAL: Box = { left: 12, right: 348, top: 300, bottom: 430 };

/** Every point a path visits, corners included, from its M/V/H commands. */
function points(d: string): Array<{ x: number; y: number }> {
	const out: Array<{ x: number; y: number }> = [];
	let x = 0;
	let y = 0;
	for (const [, cmd, a, b] of d.matchAll(/([MVH])([\d.-]+)(?: ([\d.-]+))?/g)) {
		if (cmd === "M") {
			x = Number(a);
			y = Number(b);
		} else if (cmd === "V") y = Number(a);
		else x = Number(a);
		out.push({ x, y });
	}
	return out;
}

/** True when a horizontal or vertical segment between two points passes strictly inside the box. */
function crosses(d: string, box: Box): boolean {
	const pts = points(d);
	return pts.slice(1).some((p, i) => {
		const q = pts[i];
		if (!q) return false;
		const [x0, x1] = [Math.min(p.x, q.x), Math.max(p.x, q.x)];
		const [y0, y1] = [Math.min(p.y, q.y), Math.max(p.y, q.y)];
		return x1 > box.left && x0 < box.right && y1 > box.top && y0 < box.bottom;
	});
}

describe("lease flow wires", () => {
	test("a phone with nothing in the way gets a straight elbow from the database", () => {
		expect(outWire({ x: 100, y: 200, px: 150, top: 320, stage: STAGE })).toBe("M100 200 V260 H150 V320");
	});

	test("a host phone side by side with this Mac keeps the straight elbow", () => {
		const local: Box = { left: 12, right: 170, top: 300, bottom: 430 };
		expect(outWire({ x: 100, y: 200, px: 260, top: 330, stage: 640, around: local })).toBe("M100 200 V265 H260 V330");
	});

	test("a host phone stacked under this Mac goes round it, never through it", () => {
		const d = outWire({ x: 180, y: 200, px: 150, top: 480, stage: STAGE, around: LOCAL });
		expect(crosses(d, LOCAL)).toBe(false);
		expect(d.endsWith("H150 V480")).toBe(true);
	});

	test("it takes the gutter on the phone's side and runs in it, clear of the frame edge", () => {
		const left = points(outWire({ x: 180, y: 200, px: 150, top: 480, stage: STAGE, around: LOCAL }));
		const right = points(outWire({ x: 180, y: 200, px: 220, top: 480, stage: STAGE, around: LOCAL }));
		expect(left.some((p) => p.x === 6)).toBe(true);
		expect(right.some((p) => p.x === 354)).toBe(true);
	});
});
