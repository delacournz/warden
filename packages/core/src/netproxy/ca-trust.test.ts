import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { activeConditions } from "../conditions/conditions";
import type { Exec, ExecResult } from "../exec";
import { openStore, type Store } from "../store";
import type { Owner } from "../types";
import { ensureWardenCa } from "./ca";
import {
	androidCaHash,
	androidTrustRemoval,
	hostsNeedCa,
	installAndroidCa,
	installIosCa,
	needsCaTrust,
	trustCaOnDevice,
} from "./ca-trust";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const ok: ExecResult = { exitCode: 0, stdout: "", stderr: "" };

function recorder(fail: (cmd: readonly string[]) => boolean = () => false): { exec: Exec; calls: string[][] } {
	const calls: string[][] = [];
	const exec: Exec = async (cmd) => {
		calls.push([...cmd]);
		return fail(cmd) ? { exitCode: 1, stdout: "", stderr: "boom" } : ok;
	};
	return { exec, calls };
}

describe("hostsNeedCa", () => {
	test("no hosts: no", () => {
		expect(hostsNeedCa(undefined)).toBe(false);
		expect(hostsNeedCa({})).toBe(false);
	});
	test("a string entry terminates TLS, so it needs the CA", () => {
		expect(hostsNeedCa({ "api.example.com": "127.0.0.1:4599" })).toBe(true);
	});
	test("only passthrough object entries: no", () => {
		expect(hostsNeedCa({ "a.example.com": { to: "127.0.0.1:1", tls: "passthrough" } })).toBe(false);
	});
	test("one terminate object entry among passthrough: yes; tls defaults to terminate", () => {
		expect(
			hostsNeedCa({
				"a.example.com": { to: "127.0.0.1:1", tls: "passthrough" },
				"b.example.com": { to: "127.0.0.1:2", tls: "terminate" },
			})
		).toBe(true);
		expect(hostsNeedCa({ "b.example.com": { to: "127.0.0.1:2" } })).toBe(true);
	});
});

describe("needsCaTrust", () => {
	const hosts = { "api.example.com": "127.0.0.1:4599" };
	test("installCa defaults to true; false opts out", () => {
		expect(needsCaTrust(hosts, undefined)).toBe(true);
		expect(needsCaTrust(hosts, true)).toBe(true);
		expect(needsCaTrust(hosts, false)).toBe(false);
	});
	test("no terminate host: never", () => {
		expect(needsCaTrust(undefined, true)).toBe(false);
	});
});

describe("androidCaHash", () => {
	test("matches openssl's subject_hash_old for the warden CA", async () => {
		const home = mkdtempSync(join(tmpdir(), "warden-ca-trust-"));
		dirs.push(home);
		const { certPath } = await ensureWardenCa({ home });
		const proc = Bun.spawnSync(["openssl", "x509", "-in", certPath, "-subject_hash_old", "-noout"]);
		const expected = proc.stdout.toString().trim();
		expect(expected).toMatch(/^[0-9a-f]{8}$/);
		expect(androidCaHash(await Bun.file(certPath).text())).toBe(expected);
	});
	test("a non-certificate is refused", () => {
		expect(() => androidCaHash("not a cert")).toThrow();
	});
});

describe("installIosCa", () => {
	test("adds the root cert to the simulator keychain", async () => {
		const r = recorder();
		const res = await installIosCa(r.exec, "UDID-1", "/ca/ca.pem");
		expect(res.success).toBe(true);
		expect(r.calls).toEqual([["xcrun", "simctl", "keychain", "UDID-1", "add-root-cert", "/ca/ca.pem"]]);
	});
	test("a failing simctl is an error carrying its output", async () => {
		const r = recorder(() => true);
		const res = await installIosCa(r.exec, "UDID-1", "/ca/ca.pem");
		expect(res.success).toBe(false);
		if (!res.success) expect(res.error).toContain("boom");
	});
});

