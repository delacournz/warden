import { describe, expect, test } from "bun:test";
import { createUnitRing } from "./ring";

const unit = (key: boolean, size = 3) => ({ key, ptsUs: 1, data: "x".repeat(size) });
const seqs = (units: readonly { seq: number }[]) => units.map((u) => u.seq);

describe("unit ring", () => {
	test("nothing is kept before the first key, and seq starts there", () => {
		const ring = createUnitRing();
		ring.push(unit(false));
		expect(ring.head()).toBe(0);
		ring.push(unit(true));
		ring.push(unit(false));
		const read = ring.read(0, 1000);
		expect(seqs(read.units)).toEqual([1, 2]);
		expect(read.units[0]?.key).toBe(true);
	});

	test("a new reader starts at the newest key; a following one gets every unit after its own", () => {
		const ring = createUnitRing();
		for (const key of [true, false, true, false]) ring.push(unit(key));
		expect(ring.read(0, 1000)).toEqual({ units: expect.anything(), dropped: 0, needsKey: false });
		expect(seqs(ring.read(0, 1000).units)).toEqual([3, 4]);
		expect(seqs(ring.read(1, 1000).units)).toEqual([2, 3, 4]);
		expect(ring.read(4, 1000).units).toEqual([]);
	});

	test("a reader that fell out of the ring resumes on a key, never inside a group, and is told what it lost", () => {
		const ring = createUnitRing({ maxUnits: 4 });
		for (const key of [true, false, false, false, true, false]) ring.push(unit(key));
		const read = ring.read(1, 1000);
		expect(seqs(read.units)).toEqual([5, 6]);
		expect(read.dropped).toBe(3);
	});

	test("no key left to resume on: nothing, and a key is asked for", () => {
		const ring = createUnitRing({ maxUnits: 2 });
		for (const key of [true, false, false, false]) ring.push(unit(key));
		expect(ring.read(1, 1000)).toEqual({ units: [], dropped: 0, needsKey: true });
		expect(ring.read(0, 1000).needsKey).toBe(true);
		ring.push(unit(true));
		const read = ring.read(1, 1000);
		expect(seqs(read.units)).toEqual([5]);
		expect(read.dropped).toBe(3);
	});

	test("maxBytes splits between units, and one unit over it still goes", () => {
		const ring = createUnitRing();
		for (const key of [true, false, false]) ring.push(unit(key, 10));
		expect(seqs(ring.read(0, 20).units)).toEqual([1, 2]);
		expect(seqs(ring.read(2, 20).units)).toEqual([3]);
		expect(seqs(ring.read(0, 1).units)).toEqual([1]);
	});

	test("the ring is bounded by bytes too", () => {
		const ring = createUnitRing({ maxBytes: 25 });
		for (const key of [true, false, true]) ring.push(unit(key, 10));
		expect(ring.read(0, 1000).units).toHaveLength(1);
		expect(ring.read(1, 1000).dropped).toBe(0);
		ring.push(unit(false, 10));
		expect(ring.read(1, 1000).dropped).toBe(1);
	});
});
