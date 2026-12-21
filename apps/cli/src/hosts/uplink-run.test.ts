import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, testContext } from "../testing";
import { saveEnrollment, uplinkTokenPath } from "./enroll-store";
import { uplinkUrl } from "./uplink";
import { hostToken, uplinkApi, uplinkTarget } from "./uplink-run";

describe("hostToken", () => {
	test("--token-file, else WARDEN_HOST_TOKEN, else a message naming both", () => {
		const dir = mkdtempSync(join(tmpdir(), "wtok-"));
		const file = join(dir, "t");
		writeFileSync(file, "from-file\n");
		expect(hostToken({ WARDEN_HOST_TOKEN: "env" }, file)).toEqual({ success: true, data: "from-file" });
		expect(hostToken({ WARDEN_HOST_TOKEN: " env " }, undefined)).toEqual({ success: true, data: "env" });
		const none = hostToken({}, undefined);
		expect(none.success ? "" : none.error).toContain("WARDEN_HOST_TOKEN");
		const missing = hostToken({}, join(dir, "nope"));
		expect(missing.success).toBe(false);
	});
});

describe("uplinkApi", () => {
	test("--api, else WARDEN_API_URL, trailing slashes off", () => {
		expect(uplinkApi({ WARDEN_API_URL: "http://b/" }, "http://a//")).toBe("http://a");
		expect(uplinkApi({ WARDEN_API_URL: "http://b/" }, undefined)).toBe("http://b");
	});
});

describe("uplinkTarget", () => {
	const ctxs: TestContext[] = [];
	afterEach(() => {
		for (const ctx of ctxs.splice(0)) ctx.cleanup();
	});
	function context(env: Record<string, string> = {}): TestContext {
		const ctx = testContext([]);
		Object.assign(ctx.env, env);
		ctxs.push(ctx);
		return ctx;
	}
	const PIN = {
		hostId: "host_1",
		organizationId: "org_1",
		apiUrl: "https://api.example.test",
		relayUrl: "wss://relay.example.test",
		enrolledAt: 1_000_000,
	};

	test("an enrolled host dials the pinned relay with the stored credential, with no flags", () => {
		const ctx = context();
		saveEnrollment(ctx, PIN);
		expect(uplinkTarget(ctx, {})).toEqual({ apiUrl: "wss://relay.example.test", tokenFile: uplinkTokenPath(ctx.env) });
		expect(uplinkUrl(uplinkTarget(ctx, {}).apiUrl)).toBe("wss://relay.example.test/v1/hosts/uplink");
	});

	test("the service's --token-file still dials the pin, not the default API", () => {
		const ctx = context({ WARDEN_API_URL: "https://elsewhere.test" });
		saveEnrollment(ctx, PIN);
		expect(uplinkTarget(ctx, { tokenFile: "/t" })).toEqual({ apiUrl: "wss://relay.example.test", tokenFile: "/t" });
	});

	test("explicit --api or WARDEN_HOST_TOKEN wins over the pin", () => {
		const ctx = context();
		saveEnrollment(ctx, PIN);
		expect(uplinkTarget(ctx, { api: "http://a/" })).toEqual({ apiUrl: "http://a", tokenFile: undefined });
		const withToken = context({ WARDEN_HOST_TOKEN: "t", WARDEN_API_URL: "http://b" });
		saveEnrollment(withToken, PIN);
		expect(uplinkTarget(withToken, {})).toEqual({ apiUrl: "http://b", tokenFile: undefined });
	});

	test("not enrolled: --api, else WARDEN_API_URL, else the default", () => {
		const ctx = context({ WARDEN_API_URL: "http://b/" });
		expect(uplinkTarget(ctx, {})).toEqual({ apiUrl: "http://b", tokenFile: undefined });
	});
});

describe("uplinkUrl", () => {
	test("keeps a ws:// or wss:// relay as given and maps http(s) to ws(s)", () => {
		expect(uplinkUrl("ws://localhost:8787")).toBe("ws://localhost:8787/v1/hosts/uplink");
		expect(uplinkUrl("wss://relay.test")).toBe("wss://relay.test/v1/hosts/uplink");
		expect(uplinkUrl("http://localhost:3000")).toBe("ws://localhost:3000/v1/hosts/uplink");
		expect(uplinkUrl("https://api.test")).toBe("wss://api.test/v1/hosts/uplink");
	});
});
