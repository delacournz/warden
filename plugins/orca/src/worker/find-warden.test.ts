import { describe, expect, test } from "bun:test";
import { type FindWardenDeps, findWarden } from "./find-warden";
import { fakeExec } from "./testing";

const version = { stdout: `{"version":"0.22.0"}` };
const find = (files: string[], answers: Parameters<typeof fakeExec>[0], over: Partial<FindWardenDeps> = {}) =>
	findWarden({
		env: { PATH: "/usr/bin:/p", HOME: "/h", SHELL: "/bin/zsh" },
		isFile: (path) => files.includes(path),
		readFile: () => undefined,
		exec: fakeExec(answers),
		configured: "",
		...over,
	});

describe("findWarden", () => {
	test("the setting wins, and a wrong one is an error rather than a silent fallback", async () => {
		const files = ["/custom/warden", "/p/warden"];
		expect(await find(files, { "/custom/warden": version }, { configured: "/custom/warden" })).toEqual({
			success: true,
			data: { argv: ["/custom/warden"], version: "0.22.0" },
		});
		expect((await find(["/p/warden"], { "/p/warden": version }, { configured: "/custom/warden" })).success).toBe(false);
	});

	test("PATH before the login shell before the install folders", async () => {
		const all = ["/p/warden", "/shell/warden", "/h/.bun/bin/warden"];
		const answers = {
			"command -v warden": { stdout: "welcome banner\n/shell/warden\n" },
			"/warden version": version,
		};
		const argv = async (files: string[], a = answers) => {
			const found = await find(files, a);
			return found.success ? found.data.argv : found.error;
		};
		expect(await argv(all)).toEqual(["/p/warden"]);
		expect(await argv(all.slice(1))).toEqual(["/shell/warden"]);
		expect(await argv(all.slice(2))).toEqual(["/h/.bun/bin/warden"]);
	});

	test("a candidate that does not run is passed over", async () => {
		const found = await find(["/p/warden", "/usr/local/bin/warden"], { "/usr/local/bin/warden": version });
		expect(found).toMatchObject({ data: { argv: ["/usr/local/bin/warden"] } });
	});

	test("the desktop app's record is last, and only when every path in it exists", async () => {
		const readFile = () => `{"cli":["/bun","/repo/cli.ts"]}`;
		const answers = { "/bun /repo/cli.ts version": version };
		expect(await find(["/bun", "/repo/cli.ts"], answers, { readFile })).toMatchObject({
			data: { argv: ["/bun", "/repo/cli.ts"] },
		});
		expect((await find(["/bun"], answers, { readFile })).success).toBe(false);
	});

	test("nothing found", async () => {
		expect((await find([], {})).success).toBe(false);
	});
});
