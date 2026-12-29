import { expect, test } from "bun:test";
import { createUnitJoiner } from "./units";

const unit = { seq: 7, key: true, ptsUs: 1, codec: "avc1.64001f" };

test("parts across posts become one unit; one with a hole is left out", () => {
	const join = createUnitJoiner();
	expect(join([{ ...unit, data: "AA", part: 0, of: 3 }])).toEqual([]);
	expect(join([{ ...unit, data: "BB", part: 1, of: 3 }])).toEqual([]);
	expect(
		join([
			{ ...unit, data: "CC", part: 2, of: 3 },
			{ seq: 8, key: false, ptsUs: 2, data: "DD" },
		])
	).toEqual([
		{ ...unit, data: "AABBCC" },
		{ seq: 8, key: false, ptsUs: 2, data: "DD" },
	]);
	expect(join([{ ...unit, data: "AA", part: 0, of: 3 }])).toEqual([]);
	expect(join([{ ...unit, data: "CC", part: 2, of: 3 }])).toEqual([]);
});