describe("installAndroidCa", () => {
	const adb = "adb";
	test("roots adbd, pushes the cert under its hash name into the user CA dir and fixes owner and mode", async () => {
		const r = recorder();
		const res = await installAndroidCa(r.exec, adb, "emulator-5554", "/ca/ca.pem", "abcd1234");
		expect(res.success).toBe(true);
		const base = ["adb", "-s", "emulator-5554"];
		expect(r.calls).toEqual([
			[...base, "root"],
			[...base, "wait-for-device"],
			[...base, "push", "/ca/ca.pem", "/data/local/tmp/abcd1234.0"],
			[...base, "shell", "mkdir", "-p", "/data/misc/user/0/cacerts-added"],
			[...base, "shell", "cp", "/data/local/tmp/abcd1234.0", "/data/misc/user/0/cacerts-added/abcd1234.0"],
			[...base, "shell", "chown", "system:system", "/data/misc/user/0/cacerts-added/abcd1234.0"],
			[...base, "shell", "chmod", "644", "/data/misc/user/0/cacerts-added/abcd1234.0"],
			[...base, "shell", "rm", "-f", "/data/local/tmp/abcd1234.0"],
		]);
	});
	test("stops at the first failing step and names it; a root refusal explains the image", async () => {
		const r = recorder((cmd) => cmd.includes("root"));
		const res = await installAndroidCa(r.exec, adb, "emulator-5554", "/ca/ca.pem", "abcd1234");
		expect(res.success).toBe(false);
		if (!res.success) expect(res.error).toContain("root");
		expect(r.calls).toHaveLength(1);
	});
});

describe("androidTrustRemoval", () => {
	test("roots adbd and removes the hashed cert", () => {
		expect(androidTrustRemoval("adb", "emulator-5554", "abcd1234")).toEqual([
			["adb", "-s", "emulator-5554", "root"],
			["adb", "-s", "emulator-5554", "wait-for-device"],
			["adb", "-s", "emulator-5554", "shell", "rm", "-f", "/data/misc/user/0/cacerts-added/abcd1234.0"],
		]);
	});
});

describe("trustCaOnDevice", () => {
	let store: Store | undefined;
	afterEach(() => store?.close());

	async function setup() {
		const home = mkdtempSync(join(tmpdir(), "warden-ca-trust-"));
		dirs.push(home);
		store = openStore(join(home, "warden.db"));
		const owner: Owner = { kind: "agent", sessionId: "s", cwd: "/tmp" };
		const lease = (platform: "ios" | "android", id: string) =>
			(store as Store).insertLease({ resource: { kind: "device", platform, id, name: "d" }, owner, ttlMs: 1000 }, 1);
		const ca = await ensureWardenCa({ home });
		const r = recorder();
		const deps = { exec: r.exec, store, now: () => 7, adb: "adb", ensureCa: async () => ca };
		return { r, deps, lease, ca };
	}

	test("ios: add-root-cert, then the trust condition is recorded for the lease", async () => {
		const { r, deps, lease, ca } = await setup();
		const l = lease("ios", "UDID-1");
		const res = await trustCaOnDevice(deps, { platform: "ios", id: "UDID-1", leaseId: l.id });
		expect(res.success).toBe(true);
		expect(r.calls).toEqual([["xcrun", "simctl", "keychain", "UDID-1", "add-root-cert", ca.certPath]]);
		const records = activeConditions(deps.store, l.id);
		expect(records.map((c) => [c.area, c.value])).toEqual([["trust", { certPath: ca.certPath }]]);
	});

	test("android: pushes under the subject hash and records it for undo", async () => {
		const { r, deps, lease, ca } = await setup();
		const l = lease("android", "emulator-5554");
		const res = await trustCaOnDevice(deps, { platform: "android", id: "emulator-5554", leaseId: l.id });
		expect(res.success).toBe(true);
		const hash = androidCaHash(await Bun.file(ca.certPath).text());
		expect(r.calls.some((c) => c.join(" ").includes(`push ${ca.certPath} /data/local/tmp/${hash}.0`))).toBe(true);
		expect(activeConditions(deps.store, l.id).map((c) => c.value)).toEqual([
			{ certPath: ca.certPath, androidHash: hash },
		]);
	});

	test("a failed install records nothing", async () => {
		const { deps, lease } = await setup();
		const l = lease("ios", "UDID-1");
		const failing = { ...deps, exec: recorder(() => true).exec };
		const res = await trustCaOnDevice(failing, { platform: "ios", id: "UDID-1", leaseId: l.id });
		expect(res.success).toBe(false);
		expect(activeConditions(deps.store, l.id)).toEqual([]);
	});
});
