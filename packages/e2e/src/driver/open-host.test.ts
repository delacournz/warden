import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type E2eEnv, readEnv } from "../env";
import { openDriver } from "./open";

const FIXTURE = join(import.meta.dir, "remote", "remote-stdio.fixture.ts");

const base: E2eEnv = {
	udid: "U1",
	platform: "android",
	bundleId: "com.example",
	launchArgs: [],
	out: "out",
	timeoutMs: 1000,
	actionTimeoutMs: 1000,
	assertionTimeoutMs: 1000,
	logTimestamps: false,
};

describe("a host's device (WARDEN_HOST_DRIVER)", () => {
	test("readEnv takes the host and the JSON argv that serves its driver", () => {
		const r = readEnv({
			WARDEN_UDID: "U1",
			WARDEN_BUNDLE_ID: "com.example",
			WARDEN_HOST: "mac",
			WARDEN_HOST_DRIVER: JSON.stringify(["ssh", "mac", "--", "warden", "__driver-serve", "--lease", "R1"]),
		});
		expect(r.success && r.data?.host).toBe("mac");
		expect(r.success && r.data?.hostDriver).toEqual(["ssh", "mac", "--", "warden", "__driver-serve", "--lease", "R1"]);
		const bad = readEnv({ WARDEN_UDID: "U1", WARDEN_BUNDLE_ID: "x", WARDEN_HOST_DRIVER: "[]" });
		expect(bad.success).toBe(false);
	});

	test("openDriver connects to the served driver over that command's stdio", async () => {
		const opened = await openDriver({ ...base, host: "fixture", hostDriver: ["bun", FIXTURE] });
		if (!opened.success) throw new Error(opened.error.message);
		const shot = await opened.data.snapshot();
		expect(shot.success && shot.data.flat.map((e) => e.label)).toEqual(["From the fixture"]);
		await opened.data.close();
	});

	test("that command gets the env as it is now, never BUN_BE_BUN (a compiled warden would start as bun)", async () => {
		const out = join(mkdtempSync(join(tmpdir(), "host-driver-")), "env.json");
		const probe = `require("node:fs").writeFileSync(${JSON.stringify(out)}, JSON.stringify([process.env.BUN_BE_BUN ?? null, process.env.WARDEN_SPAWN_PROBE ?? null]))`;
		const before = process.env.BUN_BE_BUN;
		process.env.BUN_BE_BUN = "1";
		process.env.WARDEN_SPAWN_PROBE = "now";
		try {
			// it serves no driver, so the open fails; only what it was started with matters
			await openDriver({ ...base, host: "fixture", hostDriver: [process.execPath, "-e", probe] });
			expect(JSON.parse(readFileSync(out, "utf8"))).toEqual([null, "now"]);
		} finally {
			delete process.env.WARDEN_SPAWN_PROBE;
			if (before === undefined) delete process.env.BUN_BE_BUN;
			else process.env.BUN_BE_BUN = before;
		}
	});
});
