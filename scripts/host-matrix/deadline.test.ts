import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runWithDeadline } from "./deadline";

const alive = (pid: number): boolean => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

/** A command with a grandchild, as `warden app ensure` has `xcodebuild`: the grandchild's pid lands in `file`. */
const withGrandchild = (file: string, then: string): string[] => [
	"sh",
	"-c",
	`sleep 30 & echo $! > '${file}'; ${then}`,
];

const pidFile = (): string => join(mkdtempSync(join(tmpdir(), "hm-deadline-")), "pid");

async function gone(pid: number): Promise<boolean> {
	for (let i = 0; i < 50 && alive(pid); i++) await Bun.sleep(20);
	return !alive(pid);
}

describe("runWithDeadline", () => {
	test("returns the command's exit code", async () => {
		expect(await runWithDeadline(["sh", "-c", "exit 3"], { ms: 10_000 })).toEqual({ kind: "exited", code: 3 });
	});

	test("a command ended by a signal exits 1", async () => {
		expect(await runWithDeadline(["sh", "-c", "kill -KILL $$"], { ms: 10_000 })).toEqual({ kind: "exited", code: 1 });
	});

	test("past the deadline, kills the grandchildren too", async () => {
		const file = pidFile();
		const outcome = await runWithDeadline(withGrandchild(file, "wait"), { ms: 500, graceMs: 200 });
		expect(outcome).toEqual({ kind: "deadline" });
		expect(await gone(Number(readFileSync(file, "utf8")))).toBe(true);
	});

	test("kills what a failed command left running", async () => {
		const file = pidFile();
		const outcome = await runWithDeadline(withGrandchild(file, "exit 1"), { ms: 10_000, graceMs: 200 });
		expect(outcome).toEqual({ kind: "exited", code: 1 });
		expect(await gone(Number(readFileSync(file, "utf8")))).toBe(true);
	});

	test("a command that cannot start fails", async () => {
		expect(await runWithDeadline(["/nonexistent/hm"], { ms: 1000 })).toEqual({ kind: "exited", code: 127 });
	});

	test("a cancelled run takes the grandchildren with it", async () => {
		const file = pidFile();
		const cli = [process.execPath, join(import.meta.dir, "deadline.ts"), "1", ...withGrandchild(file, "wait")];
		const run = Bun.spawn(cli, { stdout: "ignore", stderr: "ignore" });
		for (let i = 0; i < 250 && !existsSync(file); i++) await Bun.sleep(20);
		await Bun.sleep(50);
		run.kill("SIGINT");
		expect(await run.exited).not.toBe(0);
		expect(await gone(Number(readFileSync(file, "utf8")))).toBe(true);
	});
});
