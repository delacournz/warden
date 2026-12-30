import { describe, expect, test } from "bun:test";
import { closeCopy } from "./close-copy.ts";

describe("closeCopy", () => {
	test("offers to shut the device down when nothing says it stays on", () => {
		const copy = closeCopy(null);
		expect(copy.action).toBe("Shut down device");
		expect(copy.body).toContain("shut it down and release the lease");
	});

	test("never promises a shutdown warden won't do: names the reason and releases only", () => {
		const copy = closeCopy("it was already running when leased");
		expect(copy.action).toBe("Release device");
		expect(copy.body).toContain("stays on: it was already running when leased.");
		expect(copy.busy.title).toBe("Releasing");
	});
});
