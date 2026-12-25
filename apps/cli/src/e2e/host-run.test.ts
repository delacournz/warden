import { describe, expect, test } from "bun:test";
import type { Suite } from "@delacour/warden-core/affected/affected";
import type { Platform } from "@delacour/warden-core/types";
import type { E2eOpts } from "../commands/e2e";
import { hostRunRefusal } from "./host-run";

const suite = (config: Partial<Suite["config"]> = {}, extra: Partial<Suite> = {}): Suite =>
	({ name: "mobile", config: { app: true, ...config }, ...extra }) as Suite;

const opts = (extra: Partial<E2eOpts> = {}) => ({ port: [], ...extra }) as unknown as E2eOpts;

const refusal = (o: { suite?: Suite; opts?: E2eOpts; passed?: string[]; legs?: boolean; platform?: Platform }) =>
	hostRunRefusal({
		suite: o.suite ?? suite(),
		opts: o.opts ?? opts(),
		passed: new Set(o.passed ?? []),
		legs: o.legs ?? false,
		platform: o.platform ?? "ios",
	});

describe("hostRunRefusal", () => {
	test("a suite that installs an app, with no such flag, is accepted", () => {
		expect(refusal({})).toBeUndefined();
		expect(refusal({ suite: suite({ app: undefined }), opts: opts({ app: true }) })).toBeUndefined();
	});

	test("a setting switched off is not refused", () => {
		expect(refusal({ opts: opts({ headless: false, slim: false }), passed: ["headless", "slim"] })).toBeUndefined();
		expect(refusal({ suite: suite({}, { keychainAcl: false, biometrics: false }) })).toBeUndefined();
	});

	test("names the flag, the suite setting, the legs or the missing app", () => {
		expect(refusal({ passed: ["perf"] })).toContain("--perf");
		expect(refusal({ suite: suite({ setup: "x" }) })).toContain("setup");
		expect(refusal({ legs: true })).toContain("devices legs");
		expect(refusal({ suite: suite({ app: undefined }) })).toContain("--app");
	});

	test("--no-keychain-acl turns the suite's keychainAcl off, so it is not refused", () => {
		const on = suite({}, { keychainAcl: true });
		expect(refusal({ suite: on })).toContain("keychainAcl");
		expect(refusal({ suite: on, opts: opts({ keychainAcl: false }), passed: ["keychainAcl"] })).toBeUndefined();
	});

	test("an Android suite's inherited keychainAcl is ignored, as on this machine", () => {
		expect(refusal({ suite: suite({}, { keychainAcl: true }), platform: "android" })).toBeUndefined();
	});
});
