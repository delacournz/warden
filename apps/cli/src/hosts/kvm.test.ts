import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, testContext } from "../testing";
import { kvmReport, kvmState } from "./kvm";

const ctxs: TestContext[] = [];
afterEach(() => {
	for (const ctx of ctxs.splice(0)) ctx.cleanup();
});

/** A stand-in for `/dev/kvm` with `mode`, in a temp dir. */
function device(mode: number): string {
	const ctx = testContext([]);
	ctxs.push(ctx);
	const path = join(ctx.cwd, "kvm");
	writeFileSync(path, "");
	chmodSync(path, mode);
	return path;
}

test("a missing device and a readable, writable one", () => {
	expect(kvmState(`${device(0o600)}-absent`)).toBe("missing");
	expect(kvmState(device(0o600))).toBe("ok");
});

test.skipIf(process.getuid?.() === 0)("read only is denied", () => {
	expect(kvmState(device(0o400))).toBe("denied");
});

describe("kvmReport names the fix", () => {
	test("missing: no virtualisation on this machine", () => {
		expect(kvmReport("missing")).toEqual({ ok: false, detail: expect.stringContaining("nested virtualisation") });
	});
	test("denied: the kvm group", () => {
		expect(kvmReport("denied")).toEqual({ ok: false, detail: expect.stringContaining("usermod -aG kvm") });
		expect(kvmReport("denied").detail).toContain("kvm group");
	});
	test("ok", () => {
		expect(kvmReport("ok")).toMatchObject({ ok: true });
	});
});
