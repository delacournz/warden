import { afterEach, describe, expect, test } from "bun:test";
import { type TestContext, testContext } from "../testing";
import { runUiInProcess } from "./ui-run";

const contexts: TestContext[] = [];
afterEach(() => {
	for (const ctx of contexts.splice(0)) ctx.cleanup();
});

describe("runUiInProcess", () => {
	test("runs the real `warden ui` verb and captures its one --json document, never the server's stdout", async () => {
		const ctx = testContext([]);
		contexts.push(ctx);
		const { exitCode, stdout } = await runUiInProcess(ctx)(["snapshot", "-i", "--json"], { kind: "unidentified" });
		const doc = JSON.parse(stdout) as { ok: boolean; command: string; error?: { code: string } };
		expect(doc.ok).toBe(false);
		expect(doc.command).toBe("snapshot");
		expect(typeof doc.error?.code).toBe("string");
		expect(exitCode).not.toBe(0);
		expect(ctx.stdout).toEqual([]);
		expect(ctx.stderr).toEqual([]);
	});
});
