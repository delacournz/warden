import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, testContext } from "../testing";
import {
	ENROLLMENT_META,
	forgetEnrollment,
	readEnrollment,
	saveEnrollment,
	uplinkTokenPath,
	validateRelayUrl,
	writeCredential,
} from "./enroll-store";

const ctxs: TestContext[] = [];
afterEach(() => {
	for (const ctx of ctxs.splice(0)) ctx.cleanup();
});
function context(): TestContext {
	const ctx = testContext([]);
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

describe("validateRelayUrl", () => {
	test.each([
		"wss://relay.example.test",
		"wss://relay.example.test:8443",
		"wss://relay.example.test/",
		"ws://localhost:8787",
		"ws://127.0.0.1:8787",
	])("accepts %s", (url) => {
		const v = validateRelayUrl(url);
		expect(v.success).toBe(true);
		if (v.success) expect(v.data.endsWith("/")).toBe(false);
	});

	test.each([
		["http://relay.example.test", "wss://"],
		["https://relay.example.test", "wss://"],
		["ws://relay.example.test", "ws:// only for localhost"],
		["ws://10.0.0.2", "ws:// only for localhost"],
		["wss://relay.example.test/v1", "no path"],
		["wss://relay.example.test?x=1", "no query"],
		["wss://relay.example.test#frag", "no query"],
		["wss://user:pw@relay.example.test", "no user"],
		["not a url", "not a URL"],
	])("refuses %s", (url, why) => {
		const v = validateRelayUrl(url);
		expect(v.success).toBe(false);
		if (!v.success) expect(v.error).toContain(why);
	});

	test("never echoes userinfo back", () => {
		const v = validateRelayUrl("wss://user:hunter2@relay.example.test");
		expect(v.success).toBe(false);
		if (!v.success) expect(v.error).not.toContain("hunter2");
	});
});

describe("credential file", () => {
	test("written 0600 atomically under $WARDEN_HOME/hosts, dir 0700", () => {
		const ctx = context();
		const path = uplinkTokenPath(ctx.env);
		expect(path).toBe(join(ctx.env.WARDEN_HOME ?? "", "hosts", "uplink.token"));
		writeCredential(ctx.env, "whc_abc");
		expect(readFileSync(path, "utf8")).toBe("whc_abc\n");
		expect(statSync(path).mode & 0o777).toBe(0o600);
		expect(statSync(join(ctx.env.WARDEN_HOME ?? "", "hosts")).mode & 0o777).toBe(0o700);
	});

	test("replacing an existing (looser) file leaves it 0600", () => {
		const ctx = context();
		writeCredential(ctx.env, "whc_old");
		writeFileSync(uplinkTokenPath(ctx.env), "whc_old\n", { mode: 0o644 });
		writeCredential(ctx.env, "whc_new");
		expect(readFileSync(uplinkTokenPath(ctx.env), "utf8")).toBe("whc_new\n");
		expect(statSync(uplinkTokenPath(ctx.env)).mode & 0o777).toBe(0o600);
	});
});

describe("enrollment pin", () => {
	test("readEnrollment: undefined until saved, then the pin + token file; forget clears both", () => {
		const ctx = context();
		expect(readEnrollment(ctx)).toBeUndefined();
		writeCredential(ctx.env, "whc_abc");
		saveEnrollment(ctx, PIN);
		expect(readEnrollment(ctx)).toEqual({
			hostId: "host_1",
			organizationId: "org_1",
			apiUrl: "https://api.example.test",
			relayUrl: "wss://relay.example.test",
			tokenFile: uplinkTokenPath(ctx.env),
		});
		expect(ctx.db.getMeta(ENROLLMENT_META)).not.toContain("whc_");
		forgetEnrollment(ctx);
		expect(readEnrollment(ctx)).toBeUndefined();
		expect(existsSync(uplinkTokenPath(ctx.env))).toBe(false);
	});

	test("a corrupt or tampered pin reads as not enrolled", () => {
		const ctx = context();
		ctx.db.setMeta(ENROLLMENT_META, "{nope");
		expect(readEnrollment(ctx)).toBeUndefined();
		ctx.db.setMeta(ENROLLMENT_META, JSON.stringify({ ...PIN, relayUrl: "ws://evil.example.test" }));
		expect(readEnrollment(ctx)).toBeUndefined();
	});
});
