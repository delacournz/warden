import { afterEach, describe, expect, test } from "bun:test";
import { fakeExec, type TestContext, testContext } from "../testing";
import { openBrowser } from "./browser";

let ctx: TestContext | undefined;
afterEach(() => ctx?.cleanup());

function setup(os: NodeJS.Platform, calls: string[][]): TestContext {
	ctx = testContext([], {
		os,
		exec: fakeExec(
			[
				["open", {}],
				["xdg-open", {}],
				["rundll32", {}],
				["cmd", {}],
			],
			calls
		),
	});
	return ctx;
}

describe("openBrowser", () => {
	test("an https link goes to the OS opener", async () => {
		const calls: string[][] = [];
		expect(await openBrowser(setup("darwin", calls), "https://app.test/device?user_code=WXYZ-1234&x=1")).toBe(true);
		expect(await openBrowser(setup("linux", calls), "https://app.test/billing")).toBe(true);
		expect(calls).toEqual([
			["open", "https://app.test/device?user_code=WXYZ-1234&x=1"],
			["xdg-open", "https://app.test/billing"],
		]);
	});

	test("http is opened only for this machine", async () => {
		const calls: string[][] = [];
		const c = setup("darwin", calls);
		expect(await openBrowser(c, "http://127.0.0.1:4310/t0ken/")).toBe(true);
		expect(await openBrowser(c, "http://localhost:3012/device")).toBe(true);
		expect(await openBrowser(c, "http://[::1]:3012/device")).toBe(true);
		expect(await openBrowser(c, "http://app.test/device")).toBe(false);
		expect(await openBrowser(c, "http://127.0.0.1.evil.test/")).toBe(false);
		expect(await openBrowser(c, "http://localhost@evil.test/")).toBe(false);
		expect(calls.map((call) => call[1])).toEqual([
			"http://127.0.0.1:4310/t0ken/",
			"http://localhost:3012/device",
			"http://[::1]:3012/device",
		]);
	});

	test("any other scheme, a path, an option or text that is no URL is not opened", async () => {
		for (const os of ["darwin", "linux", "win32"] as const) {
			const calls: string[][] = [];
			const c = setup(os, calls);
			for (const link of [
				"file:///Applications/Calculator.app",
				"smb://host/share",
				"x-apple.systempreferences:com.apple.preference",
				"javascript:alert(1)",
				"/Applications/Calculator.app",
				"-a",
				"-a Calculator https://app.test/",
				"",
				"https://",
			]) {
				expect(await openBrowser(c, link)).toBe(false);
			}
			expect(calls).toEqual([]);
		}
	});

	test("Windows hands the link to the URL handler as one argument, never to a shell", async () => {
		const calls: string[][] = [];
		expect(await openBrowser(setup("win32", calls), "https://app.test/pay?a=1&calc")).toBe(true);
		expect(calls).toEqual([["rundll32", "url.dll,FileProtocolHandler", "https://app.test/pay?a=1&calc"]]);
	});

	test("an opener that fails answers false", async () => {
		ctx = testContext([], { os: "linux", exec: fakeExec([["xdg-open", { exitCode: 3 }]]) });
		expect(await openBrowser(ctx, "https://app.test/")).toBe(false);
	});
});
