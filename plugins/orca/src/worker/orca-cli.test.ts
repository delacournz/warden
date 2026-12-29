import { describe, expect, test } from "bun:test";
import type { ExecResult } from "../exec";
import { createOrcaCli, findOrca } from "./orca-cli";
import { fakeExec } from "./testing";

const BUNDLED = "/Applications/Orca.app/Contents/Resources/bin/orca";

describe("findOrca", () => {
	const find = (files: string[], configured = "") =>
		findOrca({ env: { PATH: "/usr/bin:/p" }, isFile: (path) => files.includes(path), configured });

	test("the setting, then Orca.app, then PATH", () => {
		expect(find(["/mine/orca", BUNDLED], "/mine/orca")).toBe("/mine/orca");
		expect(find([BUNDLED, "/p/orca"])).toBe(BUNDLED);
		expect(find(["/p/orca"])).toBe("/p/orca");
		expect(find([])).toBeUndefined();
	});

	test("a wrong setting is not replaced by another orca", () => {
		expect(find([BUNDLED], "/gone/orca")).toBeUndefined();
	});
});

describe("createOrcaCli", () => {
	const workspace = { workspaceId: "repo::/w/my app", workspacePath: "/w/my app" };
	const target = { deviceId: "UDID-1", ...workspace };
	const cli = (answers: Record<string, Partial<ExecResult>>, calls: string[] = []) =>
		createOrcaCli({ exec: fakeExec(answers, calls), env: {}, orca: () => "orca" });
	const json = (value: object) => ({ stdout: JSON.stringify(value) });

	test("attach and detach name the device and the workspace, and never shut down", async () => {
		const calls: string[] = [];
		const orca = cli({ attach: json({ ok: true, result: { attached: true } }), kill: json({ ok: true }) }, calls);
		expect(await orca.attach(target, { focus: false })).toEqual({ success: true, data: null });
		expect(await orca.detach(target)).toEqual({ success: true, data: null });
		expect(calls).toEqual([
			"orca emulator attach UDID-1 --worktree path:/w/my app --json",
			"orca emulator kill --device UDID-1 --worktree path:/w/my app --json",
		]);
		expect(calls.join(" ")).not.toMatch(/--focus|shutdown/);
	});

	test("only an attach a person asked for brings the tab to the front", async () => {
		const calls: string[] = [];
		await cli({ attach: json({ ok: true, result: { attached: true } }) }, calls).attach(target, { focus: true });
		expect(calls).toEqual(["orca emulator attach UDID-1 --worktree path:/w/my app --focus --json"]);
	});

	test("a workspace is named by the id Orca gives it: no path finds a folder workspace", async () => {
		const calls: string[] = [];
		const orca = cli({}, calls);
		for (const workspaceId of ["identity:wt2:local:1", "folder:2"]) {
			await orca.attachedDevices({ workspaceId, workspacePath: "/w/f" });
		}
		expect(calls).toEqual([
			"orca emulator list --worktree identity:wt2:local:1 --json",
			"orca emulator list --worktree folder:2 --json",
		]);
	});

	test("a refusal carries Orca's message, whatever the exit code", async () => {
		const refused = json({ ok: false, error: { code: "emulator_disabled", message: "Mobile Emulator is disabled." } });
		for (const code of [0, 1]) {
			expect(await cli({ attach: { ...refused, code } }).attach(target, { focus: false })).toEqual({
				success: false,
				error: { code: "orca-failed", message: "Mobile Emulator is disabled." },
				unanswered: false,
			});
		}
	});

	test("an attach that connected nothing is a failure", async () => {
		const answer = json({ ok: true, result: { attached: false } });
		expect(await cli({ attach: answer }).attach(target, { focus: false })).toMatchObject({
			success: false,
			unanswered: false,
		});
	});

	test("an attach killed before it answered may still finish in Orca", async () => {
		const killed = { code: 124, stderr: "no answer within 60000 ms" };
		expect(await cli({ attach: killed }).attach(target, { focus: false })).toMatchObject({
			success: false,
			unanswered: true,
		});
	});

	test("the devices a workspace has attached", async () => {
		const answer = json({ ok: true, result: { sessions: [{ deviceUdid: "UDID-1", backend: "ios" }] } });
		expect(await cli({ list: answer }).attachedDevices(workspace)).toEqual({ success: true, data: ["UDID-1"] });
		expect((await cli({ list: { stdout: "oops" } }).attachedDevices(workspace)).success).toBe(false);
	});

	test("a workspace Orca no longer knows has nothing attached", async () => {
		const gone = {
			...json({ ok: false, error: { code: "selector_not_found", message: "selector_not_found" } }),
			code: 1,
		};
		expect(await cli({ list: gone }).attachedDevices(workspace)).toEqual({ success: true, data: [] });
	});

	test("without an orca CLI", async () => {
		const orca = createOrcaCli({ exec: fakeExec({}), env: {}, orca: () => undefined });
		expect(await orca.attach(target, { focus: false })).toMatchObject({
			error: { code: "no-orca" },
			unanswered: false,
		});
	});
});
