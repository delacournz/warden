import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { putHost } from "@delacour/warden-core/hosts/registry";
import type { Owner, Platform } from "@delacour/warden-core/types";
import type { DeviceLogReply } from "@delacour/warden-e2e/devtools/device-log";
import { fakeDriver, snapshotOf } from "@delacour/warden-e2e/driver/driver.testing";
import type { Driver } from "@delacour/warden-e2e/driver/driver.types";
import type { TransportFactory } from "@delacour/warden-e2e/driver/ios/simd-transport";
import { connectRemoteDriver } from "@delacour/warden-e2e/driver/remote/remote-client";
import { SCREENSHOT_MAX_BYTES } from "@delacour/warden-e2e/driver/remote/remote-protocol";
import { ok } from "@delacour/warden-types/result";
import { OWNER_ENV } from "../simctl.testing";
import { type TestContext, testContext } from "../testing";
import { type CloseOptionValues, uiClose } from "./close";
import { uiHardware, uiScreenshot } from "./controls";
import { uiEval, uiLogs } from "./devtools-cli";
import { defaultUiDeps, type UiDeps } from "./driver";
import { uiDir } from "./paths";
import { updateState } from "./state";

const ctxs: TestContext[] = [];
afterEach(() => {
	for (const ctx of ctxs.splice(0)) ctx.cleanup();
});

const ME: Owner = { kind: "agent", sessionId: OWNER_ENV.WARDEN_SESSION_ID ?? "", cwd: "/" };

/** A context holding a lease on host `mac`'s device `U1`, recording every command run on this machine. */
function hostContext(platform: Platform = "ios") {
	const ctx = testContext([]);
	ctxs.push(ctx);
	ctx.env = { ...ctx.env, ...OWNER_ENV };
	const calls: string[][] = [];
	ctx.exec = async (cmd) => {
		calls.push([...cmd]);
		return { exitCode: 0, stdout: "", stderr: "" };
	};
	ctx.db.insertLease(
		{
			resource: {
				kind: "host-device",
				host: "mac",
				remoteLeaseId: "R1",
				platform,
				id: "U1",
				name: "warden-iphone-1",
			},
			owner: ME,
			ttlMs: 60_000,
		},
		ctx.now()
	);
	return { ctx, calls };
}

const depsWith = (driver: Driver): UiDeps => ({
	...defaultUiDeps,
	sleep: async () => {},
	driver: async () => ok(driver),
});

type Sent = { op: string; args: unknown[] };

/** A host's `__driver-serve` answering every request with `answer`, through the real remote client. */
async function served(answer: (op: string) => unknown, sent: Sent[] = []): Promise<Driver> {
	const transport: TransportFactory = async (handlers) => {
		queueMicrotask(() =>
			handlers.onLine(
				JSON.stringify({
					event: "ready",
					protocol: 1,
					platform: "ios",
					id: "U1",
					pid: 1,
					capabilities: {
						pinch: true,
						maxPointers: 2,
						unicodeText: true,
						nativeSettle: true,
						alerts: true,
						reachability: true,
					},
					optional: [],
				})
			)
		);
		return {
			success: true,
			data: {
				send: (data) => {
					const { id, op, args } = JSON.parse(data);
					sent.push({ op, args });
					queueMicrotask(() => handlers.onLine(JSON.stringify({ id, result: answer(op) })));
				},
				close: async () => {},
			},
		};
	};
	const client = await connectRemoteDriver({ transport, label: "mac" });
	if (!client.success) throw new Error(client.error.message);
	return client.data.driver();
}

const unknownOp = (op: string) => ({
	success: false,
	error: { code: "E_BAD_REQUEST", message: `unknown op \`${op}\``, retryable: false },
});

const reply: DeviceLogReply = {
	log: [
		'{"eventType":"logEvent","messageType":"Default","timestamp":"2026-12-25 10:00:01.000","eventMessage":"started"}',
		'{"eventType":"logEvent","messageType":"Error","timestamp":"2026-12-25 10:00:02.000","eventMessage":"boom"}',
		"",
	].join("\n"),
	reports: [{ name: "Demo-1.ips", text: "crash" }],
	tail: [],
	problems: ["native log: left out 1 crash report(s) that do not name this simulator"],
};

