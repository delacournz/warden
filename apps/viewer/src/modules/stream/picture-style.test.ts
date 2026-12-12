import { describe, expect, test } from "bun:test";
import { pictureStyle, screenBoxStyle } from "./picture-style.ts";

describe("pictureStyle", () => {
	test("portrait needs no override", () => {
		expect(pictureStyle("portrait")).toBeUndefined();
	});

	test("landscape swaps the box and turns it counter-clockwise about the centre", () => {
		expect(pictureStyle("landscape")).toEqual({
			position: "absolute",
			left: "50%",
			top: "50%",
			width: "100cqh",
			height: "100cqw",
			transform: "translate(-50%, -50%) rotate(-90deg)",
		});
	});
});

describe("screenBoxStyle", () => {
	test("fits the device's aspect inside the screen area, whichever side limits it", () => {
		expect(screenBoxStyle(0.5)).toEqual({
			width: "min(100cqw, calc(100cqh * 0.5))",
			height: "min(100cqh, calc(100cqw / 0.5))",
		});
	});

	test("rounds a long ratio and fills the area until there is one", () => {
		expect(screenBoxStyle(1206 / 2622).width).toBe("min(100cqw, calc(100cqh * 0.459954))");
		expect(screenBoxStyle(undefined)).toEqual({ width: "100%", height: "100%" });
		expect(screenBoxStyle(0)).toEqual({ width: "100%", height: "100%" });
		expect(screenBoxStyle(Number.NaN)).toEqual({ width: "100%", height: "100%" });
	});
});
