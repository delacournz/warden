import { describe, expect, test } from "bun:test";
import { pacer } from "./relay-flow";

const KIB = 1024;

/** How many turns of the event loop `frames` data frames of `bytes` take. */
async function turnsFor(frames: number, bytes: number): Promise<number> {
	let turns = 0;
	const pace = pacer(async () => {
		turns++;
	});
	for (let i = 0; i < frames; i++) await pace(bytes);
	return turns;
}

describe("pacer", () => {
	test("small frames take one turn a MiB, not one each", async () => {
		expect(await turnsFor(64, 16 * KIB)).toBe(0);
		expect(await turnsFor(65, 16 * KIB)).toBe(1);
		expect(await turnsFor(640, 16 * KIB)).toBe(9);
	});

	test("a full frame takes a turn each, after the first", async () => {
		expect(await turnsFor(4, 1024 * KIB)).toBe(3);
	});
});
