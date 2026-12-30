import { describe, expect, test } from "bun:test";
import { closeCopy } from "./close-copy.ts";

describe("closeCopy", () => {
	test("offers to shut the device down when nothing says otherwise, with no word on deleting", () => {
		const copy = closeCopy({ kind: "stops" });
		expect(copy.action).toBe("Shut down device");
		expect(copy.body).toContain("shut it down and release the lease");
		expect(copy.body).not.toContain("delete");
	});

	test("warns that shutting down deletes an ephemeral simulator with its apps and logins", () => {
		const copy = closeCopy({ kind: "deletes" });
		expect(copy.action).toBe("Shut down device");
		expect(copy.body).toContain("deletes this simulator, with its installed apps and logins");
		expect(copy.busy.hint).toContain("Deleting");
	});

	test("never promises a shutdown warden won't do: names the reason and releases only", () => {
		const copy = closeCopy({ kind: "stays", reason: "it was already running when leased" });
		expect(copy.action).toBe("Release device");
		expect(copy.body).toContain("stays on: it was already running when leased.");
		expect(copy.busy.title).toBe("Releasing");
	});
});