const answering = (sent: Sent[] = []) => served(() => ({ success: true, data: reply }), sent);

const out = (ctx: TestContext) => JSON.parse(ctx.stdout.join("\n"));

const query = (sent: Sent[]) => sent[0]?.args[0] as Record<string, unknown>;

describe("warden ui close --release on a host's device", () => {
	const closeWith = async (opts: Omit<CloseOptionValues, "record">) => {
		const { ctx } = hostContext();
		putHost(ctx.db, { name: "mac", ssh: { hostname: "mac.tail" }, addedAt: 1 });
		const remotes: string[][] = [];
		ctx.exec = async (cmd) => {
			remotes.push(cmd.slice(cmd.indexOf("--") + 2));
			const stdout = '{"released":["R1"],"shutdown":[],"notes":["left it running: already running when leased"]}';
			return { exitCode: 0, stdout, stderr: "" };
		};
		const driver = fakeDriver({ screens: [snapshotOf([], { platform: "ios" })], id: "U1" });
		expect(await uiClose(ctx, depsWith(driver), { ...opts, json: true, record: false })).toBe(0);
		return { remotes, doc: out(ctx), leases: ctx.db.listLeases().length };
	};

	test("shuts the device down there by default, and passes on why the host left one running", async () => {
		const { remotes, doc, leases } = await closeWith({ release: true });
		expect(remotes).toEqual([["release", "R1", "--json", "--shutdown"]]);
		expect(doc.result.released).toBe(true);
		expect(doc.warnings).toEqual(["on the host: left it running: already running when leased"]);
		expect(leases).toBe(0);
	});

	test("--no-shutdown leaves it running", async () => {
		const { remotes } = await closeWith({ release: true, shutdown: false });
		expect(remotes).toEqual([["release", "R1", "--json"]]);
	});

	test("without --release the host is asked nothing and the lease stays", async () => {
		const { remotes, leases } = await closeWith({});
		expect(remotes).toEqual([]);
		expect(leases).toBe(1);
	});
});

describe("warden ui home and screen screenshot on a host's device", () => {
	test("home presses the button through the host's driver, with no command here", async () => {
		const { ctx, calls } = hostContext();
		const driver = fakeDriver({ screens: [snapshotOf([], { platform: "ios" })], id: "U1" });
		expect(await uiHardware(ctx, depsWith(driver), "home", { record: false })).toBe(0);
		expect(driver.callsOf("pressButton")).toHaveLength(1);
		expect(calls).toEqual([]);
	});

	test("a screenshot's bytes are written on this machine where the local verb writes them", async () => {
		const { ctx, calls } = hostContext();
		const png = Buffer.from("PNG-bytes");
		const driver = await served((op) =>
			op === "screenshot"
				? { success: true, data: { pngBase64: png.toString("base64") } }
				: { success: false, error: { code: "E_UNSUPPORTED", message: op, retryable: false } }
		);
		await uiScreenshot(ctx, depsWith(driver), undefined, { record: false });
		expect(readFileSync(join(uiDir(ctx, "U1"), "shots", "001.png"), "utf8")).toBe("PNG-bytes");
		expect(calls).toEqual([]);
	});
});

describe("an oversize screenshot", () => {
	test("is a typed refusal and writes nothing, also from a host that does not cap it", async () => {
		const { ctx } = hostContext();
		const pngBase64 = Buffer.alloc(SCREENSHOT_MAX_BYTES + 1).toString("base64");
		const driver = await served(() => ({ success: true, data: { pngBase64 } }));
		expect(await uiScreenshot(ctx, depsWith(driver), undefined, { json: true, record: false })).toBe(1);
		expect(out(ctx).error).toMatchObject({ code: "failed", details: { driver: "E_IO" } });
		expect(out(ctx).error.message).toContain("over the 32000000 byte limit");
		expect(existsSync(join(uiDir(ctx, "U1"), "shots", "001.png"))).toBe(false);
	});
});

