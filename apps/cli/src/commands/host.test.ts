import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Exec } from "@delacour/warden-core/exec";
import { getGrant, getHost, listHosts, putHost } from "@delacour/warden-core/hosts/registry";
import { readHostEnv } from "../hosts/host-env";
import { fakeExec, scriptedUi, type TestContext, testContext } from "../testing";
import { currentBuild } from "../update/build-info";
import { createHostCommand } from "./host";

const ctxs: TestContext[] = [];
afterEach(() => {
	for (const ctx of ctxs.splice(0)) ctx.cleanup();
});

const VERSION = currentBuild().version;

function context(argv: string[], exec = fakeExec([])): TestContext {
	const ctx = testContext(argv, { exec });
	ctxs.push(ctx);
	return ctx;
}

const run = (ctx: TestContext) => createHostCommand().run(ctx);

describe("warden host add", () => {
	test("records the host after first contact, trusting (and pinning) the first host key", async () => {
		const calls: string[][] = [];
		const ctx = context(
			["add", "mac", "--ssh", "me@mac.tail:2222", "--json"],
			fakeExec([["ssh", { stdout: `{"channel":"release","version":"${VERSION}"}\n` }]], calls)
		);
		expect(await run(ctx)).toBe(0);
		expect(calls[0]?.join(" ")).toContain("StrictHostKeyChecking=accept-new");
		expect(calls[0]?.slice(-3)).toEqual(["warden", "version", "--json"]);
		expect(getHost(ctx.db, "mac")).toMatchObject({
			ssh: { user: "me", hostname: "mac.tail", port: 2222 },
			version: VERSION,
		});
		expect(JSON.parse(ctx.stdout.join(""))).toMatchObject({ warden: VERSION });
	});

	test("--host-key pins that key up front and never trusts a new one", async () => {
		const calls: string[][] = [];
		const ctx = context(
			["add", "mac", "--ssh", "me@mac:22", "--host-key", "ssh-ed25519 AAAAhost"],
			fakeExec([["ssh", { stdout: `{"version":"${VERSION}"}` }]], calls)
		);
		expect(await run(ctx)).toBe(0);
		expect(calls[0]?.join(" ")).toContain("StrictHostKeyChecking=yes");
		expect(readFileSync(join(ctx.env.WARDEN_HOME ?? "", "hosts", "mac.known_hosts"), "utf8")).toBe(
			"[mac]:22 ssh-ed25519 AAAAhost\n"
		);
	});

	test("a host with no warden yet is still added, pointing at setup", async () => {
		const ctx = context(
			["add", "mac", "--ssh", "me@mac"],
			fakeExec([["ssh", { exitCode: 127, stderr: "sh: warden: command not found" }]])
		);
		expect(await run(ctx)).toBe(0);
		expect(getHost(ctx.db, "mac")?.version).toBeUndefined();
		expect(ctx.stderr.join("\n")).toContain("warden host setup mac");
	});

	test("an unreachable host is not added and exits 12 HOST_UNREACHABLE", async () => {
		const ctx = context(
			["add", "mac", "--ssh", "me@mac", "--json"],
			fakeExec([["ssh", { exitCode: 255, stderr: "ssh: connect to host mac port 22: Connection refused" }]])
		);
		expect(await run(ctx)).toBe(12);
		expect(listHosts(ctx.db)).toEqual([]);
	});

	test("a refused key exits 13 HOST_AUTH", async () => {
		const ctx = context(
			["add", "mac", "--ssh", "me@mac"],
			fakeExec([["ssh", { exitCode: 255, stderr: "me@mac: Permission denied (publickey)." }]])
		);
		expect(await run(ctx)).toBe(13);
	});

	test("bad names and targets are usage errors", async () => {
		expect(await run(context(["add", "-bad", "--ssh", "me@mac"]))).toBe(1);
		expect(await run(context(["add", "mac", "--ssh", "-oProxyCommand=x"]))).toBe(1);
		expect(await run(context(["add", "mac"]))).toBe(1);
	});
});

