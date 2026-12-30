import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync } from "node:fs";
import { createHostCommand } from "../commands/host";
import { fakeExec, type TestContext, testContext } from "../testing";
import { readEnrollment, saveEnrollment, writeCredential } from "./enroll-store";
import { saveStatSent } from "./policy";
import { installService } from "./service";
import { autoLoginCheck, remoteLoginCheck, sleepCheck, tailnetCheck, updatesCheck } from "./service-doctor";
import { NO_RECORD } from "./update-record";

const PMSET_SLEEPS = `System-wide power settings:
Currently in use:
 standby              1
 disksleep            10
 sleep                1 (sleep prevented by sharingd, coreaudiod)
 displaysleep         30
`;
const PMSET_NEVER = `Currently in use:
 disksleep            10
 sleep                0
 displaysleep         10
`;
const PMSET_DISABLED = `System-wide power settings:
 SleepDisabled		1
Currently in use:
 sleep                1
`;
const DISABLED_ON = `disabled services = {\n\t\t"com.apple.ftpd" => disabled\n\t\t"com.openssh.sshd" => enabled\n\t}`;
const DISABLED_OFF = `disabled services = {\n\t\t"com.openssh.sshd" => disabled\n\t}`;

describe("checks from fixtures", () => {
	test("sleep", () => {
		expect(sleepCheck({ exitCode: 0, stdout: PMSET_SLEEPS, stderr: "" })).toMatchObject({
			ok: true,
			warning: true,
			detail: expect.stringContaining("sleeps after 1 min"),
		});
		expect(sleepCheck({ exitCode: 0, stdout: PMSET_NEVER, stderr: "" })).toEqual({
			name: "sleep",
			ok: true,
			detail: "never sleeps",
		});
		expect(sleepCheck({ exitCode: 0, stdout: PMSET_DISABLED, stderr: "" })).toMatchObject({ detail: "sleep disabled" });
		expect(sleepCheck({ exitCode: 1, stdout: "", stderr: "x" })).toMatchObject({ warning: true });
	});

	test("auto-login", () => {
		expect(autoLoginCheck({ exitCode: 0, stdout: "runner\n", stderr: "" })).toEqual({
			name: "auto-login",
			ok: true,
			detail: "on",
		});
		expect(autoLoginCheck({ exitCode: 1, stdout: "", stderr: "does not exist" })).toMatchObject({
			warning: true,
			detail: expect.stringContaining("after a restart"),
		});
	});

	test("Remote Login", () => {
		expect(remoteLoginCheck({ exitCode: 0, stdout: DISABLED_ON, stderr: "" })).toMatchObject({
			warning: true,
			detail: expect.stringContaining("Remote Login (ssh) is on"),
		});
		expect(remoteLoginCheck({ exitCode: 0, stdout: DISABLED_OFF, stderr: "" })).toEqual({
			name: "remote-login",
			ok: true,
			detail: "off",
		});
		expect(remoteLoginCheck({ exitCode: 0, stdout: "disabled services = {\n}", stderr: "" })).toMatchObject({
			ok: true,
			detail: "off",
		});
	});
});

describe("the tailnet check", () => {
	const up = { kind: "up", ip: "100.101.102.103" } as const;
	const on = { listening: true, port: 47_600, problem: null } as const;

	test("not Tailscale only: never a failure or a warning", () => {
		for (const found of [up, { kind: "down" }, { kind: "not-installed" }, { kind: "unknown" }] as const) {
			const check = tailnetCheck(false, found, undefined);
			expect(check.ok).toBe(true);
			expect(check.warning).toBeUndefined();
		}
	});

	test("Tailscale only: says what keeps laptops out", () => {
		expect(tailnetCheck(true, up, on)).toEqual({
			name: "tailnet",
			ok: true,
			detail: "Tailscale only, listening on 100.101.102.103:47600",
		});
		expect(tailnetCheck(true, { kind: "down" }, on)).toMatchObject({ ok: false });
		expect(tailnetCheck(true, { kind: "not-installed" }, on)).toMatchObject({ ok: false });
		expect(tailnetCheck(true, { kind: "unknown" }, on)).toMatchObject({ ok: true, warning: true });
		expect(tailnetCheck(true, up, { ...on, listening: false, problem: "cannot-listen" })).toMatchObject({
			ok: false,
			detail: expect.stringContaining("WARDEN_DIRECT_PORT"),
		});
		expect(tailnetCheck(true, up, undefined)).toMatchObject({ ok: false });
	});
});

const ctxs: TestContext[] = [];
afterEach(() => {
	for (const ctx of ctxs.splice(0)) ctx.cleanup();
});