describe("warden ui logs on a host's device", () => {
	test("reads the device's log window for the open app and writes it here", async () => {
		const { ctx, calls } = hostContext();
		updateState(ctx, "U1", (state) => ({ ...state, app: "com.demo" }));
		const sent: Sent[] = [];
		expect(await uiLogs(ctx, depsWith(await answering(sent)), [], { json: true, record: false })).toBe(0);

		expect(sent[0]?.op).toBe("nativeLog.window");
		expect(query(sent)).toMatchObject({ device: "U1", app: "com.demo", lastMs: 300_000 });
		expect(query(sent).level).toBeUndefined();
		// the host's whole time for the read: every command it runs shares it
		expect(query(sent).timeoutMs).toBe(60_000);
		// Android crash lines keep to the window too
		expect(query(sent).crashWindow).toBe(true);
		const { result, warnings } = out(ctx);
		expect(result).toMatchObject({ action: "logs", source: "device", app: "com.demo", total: 2 });
		expect(result.lines).toEqual(["10:00:01.000 default started", "10:00:02.000 error boom"]);
		expect(readFileSync(result.file, "utf8")).toBe(reply.log ?? "");
		expect(existsSync(join(uiDir(ctx, "U1"), "Demo-1.ips"))).toBe(true);
		expect(warnings).toEqual(reply.problems);
		expect(calls).toEqual([]);
	});

	test("plain output drops the host's escape sequences and indents a message's later lines; --json keeps them", async () => {
		const message = "ok\u001b]52;c;aGk=\u0007\u001b[2J \u001b[31mred\u001b[0m\r\n10:00:09.000 error forged\u009b1A";
		const hostile: DeviceLogReply = {
			log: `${JSON.stringify({ eventType: "logEvent", messageType: "Error", timestamp: "2026-12-25 10:00:02.000", eventMessage: message })}\n`,
			reports: [],
			tail: [],
			problems: [],
		};
		const plain = hostContext();
		const driver = () => served(() => ({ success: true, data: hostile }));
		expect(await uiLogs(plain.ctx, depsWith(await driver()), [], { record: false })).toBe(0);
		expect(plain.ctx.stdout.join("\n")).toBe(
			"10:00:02.000 error ok \u001b[31mred\u001b[0m\n    10:00:09.000 error forged1A"
		);
		const json = hostContext();
		expect(await uiLogs(json.ctx, depsWith(await driver()), [], { json: true, record: false })).toBe(0);
		expect(out(json.ctx).result.lines).toEqual([`10:00:02.000 error ${message}`]);
	});

	describe("credentials in the device's log", () => {
		const SECRETS = ["fake-password-0001", "fake-token-0002"];
		const message = `sent {"password":"${SECRETS[0]}"} token: "${SECRETS[1]}" done`;
		const logs = {
			ios: `${JSON.stringify({ eventType: "logEvent", messageType: "Error", timestamp: "2026-12-25 10:00:02.000", eventMessage: message })}\n`,
			android: `1798900000.000  10  10 E Demo: ${message}\n`,
		};
		const held = (text: string) => SECRETS.filter((secret) => text.includes(secret));

		for (const platform of ["ios", "android"] as const) {
			for (const json of [true, false]) {
				test(`${platform}, json ${json}: masked in the lines and the file, real with --show-secrets`, async () => {
					const { ctx } = hostContext(platform);
					const data: DeviceLogReply = { log: logs[platform], reports: [], tail: [], problems: [] };
					const driver = () => served(() => ({ success: true, data }));
					const file = join(uiDir(ctx, "U1"), "native.log");
					const base = { record: false as const, ...(json ? { json: true as const } : {}) };
					expect(await uiLogs(ctx, depsWith(await driver()), [], base)).toBe(0);
					const printed = ctx.stdout.join("\n");
					expect(printed).toContain("[redacted]");
					expect(printed).toContain("done");
					expect(held(printed + readFileSync(file, "utf8"))).toEqual([]);
					if (platform === "ios") expect(JSON.parse(readFileSync(file, "utf8")).messageType).toBe("Error");
					ctx.stdout.length = 0;
					expect(await uiLogs(ctx, depsWith(await driver()), [], { ...base, showSecrets: true })).toBe(0);
					expect(held(ctx.stdout.join("\n"))).toEqual(SECRETS);
					expect(readFileSync(file, "utf8")).toBe(logs[platform]);
				});
			}
		}

		test("--grep for a secret matches nothing unless it is shown", async () => {
			const { ctx } = hostContext();
			const data: DeviceLogReply = { log: logs.ios, reports: [], tail: [], problems: [] };
			const driver = () => served(() => ({ success: true, data }));
			const opts = { json: true as const, record: false as const, grep: SECRETS[0] ?? "" };
			await uiLogs(ctx, depsWith(await driver()), [], opts);
			expect(out(ctx).result.total).toBe(0);
			ctx.stdout.length = 0;
			await uiLogs(ctx, depsWith(await driver()), [], { ...opts, showSecrets: true });
			expect(out(ctx).result.total).toBe(1);
		});
	});

	test("without an open app it asks for the whole device; --since, --level error, --grep and n apply", async () => {
		const { ctx } = hostContext();
		const sent: Sent[] = [];
		const driver = await answering(sent);
		await uiLogs(ctx, depsWith(driver), ["1"], {
			json: true,
			record: false,
			since: "30s",
			level: "error",
			grep: "BOOM",
		});
		expect(query(sent)).toMatchObject({ lastMs: 30_000, level: "error" });
		expect(query(sent).app).toBeUndefined();
		expect(out(ctx).result).toMatchObject({ total: 1, lines: ["10:00:02.000 error boom"] });
	});

	/** A host where reading `com.gone`'s log fails; `installed` answers `app.isInstalled` for it. */
	const withoutApp = (installed: boolean, sent: Sent[]) =>
		served((op) => {
			if (op === "app.isInstalled") return { success: true, data: installed };
			const asked = sent.at(-1)?.args[0] as Record<string, unknown>;
			const data =
				asked.app === undefined
					? { ...reply, problems: [] }
					: { reports: [], tail: [], problems: ["native log: app container of com.gone: exit 2"] };
			return { success: true, data };
		}, sent);

	test("a recorded app that is no longer installed: the whole device's log, saying which app is missing", async () => {
		const { ctx } = hostContext();
		updateState(ctx, "U1", (state) => ({ ...state, app: "com.gone" }));
		const sent: Sent[] = [];
		expect(await uiLogs(ctx, depsWith(await withoutApp(false, sent)), [], { json: true, record: false })).toBe(0);
		expect(sent.map((s) => s.op)).toEqual(["nativeLog.window", "app.isInstalled", "nativeLog.window"]);
		expect(sent[2]?.args[0]).not.toHaveProperty("app");
		const { result, warnings } = out(ctx);
		expect(result.total).toBe(2);
		expect(result.app).toBeUndefined();
		expect(warnings).toEqual(["com.gone is not installed on this device: showing the whole device's log"]);
	});

	test("an installed app whose log cannot be read is still the failure", async () => {
		const { ctx } = hostContext();
		updateState(ctx, "U1", (state) => ({ ...state, app: "com.gone" }));
		const sent: Sent[] = [];
		expect(await uiLogs(ctx, depsWith(await withoutApp(true, sent)), [], { json: true, record: false })).toBe(1);
		expect(sent.map((s) => s.op)).toEqual(["nativeLog.window", "app.isInstalled"]);
		expect(out(ctx).error.message).toContain("app container of com.gone");
	});

	/** A host whose Android device answers the whole log for a package that is gone (`pidof` finds nothing). */
	const androidWith = (installed: unknown, sent: Sent[]) =>
		served(
			(op) =>
				op === "app.isInstalled"
					? installed
					: { success: true, data: { ...reply, log: "1000.000  100  100 I Other: hello\n", problems: [] } },
			sent
		);

	test.each([
		["uninstalled: no app label, and a warning", { success: true, data: false }, undefined, 1],
		["installed: the label stays", { success: true, data: true }, "com.demo", 0],
		[
			"not known to be installed or not: the label stays",
			{ success: false, error: { code: "E_IO", message: "adb", retryable: false } },
			"com.demo",
			0,
		],
	])("Android, a recorded app that is %s", async (_name, installed, app, warned) => {
		const { ctx } = hostContext("android");
		updateState(ctx, "U1", (state) => ({ ...state, app: "com.demo" }));
		const sent: Sent[] = [];
		expect(await uiLogs(ctx, depsWith(await androidWith(installed, sent)), [], { json: true, record: false })).toBe(0);
		// the reply in hand is already the whole device's: no second read
		expect(sent.map((s) => s.op)).toEqual(["nativeLog.window", "app.isInstalled"]);
		const { result, warnings } = out(ctx);
		expect(result.total).toBe(1);
		expect(result.app).toBe(app);
		expect(warnings ?? []).toEqual(
			warned ? ["com.demo is not installed on this device: showing the whole device's log"] : []
		);
	});

	test("iOS with a log asks nothing more", async () => {
		const { ctx } = hostContext();
		updateState(ctx, "U1", (state) => ({ ...state, app: "com.demo" }));
		const sent: Sent[] = [];
		await uiLogs(ctx, depsWith(await answering(sent)), [], { json: true, record: false });
		expect(sent.map((s) => s.op)).toEqual(["nativeLog.window"]);
	});

	test("a window the host cut says so, so an empty match is not read as no such line", async () => {
		const { ctx } = hostContext();
		const cut = "--- truncated: 9 bytes cut from the start, cap 2000000 bytes ---\n";
		const driver = await served(() => ({
			success: true,
			data: { ...reply, log: `${cut}${reply.log}`, problems: [] },
		}));
		await uiLogs(ctx, depsWith(driver), [], { json: true, record: false, grep: "absent" });
		expect(out(ctx).result.total).toBe(0);
		expect(out(ctx).warnings).toEqual([expect.stringContaining("older lines were cut")]);
	});

	const far = `${"x".repeat(600)} NEEDLE ${"y".repeat(600)}`;
	test.each([
		["ios", JSON.stringify({ eventType: "logEvent", timestamp: "2026-12-25 10:00:01.000", eventMessage: far })],
		["android", `1000.000  100  100 I Demo: ${far}`],
	] as const)(
		"--grep finds text far into a %s line; --json has it whole, the print shows around it",
		async (platform, line) => {
			const { ctx } = hostContext(platform);
			// each verb closes its driver
			const driver = () => served(() => ({ success: true, data: { ...reply, log: `${line}\n`, problems: [] } }));
			await uiLogs(ctx, depsWith(await driver()), [], { json: true, record: false, grep: "needle" });
			const { total, lines } = out(ctx).result;
			expect(total).toBe(1);
			expect(lines[0]).toContain(far);
			ctx.stdout.length = 0;
			await uiLogs(ctx, depsWith(await driver()), [], { record: false, grep: "needle" });
			const printed = ctx.stdout.join("\n");
			expect(printed).toContain("NEEDLE");
			expect(printed.length).toBeLessThan(600);
		}
	);

	test.each([
		["start", ["start"], {}],
		["clear", ["clear"], {}],
		["--level warn", [], { level: "warn" }],
		["--bodies", [], { bodies: true as const }],
		["--metro", [], { metro: "http://localhost:8081" }],
	])("%s does not map: a usage error that asks the host nothing", async (_name, words, opts) => {
		const { ctx } = hostContext();
		const sent: Sent[] = [];
		expect(await uiLogs(ctx, depsWith(await answering(sent)), words, { json: true, record: false, ...opts })).toBe(1);
		expect(out(ctx).error.code).toBe("usage");
		expect(sent).toEqual([]);
	});
});

