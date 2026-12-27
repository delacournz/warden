import { describe, expect, test } from "bun:test";
import type { RequestOwner } from "./request-owner";
import type { ToolDef } from "./tools";
import { type UiRun, uiTools } from "./ui-tools";

type Call = string[];

/** A fake `warden ui` runner: records each argv and answers with the given envelope. */
function fakeRun(answer: (argv: string[]) => { exitCode: number; stdout: string }) {
	const calls: Call[] = [];
	const run: UiRun = async (argv) => {
		calls.push(argv);
		return answer(argv);
	};
	return { calls, run };
}

const okEnvelope = (command: string, result: unknown) =>
	JSON.stringify({
		ok: true,
		schemaVersion: 1,
		command,
		device: { udid: "SIM-1", platform: "ios" },
		durationMs: 3,
		result,
	});

function byName(tools: readonly ToolDef[], name: string): ToolDef {
	const found = tools.find((t) => t.name === name);
	if (!found) throw new Error(`no tool ${name}`);
	return found;
}

const env = {};
const owner: RequestOwner = { kind: "session", sessionId: "s1" };

describe("ui tools", () => {
	test("serves the UI verbs an agent drives a screen with", () => {
		const names = uiTools(fakeRun(() => ({ exitCode: 0, stdout: "{}" })).run).map((t) => t.name);
		expect(names).toEqual([
			"ui_snapshot",
			"ui_find",
			"ui_open",
			"ui_press",
			"ui_fill",
			"ui_scroll",
			"ui_wait",
			"ui_close",
		]);
	});

	test("ui_snapshot runs `warden ui snapshot -i --json` and returns the envelope", async () => {
		const fake = fakeRun(() => ({ exitCode: 0, stdout: okEnvelope("snapshot", { elements: [] }) }));
		const result = await byName(uiTools(fake.run), "ui_snapshot").run(env, {}, owner);
		expect(fake.calls).toEqual([["snapshot", "-i", "--json"]]);
		expect(result).toEqual({
			success: true,
			data: {
				ok: true,
				schemaVersion: 1,
				command: "snapshot",
				device: { udid: "SIM-1", platform: "ios" },
				durationMs: 3,
				result: { elements: [] },
			},
		});
	});

	test("device flags pass through: udid, platform, claim, timeoutMs", async () => {
		const fake = fakeRun(() => ({ exitCode: 0, stdout: okEnvelope("snapshot", {}) }));
		await byName(uiTools(fake.run), "ui_snapshot").run(
			env,
			{
				interactive: false,
				all: true,
				udid: "SIM-9",
				platform: "android",
				claim: true,
				timeoutMs: 9000,
			},
			owner
		);
		expect(fake.calls).toEqual([
			["snapshot", "--all", "--udid", "SIM-9", "--platform", "android", "--claim", "--timeout", "9000", "--json"],
		]);
	});

	test("positional text goes after `--`, so a value starting with - is never read as a flag", async () => {
		const fake = fakeRun((argv) => ({ exitCode: 0, stdout: okEnvelope(argv[0] ?? "", {}) }));
		const tools = uiTools(fake.run);
		await byName(tools, "ui_fill").run(env, { target: "id=email", text: "-x@y.co", secure: true }, owner);
		await byName(tools, "ui_press").run(env, { target: "text=Sign in" }, owner);
		await byName(tools, "ui_find").run(env, { selector: "role=button" }, owner);
		await byName(tools, "ui_open").run(env, { target: "com.example.app", relaunch: true }, owner);
		expect(fake.calls).toEqual([
			["fill", "--secure", "--json", "--", "id=email", "-x@y.co"],
			["press", "--json", "--", "text=Sign in"],
			["find", "--json", "--", "role=button"],
			["open", "--relaunch", "--json", "--", "com.example.app"],
		]);
	});

	test("ui_scroll, ui_wait and ui_close map their options", async () => {
		const fake = fakeRun((argv) => ({ exitCode: 0, stdout: okEnvelope(argv[0] ?? "", {}) }));
		const tools = uiTools(fake.run);
		await byName(tools, "ui_scroll").run(env, { direction: "down", until: "id=footer", max: 5 }, owner);
		await byName(tools, "ui_wait").run(env, { for: "visible", value: "text=Welcome" }, owner);
		await byName(tools, "ui_wait").run(env, { for: "absent", value: "id=spinner" }, owner);
		await byName(tools, "ui_wait").run(env, { for: "stable" }, owner);
		await byName(tools, "ui_close").run(env, { release: true }, owner);
		expect(fake.calls).toEqual([
			["scroll", "--until", "id=footer", "--max", "5", "--json", "--", "down"],
			["wait", "--json", "--", "text=Welcome"],
			["wait", "--json", "--", "absent", "id=spinner"],
			["wait", "--json", "--", "stable"],
			["close", "--release", "--json"],
		]);
	});

	test("a failure envelope becomes a tool error with its code and hint", async () => {
		const fake = fakeRun(() => ({
			exitCode: 2,
			stdout: JSON.stringify({
				ok: false,
				schemaVersion: 1,
				command: "snapshot",
				error: { code: "device_not_leased", message: "no device leased", hint: "pass claim: true" },
			}),
		}));
		const result = await byName(uiTools(fake.run), "ui_snapshot").run(env, {}, owner);
		expect(result).toEqual({
			success: false,
			error: { code: "device_not_leased", message: "no device leased", hint: "pass claim: true" },
		});
	});

	test("output that is not one JSON document is an internal error naming the exit code", async () => {
		const fake = fakeRun(() => ({ exitCode: 1, stdout: "error: unknown option '--bogus'" }));
		const result = await byName(uiTools(fake.run), "ui_snapshot").run(env, {}, owner);
		expect(result.success).toBe(false);
		if (result.success) return;
		expect(result.error.code).toBe("internal");
		expect(result.error.message).toContain("exit 1");
	});
});
