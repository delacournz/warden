import { afterEach, describe, expect, test } from "bun:test";
import type { HostRecord } from "@delacour/warden-core/hosts/registry";
import { fakeExec, type TestContext, testContext } from "../testing";
import { hostArch } from "./remote";

const ctxs: TestContext[] = [];
afterEach(() => {
	for (const ctx of ctxs.splice(0)) ctx.cleanup();
});

const mac: HostRecord = { name: "mac", ssh: { hostname: "mac" }, addedAt: 1 };

function context(stdout: string, exitCode = 0): { ctx: TestContext; calls: string[][] } {
	const calls: string[][] = [];
	const ctx = testContext([], { exec: fakeExec([["ssh", { stdout, exitCode }]], calls) });
	ctxs.push(ctx);
	return { ctx, calls };
}

describe("hostArch", () => {
	test("reads `arch` from the host's `warden version --json`", async () => {
		const { ctx, calls } = context('{"channel":"release","version":"1.0.0","arch":"arm64"}\n');
		expect(await hostArch(ctx, mac)).toEqual({ success: true, data: "arm64" });
		expect(calls[0]?.slice(-3)).toEqual(["warden", "version", "--json"]);
	});

	test("a host that reports no arch is undefined, not an error", async () => {
		const { ctx } = context('{"version":"1.0.0"}');
		expect(await hostArch(ctx, mac)).toEqual({ success: true, data: undefined });
	});

	test("an ssh failure is an error", async () => {
		const { ctx } = context("", 255);
		expect((await hostArch(ctx, mac)).success).toBe(false);
	});
});
