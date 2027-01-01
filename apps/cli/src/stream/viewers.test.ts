import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, testContext } from "../testing";
import { joinViewers, MAX_VIEWERS, viewersDir } from "./viewers";

const ctxs: TestContext[] = [];
afterEach(() => {
	for (const ctx of ctxs.splice(0)) ctx.cleanup();
});

function freshDir(): string {
	const ctx = testContext([]);
	ctxs.push(ctx);
	return viewersDir(ctx, "SIM-1");
}

const alive = () => true;

describe("joinViewers", () => {
	test("takes MAX_VIEWERS at once, refuses the next, and has room again once one leaves", () => {
		const dir = freshDir();
		const joined = Array.from({ length: MAX_VIEWERS }, (_, i) => joinViewers(dir, { pid: 100 + i, alive }));
		expect(joined.every((j) => j.success)).toBe(true);

		expect(joinViewers(dir, { pid: 200, alive }).success).toBe(false);
		expect(readdirSync(dir)).toHaveLength(MAX_VIEWERS);

		const [first] = joined;
		if (first?.success) first.data.leave();
		expect(joinViewers(dir, { pid: 200, alive }).success).toBe(true);
	});

	test("a viewer killed without leaving does not count", () => {
		const dir = freshDir();
		for (let i = 0; i < MAX_VIEWERS; i++) joinViewers(dir, { pid: 100 + i, alive });
		expect(joinViewers(dir, { pid: 200, alive: (pid) => pid !== 102 }).success).toBe(true);
		expect(existsSync(join(dir, "102"))).toBe(false);
	});

	test("a pid another program now has does not keep a dead viewer's place", () => {
		const dir = freshDir();
		for (let i = 0; i < MAX_VIEWERS; i++) joinViewers(dir, { pid: 100 + i, alive });
		const command = (pid: number) => (pid === 102 ? "/usr/bin/vim notes" : "warden __device-stream --lease L");
		expect(joinViewers(dir, { pid: 200, alive, command }).success).toBe(true);
		expect(existsSync(join(dir, "102"))).toBe(false);
	});

	test("a viewer whose command line cannot be read keeps its place", () => {
		const dir = freshDir();
		for (let i = 0; i < MAX_VIEWERS; i++) joinViewers(dir, { pid: 100 + i, alive });
		expect(joinViewers(dir, { pid: 200, alive, command: () => undefined }).success).toBe(false);
	});

	test("leaving twice is harmless", () => {
		const joined = joinViewers(freshDir(), { pid: 100, alive });
		if (!joined.success) throw new Error("refused");
		joined.data.leave();
		joined.data.leave();
	});
});
