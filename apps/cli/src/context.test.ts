import { describe, expect, test } from "bun:test";
import { Writable } from "node:stream";
import { lineWriter } from "./context";

/** A stream that is full after one byte and whose reader catches up only when the test says so. */
function slowReader() {
	const waiting: Array<() => void> = [];
	const stream = new Writable({ highWaterMark: 1, write: (_chunk, _encoding, done) => void waiting.push(done) });
	const readAll = async () => {
		for (let done = waiting.shift(); done !== undefined; done = waiting.shift()) {
			done();
			await Bun.sleep(1);
		}
	};
	return { stream, readAll };
}

describe("lineWriter", () => {
	test("a reader that caught up before anyone waited for it leaves no backlog", async () => {
		const { stream, readAll } = slowReader();
		const out = lineWriter(stream);
		out.write("a");
		out.write("b");
		expect(out.backlogged()).toBe(true);
		await readAll();
		expect(out.backlogged()).toBe(false);
		await out.drained();
		out.write("c");
		expect(out.backlogged()).toBe(true);
	});

	test("drained waits for the reader; many full writes add one listener", async () => {
		const { stream, readAll } = slowReader();
		const out = lineWriter(stream);
		for (let i = 0; i < 20; i++) out.write("x");
		expect(stream.listenerCount("drain")).toBe(1);
		const drained = out.drained();
		await readAll();
		await drained;
		expect(out.backlogged()).toBe(false);
		expect(stream.listenerCount("drain")).toBe(0);
	});
});
