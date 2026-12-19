import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { INJECT_DYLIB, main } from "./inject";

/**
 * The accessibility events line (`#pragma mark - accessibility events` in WardenInject.m). The notification
 * interposition is iOS-only, so the macOS build exports `warden_inject_a11y_announcement_line` (test hooks) that runs the
 * same politeness decision and line builder the iOS `UIAccessibilityPostNotification` replacement writes with.
 */

let dir: string;
let built = false;
beforeAll(async () => {
	if (process.platform !== "darwin") return;
	dir = mkdtempSync(join(tmpdir(), "warden-inject-a11y-build-"));
	built = (await main(["--macos", dir])) === 0;
}, 120_000);
afterAll(() => {
	if (dir) rmSync(dir, { recursive: true, force: true });
});

type Arg = { text: string; as: "string" | "attributed" | "none"; queue?: unknown };

async function line(arg: Arg): Promise<Record<string, unknown>> {
	const proc = Bun.spawn([join(dir, "harness")], {
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
		env: { ...process.env, DYLD_INSERT_LIBRARIES: join(dir, INJECT_DYLIB) },
	});
	proc.stdin.write(`a11y-line ${JSON.stringify(arg)}\nquit\n`);
	const out = await new Response(proc.stdout).text();
	await proc.exited;
	const reply = JSON.parse(out.split("\n")[0] ?? "") as { error?: string; line?: string };
	if (reply.error || reply.line === undefined) throw new Error(reply.error ?? "no line");
	return JSON.parse(reply.line) as Record<string, unknown>;
}

const run = process.platform === "darwin" ? describe : describe.skip;

run("a11y events: announcement politeness", () => {
	test("an attributed announcement with a truthy queue attribute is polite", async () => {
		expect(built).toBe(true);
		expect(await line({ text: "Saved", as: "attributed", queue: true })).toEqual({
			kind: "announcement",
			at: 1797690000000,
			text: "Saved",
			politeness: "polite",
		});
	});

	test("a falsy queue attribute is assertive", async () => {
		expect((await line({ text: "Saved", as: "attributed", queue: false })).politeness).toBe("assertive");
		expect((await line({ text: "Saved", as: "attributed", queue: 0 })).politeness).toBe("assertive");
	});

	test("an attributed announcement without the attribute is assertive", async () => {
		expect((await line({ text: "Saved", as: "attributed" })).politeness).toBe("assertive");
	});

	test("a plain string is assertive", async () => {
		expect(await line({ text: "Error", as: "string" })).toEqual({
			kind: "announcement",
			at: 1797690000000,
			text: "Error",
			politeness: "assertive",
		});
	});

	test("an empty attributed string is assertive with no text", async () => {
		const l = await line({ text: "", as: "attributed", queue: true });
		expect(l.politeness).toBe("assertive");
		expect(l.text).toBeUndefined();
	});
});
