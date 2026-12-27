import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { type TestContext, testContext } from "../testing";
import { saveEnrollment, uplinkTokenPath } from "./enroll-store";
import { hostToken, statSource, uplinkHost, uplinkTarget } from "./uplink-run";

const ctxs: TestContext[] = [];
afterEach(() => {
	for (const c of ctxs.splice(0)) c.cleanup();
});

function ctx(): TestContext {
	const c = testContext([]);
	ctxs.push(c);
	return c;
}

function enroll(c: TestContext, relayUrl = "wss://relay.example"): string {
	saveEnrollment(c, { hostId: "h1", organizationId: "org-1", apiUrl: "https://api.example", relayUrl, enrolledAt: 1 });
	const file = uplinkTokenPath(c.env);
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, "whc_test\n");
	return file;
}

describe("uplinkTarget", () => {
	test("not enrolled: a clear error naming warden host enroll", () => {
		const t = uplinkTarget(ctx(), {});
		expect(t.success ? "" : t.error).toContain("warden host enroll");
	});

	test("enrolled: the relay, org and credential from the enrollment", () => {
		const c = ctx();
		enroll(c);
		expect(uplinkTarget(c, {})).toEqual({
			success: true,
			data: { relayUrl: "wss://relay.example", organizationId: "org-1", hostToken: "whc_test" },
		});
	});

	test("--token-file overrides where the credential is read", () => {
		const c = ctx();
		enroll(c);
		const other = `${uplinkTokenPath(c.env)}.other`;
		writeFileSync(other, "whc_other");
		const t = uplinkTarget(c, { tokenFile: other });
		expect(t.success && t.data.hostToken).toBe("whc_other");
	});

	test("WARDEN_API_URL and WARDEN_HOST_TOKEN never move the service's dial off the pinned relay", () => {
		const c = ctx();
		const file = enroll(c);
		Object.assign(c.env, { WARDEN_API_URL: "https://elsewhere.test", WARDEN_HOST_TOKEN: "whc_env" });
		const pinned = { relayUrl: "wss://relay.example", organizationId: "org-1", hostToken: "whc_test" };
		expect(uplinkTarget(c, { tokenFile: file })).toEqual({ success: true, data: pinned });
		expect(uplinkTarget(c, {})).toEqual({ success: true, data: pinned });
	});

	test("a pin with a plain http relay never dials (the pin reads as not enrolled)", () => {
		const c = ctx();
		enroll(c, "ws://evil.example");
		expect(uplinkTarget(c, {}).success).toBe(false);
	});
});

describe("hostToken", () => {
	test("empty or missing file: an error that never prints a token", () => {
		const c = ctx();
		const file = enroll(c);
		writeFileSync(file, "  \n");
		const empty = hostToken(file);
		expect(empty.success ? "" : empty.error).toContain("empty");
		const missing = hostToken(`${file}.nope`);
		expect(missing.success ? "" : missing.error).toContain("ENOENT");
	});
});

describe("uplinkHost", () => {
	test("not enrolled: exit 0 (the LaunchAgent does not restart it) with one line naming the fix", async () => {
		const c = ctx();
		expect(await uplinkHost(c, {})).toBe(0);
		const lines = c.stderr.filter((l) => l.trim() !== "");
		expect(lines).toHaveLength(1);
		expect(lines[0]).toContain("not starting");
		expect(lines[0]).toContain("warden host enroll");
	});

	test("an unreadable or empty credential: exit 0 with one line, the credential never printed", async () => {
		const c = ctx();
		enroll(c);
		expect(await uplinkHost(c, { tokenFile: `${c.env.WARDEN_HOME}/missing-token` })).toBe(0);
		const empty = ctx();
		const file = enroll(empty);
		writeFileSync(file, "\n");
		expect(await uplinkHost(empty, {})).toBe(0);
		for (const t of [c, empty]) {
			const lines = t.stderr.filter((l) => l.trim() !== "");
			expect(lines).toHaveLength(1);
			expect(lines[0]).toContain("not starting");
			// enroll refuses while the old enrollment is here: unenroll first
			expect(lines[0]).toContain("warden host unenroll, then warden host enroll");
		}
	});
});

describe("statSource", () => {
	test("a Linux runner reports RAM and CPU from /proc", async () => {
		const c = testContext([], { os: "linux" });
		ctxs.push(c);
		const files: Record<string, string> = {
			"/proc/meminfo": "MemTotal: 1000 kB\nMemAvailable: 250 kB\n",
			"/proc/stat": "cpu  1 0 1 8\ncpu0 1 0 1 8\ncpu1 1 0 1 8\n",
			"/proc/loadavg": "1.00 1.00 1.00 1/1 1\n",
		};
		const stat = await statSource(c, { readFile: (path) => files[path] ?? null })();
		expect(stat.measured).toEqual({ memUsedPct: 75, cpuUsedPct: 50 });
	});
});