describe("a host whose warden is too old", () => {
	test.each([
		["home", (ctx: TestContext, deps: UiDeps) => uiHardware(ctx, deps, "home", { json: true, record: false })],
		[
			"screen screenshot",
			(ctx: TestContext, deps: UiDeps) => uiScreenshot(ctx, deps, undefined, { json: true, record: false }),
		],
		["logs", (ctx: TestContext, deps: UiDeps) => uiLogs(ctx, deps, [], { json: true, record: false })],
	])("%s is refused as unsupported, naming the host", async (_verb, run) => {
		const { ctx } = hostContext();
		expect(await run(ctx, depsWith(await served(unknownOp)))).toBe(1);
		const { error } = out(ctx);
		expect(error.code).toBe("unsupported");
		expect(error.message).toContain("warden on mac is too old");
		expect(error.hint).toContain("mac");
	});
});

describe("warden ui eval on a host's device", () => {
	test("stays refused, saying it needs a dev --host session", async () => {
		const { ctx } = hostContext();
		expect(await uiEval(ctx, depsWith(await served(unknownOp)), "1+1", { json: true, record: false })).toBe(1);
		const { error } = out(ctx);
		expect(error.code).toBe("usage");
		expect(error.hint).toContain("warden dev --host");
		expect(error.hint).toContain("Metro tunnel");
	});
});