describe("warden host doctor (no name)", () => {
	function enrolled(exec: ReturnType<typeof fakeExec>): TestContext {
		const ctx = testContext(["doctor", "--json"], { exec, os: "darwin" });
		ctxs.push(ctx);
		writeCredential(ctx.env, "whc_abcdefgh123");
		saveEnrollment(ctx, {
			hostId: "host_1",
			organizationId: "org_1",
			apiUrl: "https://api.example.test",
			relayUrl: "wss://relay.example.test",
			enrolledAt: 1,
		});
		installService({ env: ctx.env, exec, uid: 501 }, ["/usr/local/bin/warden"]);
		return ctx;
	}
	const deps = { enroll: { uid: 501 } };

	test("service running + warnings: exit 0, warnings in checks, no secret printed", async () => {
		const ctx = enrolled(
			fakeExec([
				["launchctl print-disabled", { stdout: DISABLED_ON }],
				["launchctl print", { stdout: "\tstate = running\n\tpid = 12\n" }],
				["pmset -g", { stdout: PMSET_SLEEPS }],
				["defaults read", { exitCode: 1, stderr: "does not exist" }],
			])
		);
		expect(await createHostCommand(deps).run(ctx)).toBe(0);
		const doc = JSON.parse(ctx.stdout.join(""));
		expect(doc.ok).toBe(true);
		const byName = Object.fromEntries(doc.checks.map((c: { name: string }) => [c.name, c]));
		expect(byName.enrollment).toMatchObject({ ok: true, detail: expect.stringContaining("host_1") });
		expect(byName.service).toMatchObject({ ok: true, detail: "running (pid 12)" });
		expect(byName.uplink).toMatchObject({
			ok: true,
			warning: true,
			detail: expect.stringContaining("no stat sent yet"),
		});
		expect(byName.sleep).toMatchObject({ warning: true });
		expect(byName["auto-login"]).toMatchObject({ warning: true });
		expect(byName["remote-login"]).toMatchObject({ warning: true });
		expect(ctx.stdout.join("")).not.toContain("whc_");
	});

	test("the uplink line says when the uplink last sent a stat", async () => {
		const ctx = enrolled(
			fakeExec([
				["launchctl print-disabled", { stdout: DISABLED_OFF }],
				["launchctl print", { stdout: "\tstate = running\n\tpid = 12\n" }],
				["pmset -g", { stdout: PMSET_NEVER }],
				["defaults read", { stdout: "runner\n" }],
			])
		);
		saveStatSent(ctx.store(), ctx.now() - 20_000);
		expect(await createHostCommand(deps).run(ctx)).toBe(0);
		const doc = JSON.parse(ctx.stdout.join(""));
		const uplink = doc.checks.find((c: { name: string }) => c.name === "uplink");
		expect(uplink).toEqual({ name: "uplink", ok: true, detail: "last stat sent 20s ago" });
	});

	test("enrolled --no-service with a hand-run uplink: the last stat is reported and the doctor passes", async () => {
		const exec = fakeExec([
			["launchctl print-disabled", { stdout: DISABLED_OFF }],
			["launchctl print", { exitCode: 113 }],
			["pmset -g", { stdout: PMSET_NEVER }],
			["defaults read", { stdout: "runner\n" }],
		]);
		const ctx = testContext(["doctor", "--json"], { exec, os: "darwin" });
		ctxs.push(ctx);
		writeCredential(ctx.env, "whc_abcdefgh123");
		saveEnrollment(ctx, {
			hostId: "host_1",
			organizationId: "org_1",
			apiUrl: "https://api.example.test",
			relayUrl: "wss://relay.example.test",
			enrolledAt: 1,
		});
		saveStatSent(ctx.store(), ctx.now() - 5_000);
		expect(await createHostCommand(deps).run(ctx)).toBe(0);
		const doc = JSON.parse(ctx.stdout.join(""));
		const byName = Object.fromEntries(doc.checks.map((c: { name: string }) => [c.name, c]));
		expect(byName.service).toMatchObject({ ok: true, warning: true, detail: expect.stringContaining("not installed") });
		expect(byName.uplink).toEqual({ name: "uplink", ok: true, detail: "last stat sent 5s ago" });
	});

	test("a stat older than the relay's offline window fails the uplink check, with what to run", async () => {
		const ctx = enrolled(
			fakeExec([
				["launchctl print-disabled", { stdout: DISABLED_OFF }],
				["launchctl print", { stdout: "\tstate = running\n\tpid = 12\n" }],
				["pmset -g", { stdout: PMSET_NEVER }],
				["defaults read", { stdout: "runner\n" }],
			])
		);
		saveStatSent(ctx.store(), ctx.now() - 300_000);
		expect(await createHostCommand(deps).run(ctx)).toBe(1);
		const doc = JSON.parse(ctx.stdout.join(""));
		const uplink = doc.checks.find((c: { name: string }) => c.name === "uplink");
		expect(uplink).toMatchObject({ ok: false });
		expect(String(uplink?.detail)).toContain("last stat sent 300s ago");
		expect(String(uplink?.detail)).toContain("warden host service start");
	});

	test("a hint can be followed without reading the detail", async () => {
		const ctx = enrolled(
			fakeExec([
				["launchctl print-disabled", { stdout: DISABLED_ON }],
				["", {}],
			])
		);
		const file = String(readEnrollment(ctx)?.tokenFile);
		chmodSync(file, 0o644);
		expect(await createHostCommand(deps).run(ctx)).toBe(1);
		const { checks } = JSON.parse(ctx.stdout.join(""));
		const hint = (name: string) => checks.find((c: { name: string }) => c.name === name)?.hint;
		expect(hint("enrollment")).toBe(`chmod 600 ${file}`);
		expect(hint("remote-login")).toStartWith("turn it off unless you use it");
	});

	test("Linux: the uplink line, the systemd unit and its own checks, none of the Mac's", async () => {
		const ctx = testContext(["doctor", "--json"], { exec: fakeExec([["", {}]]), os: "linux" });
		ctxs.push(ctx);
		writeCredential(ctx.env, "whc_abcdefgh123");
		saveEnrollment(ctx, {
			hostId: "host_1",
			organizationId: "org_1",
			apiUrl: "https://api.example.test",
			relayUrl: "wss://relay.example.test",
			enrolledAt: 1,
		});
		saveStatSent(ctx.store(), ctx.now() - 1_000);
		expect(await createHostCommand(deps).run(ctx)).toBe(0);
		const doc = JSON.parse(ctx.stdout.join(""));
		expect(doc.checks.map((c: { name: string }) => c.name)).toEqual([
			"enrollment",
			"uplink",
			"tailnet",
			"updates",
			"service",
			"android-emulator",
			"start-at-boot",
		]);
	});

	test("service not running fails the doctor", async () => {
		const ctx = enrolled(
			fakeExec([
				["launchctl print-disabled", { stdout: DISABLED_OFF }],
				["launchctl print", { exitCode: 113 }],
				["pmset -g", { stdout: PMSET_NEVER }],
				["defaults read", { stdout: "runner\n" }],
			])
		);
		expect(await createHostCommand(deps).run(ctx)).toBe(1);
		const doc = JSON.parse(ctx.stdout.join(""));
		expect(doc.ok).toBe(false);
		expect(doc.checks.find((c: { name: string }) => c.name === "service")).toMatchObject({ ok: false });
	});

	test("not enrolled fails with what to run", async () => {
		const ctx = testContext(["doctor"], { exec: fakeExec([["", {}]]), os: "darwin" });
		ctxs.push(ctx);
		expect(await createHostCommand(deps).run(ctx)).toBe(1);
		expect([...ctx.stdout, ...ctx.stderr].join("\n")).toContain("warden host enroll");
	});
});