describe("warden host ls / rm", () => {
	test("ls lists, rm forgets the host and its pinned key", async () => {
		const ctx = context(["ls", "--json"]);
		putHost(ctx.db, { name: "mac", ssh: { hostname: "mac" }, addedAt: 1 });
		const pin = join(ctx.env.WARDEN_HOME ?? "", "hosts", "mac.known_hosts");
		writeFileSync(join(ctx.env.WARDEN_HOME ?? "", "hosts.tmp"), "");
		expect(await run(ctx)).toBe(0);
		expect(JSON.parse(ctx.stdout.join("")).hosts.map((h: { name: string }) => h.name)).toEqual(["mac"]);
		ctx.argv = ["rm", "mac"];
		expect(await run(ctx)).toBe(0);
		expect(getHost(ctx.db, "mac")).toBeUndefined();
		expect(existsSync(pin)).toBe(false);
		ctx.argv = ["rm", "mac"];
		expect(await run(ctx)).toBe(15);
	});
});

describe("warden host doctor", () => {
	test("version skew exits 14 HOST_VERSION_SKEW", async () => {
		const ctx = context(["doctor", "mac", "--json"], fakeExec([["ssh", { stdout: '{"version":"0.0.1"}' }]]));
		putHost(ctx.db, { name: "mac", ssh: { hostname: "mac" }, addedAt: 1 });
		expect(await run(ctx)).toBe(14);
		expect(JSON.parse(ctx.stdout.join("")).checks[0]).toMatchObject({ name: "warden", ok: false });
	});

	test("an unknown host exits 15", async () => {
		expect(await run(context(["doctor", "nope"]))).toBe(15);
	});

	test("same version and no drift is ok", async () => {
		const calls: string[][] = [];
		const ctx = context(
			["doctor", "mac", "--json"],
			fakeExec([["ssh", { stdout: `{"version":"${VERSION}","findings":[]}` }]], calls)
		);
		putHost(ctx.db, { name: "mac", ssh: { hostname: "mac" }, addedAt: 1, wardenPath: "/u/me/.local/bin/warden" });
		expect(await run(ctx)).toBe(0);
		expect(calls.map((c) => c.slice(-3).join(" "))).toEqual([
			"/u/me/.local/bin/warden version --json",
			"doctor --leases --json",
			"/u/me/.local/bin/warden doctor --json",
			"/u/me/.local/bin/warden __device-stream --check",
		]);
	});

	/** ssh answers `version --json` with this version, and `doctor --leases --json` with `leases`. */
	function hostExec(leases: { exitCode: number; stdout: string }): Exec {
		return async (cmd) =>
			cmd.join(" ").includes("doctor --leases")
				? { stderr: "", ...leases }
				: { exitCode: 0, stdout: `{"version":"${VERSION}"}`, stderr: "" };
	}

	test("drift on the host's own store is a warning, not a failure: the link is fine", async () => {
		const findings = [
			{ kind: "device_missing", severity: "drift", fixable: true },
			{ kind: "device_missing", severity: "drift", fixable: true },
			{ kind: "stale_claim_key", severity: "info", fixable: true },
		];
		const ctx = context(
			["doctor", "mac", "--json"],
			hostExec({ exitCode: 1, stdout: JSON.stringify({ ok: false, findings }) })
		);
		putHost(ctx.db, { name: "mac", ssh: { hostname: "mac" }, addedAt: 1 });
		expect(await run(ctx)).toBe(0);
		const out = JSON.parse(ctx.stdout.join(""));
		expect(out.ok).toBe(true);
		expect(out.checks[1]).toMatchObject({ name: "leases", ok: true, warning: true });
		expect(out.checks[1].detail).toContain("2 device_missing, 1 stale_claim_key");
		expect(out.checks[1].detail).toContain("warden doctor --leases --fix");
	});

	test("drift prints a warn line in text mode", async () => {
		const findings = [{ kind: "device_missing", severity: "drift", fixable: true }];
		const ctx = context(["doctor", "mac"], hostExec({ exitCode: 1, stdout: JSON.stringify({ ok: false, findings }) }));
		putHost(ctx.db, { name: "mac", ssh: { hostname: "mac" }, addedAt: 1 });
		expect(await run(ctx)).toBe(0);
		expect(ctx.stdout.join("\n")).toMatch(/^! leases +1 finding\(s\) on the host: 1 device_missing/m);
	});

	/** ssh answers version, no lease drift, and `__device-stream --check` with `stream`. */
	function streamExec(stream: { exitCode: number; stdout: string; stderr?: string }): Exec {
		return async (cmd) => {
			const line = cmd.join(" ");
			if (line.includes("__device-stream --check")) return { stderr: "", ...stream };
			if (line.includes("doctor --leases")) return { exitCode: 0, stdout: '{"ok":true,"findings":[]}', stderr: "" };
			return { exitCode: 0, stdout: `{"version":"${VERSION}"}`, stderr: "" };
		};
	}

	test("stream: the publisher the host would run; missing or an old host is a warning, never a failure", async () => {
		const cases = [
			[
				{ exitCode: 0, stdout: '{"t":"check","publisher":"/h/warden-stream","source":"helper"}' },
				false,
				"/h/warden-stream",
			],
			[
				{
					exitCode: 2,
					stdout: '{"t":"error","code":"UNSUPPORTED","message":"no warden-stream beside /h/warden-simd"}',
				},
				true,
				"live view unavailable: no warden-stream",
			],
			[
				{ exitCode: 2, stdout: "", stderr: "warden __host-serve: refused: `__device-stream` is not allowed" },
				true,
				"warden host setup mac",
			],
		] as const;
		for (const [stream, warned, detail] of cases) {
			const ctx = context(["doctor", "mac", "--json"], streamExec(stream));
			putHost(ctx.db, { name: "mac", ssh: { hostname: "mac" }, addedAt: 1 });
			expect(await run(ctx)).toBe(0);
			const check = checkNamed(ctx, "stream");
			expect(check).toMatchObject({ name: "stream", ok: true });
			expect(check?.warning === true).toBe(warned);
			expect(check?.detail).toContain(detail);
		}
	});

	type ToolStatus = "ok" | "warn";

	/** The host's `doctor --json`, with the three tool rows at these statuses (exit 1: an unrelated core row failed). */
	function toolReport(simctl: ToolStatus, adb: ToolStatus, emulator: ToolStatus, exitCode = 0) {
		const row = (name: string, status: ToolStatus) => ({
			name,
			level: "optional",
			status,
			detail: status === "ok" ? name : `/h/sdk/${name} not found — disabled`,
		});
		const checks = [row("simctl", simctl), row("adb", adb), row("emulator", emulator)];
		return { exitCode, stdout: JSON.stringify({ ok: exitCode === 0, checks }) };
	}

	/** ssh answers version, no lease drift, the stream check, and `doctor --json` with `tools`. */
	function toolExec(tools: { exitCode: number; stdout: string; stderr?: string }): Exec {
		return async (cmd) => {
			const line = cmd.join(" ");
			if (line.endsWith("doctor --json")) return { stderr: "", ...tools };
			if (line.includes("doctor --leases")) return { exitCode: 0, stdout: '{"ok":true,"findings":[]}', stderr: "" };
			if (line.includes("__device-stream --check")) {
				return { exitCode: 0, stdout: '{"t":"check","publisher":"/h/warden-stream"}', stderr: "" };
			}
			return { exitCode: 0, stdout: `{"version":"${VERSION}"}`, stderr: "" };
		};
	}

	function checkNamed(ctx: TestContext, name: string): { name: string; detail: string; warning?: true } | undefined {
		const out: { checks: Array<{ name: string; detail: string; warning?: true }> } = JSON.parse(ctx.stdout.join(""));
		return out.checks.find((c) => c.name === name);
	}

	async function toolDoctor(
		tools: { exitCode: number; stdout: string; stderr?: string },
		argv = ["doctor", "mac", "--json"]
	): Promise<{ ctx: TestContext; code: number }> {
		const ctx = context(argv, toolExec(tools));
		putHost(ctx.db, { name: "mac", ssh: { hostname: "mac" }, addedAt: 1 });
		return { ctx, code: await run(ctx) };
	}

	test("the host's sshd row becomes an ssh-forwarding check: a warning never fails the doctor, an older host has none", async () => {
		const withRow = (status: ToolStatus, detail: string) => {
			const report = JSON.parse(toolReport("ok", "ok", "ok").stdout);
			report.checks.push({ name: "sshd-stream-forward", level: "optional", status, detail });
			return { exitCode: 0, stdout: JSON.stringify(report) };
		};
		const open = await toolDoctor(
			withRow("warn", "sshd's AllowStreamLocalForwarding is yes\u001b]0;t\u0007: set it to no")
		);
		expect(open.code).toBe(0);
		expect(checkNamed(open.ctx, "ssh-forwarding")).toMatchObject({
			ok: true,
			warning: true,
			detail: "sshd's AllowStreamLocalForwarding is yes: set it to no",
		});
		const closed = await toolDoctor(withRow("ok", "AllowStreamLocalForwarding no"));
		expect(checkNamed(closed.ctx, "ssh-forwarding")).toMatchObject({
			ok: true,
			detail: "AllowStreamLocalForwarding no",
		});
		expect(checkNamed(closed.ctx, "ssh-forwarding")?.warning).toBeUndefined();
		expect(checkNamed((await toolDoctor(toolReport("ok", "ok", "ok"))).ctx, "ssh-forwarding")).toBeUndefined();
		const text = await toolDoctor(withRow("warn", "sshd's AllowStreamLocalForwarding is yes"), ["doctor", "mac"]);
		expect(text.ctx.stdout.join("\n")).toMatch(/^! ssh-forwarding +sshd's AllowStreamLocalForwarding is yes/m);
	});

	test("at a terminal: the link, then the host, each fix on its own line, the count last", async () => {
		const report = JSON.parse(toolReport("ok", "warn", "ok").stdout);
		const hint = "turn it off";
		report.checks.push({ name: "sshd-stream-forward", status: "warn", detail: `forwards are on; ${hint}`, hint });
		const ctx = context(["doctor", "mac"], toolExec({ exitCode: 0, stdout: JSON.stringify(report) }));
		ctx.ui = scriptedUi({ rich: true, columns: 120 });
		putHost(ctx.db, { name: "mac", ssh: { hostname: "mac" }, addedAt: 1 });
		expect(await run(ctx)).toBe(0);
		const text = ctx.stdout.join("\n");
		expect(text).toMatch(/^Connection\n {2}✓ warden/);
		expect(text).toContain("\n\nOn the host\n");
		expect(text).toMatch(/! android +adb not found on the host — Android claims will fail\n +→ set ANDROID_HOME/);
		expect(text).toMatch(/! ssh-forwarding +forwards are on\n +→ turn it off/);
		expect(ctx.stderr[0]).toBe("warden host doctor  mac");
		expect(ctx.stderr.at(-1)).toMatch(/^! 2 warnings · \d ok$/);
		expect(ctx.ui).toMatchObject({ events: ["spin: checking mac…", "stop"] });
	});

	test("at a terminal: an unreachable host names the failed check, then the error", async () => {
		const ctx = context(["doctor", "mac"], async () => ({
			exitCode: 255,
			stdout: "",
			stderr: "ssh: connect to host mac port 22: Connection refused",
		}));
		ctx.ui = scriptedUi({ rich: true, columns: 120 });
		putHost(ctx.db, { name: "mac", ssh: { hostname: "mac" }, addedAt: 1 });
		expect(await run(ctx)).toBe(12);
		expect(ctx.stdout.join("\n")).toMatch(/^Connection\n {2}✗ warden .*Connection refused/);
		expect(ctx.stdout.join("\n")).not.toContain("On the host");
		expect(ctx.stderr).toContain("✗ 1 failed (warden)");
		expect(ctx.stderr.at(-2)).toMatch(/^✗ warden host: .*Connection refused/);
	});

	test("a host with every tool has ok ios and android rows after leases", async () => {
		const { ctx, code } = await toolDoctor(toolReport("ok", "ok", "ok"));
		expect(code).toBe(0);
		const out: { checks: Array<{ name: string; ok: boolean; warning?: true }> } = JSON.parse(ctx.stdout.join(""));
		expect(out.checks.map((c) => c.name)).toEqual(["warden", "leases", "ios", "android", "stream"]);
		expect(checkNamed(ctx, "ios")).toMatchObject({ ok: true, detail: "simctl available" });
		expect(checkNamed(ctx, "ios")?.warning).toBeUndefined();
		expect(checkNamed(ctx, "android")).toMatchObject({ ok: true, detail: "adb and emulator found" });
		expect(checkNamed(ctx, "android")?.warning).toBeUndefined();
	});

	test("missing tools are warnings naming the tool, exit 0, even when the host's doctor itself exits 1", async () => {
		const cases = [
			[["ok", "warn", "ok"], "android", "adb not found on the host (set ANDROID_HOME for the commands it serves)"],
			[["ok", "ok", "warn"], "android", "emulator not found on the host (set ANDROID_HOME for the commands it serves)"],
			[
				["ok", "warn", "warn"],
				"android",
				"adb and emulator not found on the host (set ANDROID_HOME for the commands it serves)",
			],
			[["warn", "ok", "ok"], "ios", "simctl not found on the host (install Xcode there)"],
		] as const;
		for (const [[simctl, adb, emulator], name, why] of cases) {
			const { ctx, code } = await toolDoctor(toolReport(simctl, adb, emulator, 1));
			expect(code).toBe(0);
			const platform = name === "ios" ? "iOS" : "Android";
			expect(checkNamed(ctx, name)).toMatchObject({ warning: true, detail: `${why} — ${platform} claims will fail` });
			expect(checkNamed(ctx, name === "ios" ? "android" : "ios")?.warning).toBeUndefined();
			expect(JSON.parse(ctx.stdout.join("")).ok).toBe(true);
		}
	});

	test("a host that is not a Mac has no simctl to warn about", async () => {
		const { stdout } = toolReport("warn", "ok", "ok");
		const linux = JSON.stringify({ os: "linux", ...JSON.parse(stdout) });
		const { ctx, code } = await toolDoctor({ exitCode: 0, stdout: linux });
		expect(code).toBe(0);
		expect(checkNamed(ctx, "ios")).toMatchObject({ ok: true, detail: "not a Mac: Android emulators only" });
		expect(checkNamed(ctx, "ios")?.warning).toBeUndefined();
		const mac = await toolDoctor({ exitCode: 0, stdout: JSON.stringify({ os: "darwin", ...JSON.parse(stdout) }) });
		expect(checkNamed(mac.ctx, "ios")?.warning).toBe(true);
	});

	test.each<[ToolStatus, boolean]>([
		["warn", true],
		["ok", false],
	])("a Linux host's kvm row %p warns on android: %p", async (status, warns) => {
		const report = toolReport("ok", "ok", "ok");
		const doc: { checks: unknown[] } = JSON.parse(report.stdout);
		doc.checks.push({ name: "kvm", level: "optional", status, detail: "/dev/kvm is missing" });
		const { ctx, code } = await toolDoctor({ exitCode: 0, stdout: JSON.stringify(doc) });
		expect(code).toBe(0);
		expect(checkNamed(ctx, "android")?.warning).toBe(warns ? true : undefined);
		if (warns) {
			expect(checkNamed(ctx, "android")?.detail).toBe("/dev/kvm is missing — Android claims will fail");
		}
	});

	test("missing tools print warn lines in text mode", async () => {
		const { ctx, code } = await toolDoctor(toolReport("ok", "warn", "ok"), ["doctor", "mac"]);
		expect(code).toBe(0);
		expect(ctx.stdout.join("\n")).toMatch(/^! android +adb not found on the host/m);
		expect(ctx.stdout.join("\n")).toMatch(/^✓ ios +simctl available/m);
	});

	test("tools that cannot be read are warnings on both rows, never a silent ok", async () => {
		const unreadable = [
			{ exitCode: 2, stdout: "", stderr: "boom" },
			{ exitCode: 2, stdout: '{"error":{"code":"refused","message":"refused: doctor"}}' },
			{ exitCode: 0, stdout: '{"ok":true}' },
			{ exitCode: 0, stdout: '{"ok":true,"checks":[]}' },
			{ exitCode: 255, stdout: "", stderr: "ssh: connect to host mac port 22: Connection refused" },
		];
		for (const tools of unreadable) {
			const { ctx, code } = await toolDoctor(tools);
			expect(code).toBe(0);
			for (const name of ["ios", "android"]) {
				expect(checkNamed(ctx, name)).toMatchObject({ ok: true, warning: true });
				expect(checkNamed(ctx, name)?.detail).toContain("could not read the host's tools");
			}
		}
	});

	test("a host that refuses or breaks doctor --leases still fails", async () => {
		const ctx = context(
			["doctor", "mac", "--json"],
			hostExec({ exitCode: 2, stdout: JSON.stringify({ error: { code: "refused", message: "refused: doctor" } }) })
		);
		putHost(ctx.db, { name: "mac", ssh: { hostname: "mac" }, addedAt: 1 });
		expect(await run(ctx)).toBe(1);
		expect(JSON.parse(ctx.stdout.join("")).checks[1]).toMatchObject({
			name: "leases",
			ok: false,
			detail: "refused: doctor",
		});
	});
});

describe("warden host grant / revoke (on the host)", () => {
	const PUB = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAh3L5LzY7nqH3e7x5e0RgK4mTj9cH0zU0bAx5Xh7m1y warden:m1:chris";

	test("grant writes the forced-command line and the grant; revoke removes both", async () => {
		const ctx = context([]);
		const keys = join(ctx.cwd, "authorized_keys");
		writeFileSync(keys, "ssh-rsa AAAAother me@x\n");
		ctx.argv = ["grant", "--key", PUB, "--authorized-keys", keys, "--warden", "/u/me/.local/bin/warden", "--json"];
		expect(await run(ctx)).toBe(0);
		const out = JSON.parse(ctx.stdout.join(""));
		expect(out).toMatchObject({ machineId: "m1", user: "chris" });
		expect(getGrant(ctx.db, out.fingerprint)).toMatchObject({ machineId: "m1", user: "chris" });
		const text = readFileSync(keys, "utf8");
		expect(text).toContain("ssh-rsa AAAAother me@x\n");
		expect(text).toContain(
			`command="/u/me/.local/bin/warden __host-serve --key ${out.fingerprint}",restrict,port-forwarding`
		);
		ctx.argv = ["revoke", "--key", out.fingerprint, "--authorized-keys", keys];
		expect(await run(ctx)).toBe(0);
		expect(getGrant(ctx.db, out.fingerprint)).toBeUndefined();
		expect(readFileSync(keys, "utf8")).toBe("ssh-rsa AAAAother me@x\n");
	});

	test("grant saves this shell's tool env for the served warden, kept by revoke and a bare re-grant", async () => {
		const ctx = context([]);
		const keys = join(ctx.cwd, "authorized_keys");
		const grant = ["grant", "--key", PUB, "--authorized-keys", keys];
		ctx.env = { ...ctx.env, ANDROID_HOME: "/sdk", WARDEN_TOKEN: "secret" };
		ctx.argv = grant;
		expect(await run(ctx)).toBe(0);
		delete ctx.env.ANDROID_HOME;
		ctx.argv = ["revoke", "--key", PUB, "--authorized-keys", keys];
		expect(await run(ctx)).toBe(0);
		ctx.argv = grant;
		expect(await run(ctx)).toBe(0);
		expect(readHostEnv(ctx.env)).toEqual({ ANDROID_HOME: "/sdk" });
	});

	test("a second key for a granted machine id is refused; --replace revokes the old key first", async () => {
		const OTHER = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIBq9xZ1d2k7mWc0yL4p8rT6uV3nE5aS1fG2hJ7kQ0wPz warden:m1:sam";
		const ctx = context([]);
		const keys = join(ctx.cwd, "authorized_keys");
		ctx.argv = ["grant", "--key", PUB, "--authorized-keys", keys, "--json"];
		expect(await run(ctx)).toBe(0);
		const first = JSON.parse(ctx.stdout.join(""));
		ctx.argv = ["grant", "--key", OTHER, "--authorized-keys", keys, "--json"];
		expect(await run(ctx)).toBe(1);
		expect(ctx.stderr.join("\n")).toContain("--replace");
		expect(getGrant(ctx.db, first.fingerprint)).toBeDefined();
		const seen = ctx.stdout.length;
		ctx.argv = ["grant", "--key", OTHER, "--authorized-keys", keys, "--replace", "--json"];
		expect(await run(ctx)).toBe(0);
		const second = JSON.parse(ctx.stdout.slice(seen).join(""));
		expect(second).toMatchObject({ machineId: "m1", user: "sam", replaced: [first.fingerprint] });
		expect(getGrant(ctx.db, first.fingerprint)).toBeUndefined();
		const text = readFileSync(keys, "utf8");
		expect(text).not.toContain(first.fingerprint);
		expect(text).toContain(second.fingerprint);
	});

	test("--bare-android lets the key listen on 8081 too, and a later grant of the same key keeps that", async () => {
		const ctx = context([]);
		const keys = join(ctx.cwd, "authorized_keys");
		const grant = ["grant", "--key", PUB, "--authorized-keys", keys];
		ctx.argv = grant;
		expect(await run(ctx)).toBe(0);
		expect(readFileSync(keys, "utf8")).not.toContain(":8081");
		expect(readFileSync(keys, "utf8")).not.toContain("127.0.0.1:*");
		ctx.argv = [...grant, "--bare-android", "--json"];
		ctx.stdout.length = 0;
		expect(await run(ctx)).toBe(0);
		expect(JSON.parse(ctx.stdout.join(""))).toMatchObject({ bareAndroid: true });
		expect(readFileSync(keys, "utf8")).toContain('permitlisten="127.0.0.1:8081"');
		ctx.argv = [...grant, "--replace"];
		expect(await run(ctx)).toBe(0);
		expect(readFileSync(keys, "utf8")).toContain('permitlisten="127.0.0.1:8081"');
		expect(readFileSync(keys, "utf8").trim().split("\n")).toHaveLength(1);
	});

	test("a grant written before the ports were listed is re-written without its any-port rule", async () => {
		const ctx = context([]);
		const keys = join(ctx.cwd, "authorized_keys");
		const [type, blob, comment] = PUB.split(" ");
		writeFileSync(
			keys,
			`command="/w __host-serve --key SHA256:old",restrict,port-forwarding,permitopen="192.0.2.1:9",permitlisten="127.0.0.1:*" ${type} ${blob} ${comment}\n`
		);
		ctx.argv = ["grant", "--key", PUB, "--authorized-keys", keys];
		expect(await run(ctx)).toBe(0);
		const text = readFileSync(keys, "utf8");
		expect(text).not.toContain("127.0.0.1:*");
		expect(text).not.toContain(":8081");
		expect(text).toContain('permitlisten="127.0.0.1:8091"');
	});

	test("re-granting the same key needs no --replace", async () => {
		const ctx = context([]);
		const keys = join(ctx.cwd, "authorized_keys");
		ctx.argv = ["grant", "--key", PUB, "--authorized-keys", keys];
		expect(await run(ctx)).toBe(0);
		expect(await run(ctx)).toBe(0);
	});

	test("a key without a warden comment needs --machine and --user", async () => {
		const ctx = context(["grant", "--key", "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAh3 me@x"]);
		ctx.argv.push("--authorized-keys", join(ctx.cwd, "ak"));
		expect(await run(ctx)).toBe(1);
		expect(ctx.stderr.join("\n")).toContain("--machine");
	});
});