describe("the runner's own updates", () => {
	const here = { offHere: false, policy: true };

	test("up to date, waiting and turned off are fine", () => {
		expect(updatesCheck({ ...NO_RECORD, checkedAt: 1 }, here)).toEqual({
			name: "updates",
			ok: true,
			detail: "on, up to date",
		});
		const waiting = updatesCheck({ ...NO_RECORD, state: "waiting", latest: "9.9.9" }, here);
		expect(waiting).toEqual({ name: "updates", ok: true, detail: expect.stringContaining("9.9.9 is ready") });
		const off = updatesCheck({ ...NO_RECORD, state: "failed", reason: "install" }, { ...here, offHere: true });
		expect(off).toEqual({ name: "updates", ok: true, detail: expect.stringContaining("off on this machine") });
	});

	test("a failed update, or an install that cannot update itself, warns and never fails", () => {
		const failed = updatesCheck({ ...NO_RECORD, state: "failed", reason: "integrity" }, here);
		expect(failed).toMatchObject({
			ok: true,
			warning: true,
			detail: expect.stringContaining("the last update failed"),
		});
		const unsupported = updatesCheck({ ...NO_RECORD, state: "unsupported", reason: "install-kind" }, here);
		expect(unsupported).toMatchObject({
			ok: true,
			warning: true,
			detail: expect.stringContaining("run warden update"),
		});
	});
});
