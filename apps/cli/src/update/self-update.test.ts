import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Exec, ExecOptions } from "@delacour/warden-core/exec";
import { isUpdateVersion } from "../hosts/relay-protocol";
import { type TestContext, testContext } from "../testing";
import type { Fetch } from "./npm-registry";
import { detectSelfInstall, installVersion, newestForChannel, type SelfUpdateDeps } from "./self-update";
import { makeTgz } from "./tar.testing";
import { compareVersions } from "./version";

const R = "https://registry.npmjs.org";
const ctxs: TestContext[] = [];
afterEach(() => {
	for (const c of ctxs.splice(0)) c.cleanup();
});

/** A fake install of warden at `<tmp>/<path>`. */
function installed(path: string): string {
	const c = testContext([]);
	ctxs.push(c);
	const file = join(c.cwd, path);
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, "OLD");
	return file;
}

const BUN = "install/global/node_modules/@delacour/warden-darwin-arm64/bin/warden";
const NPM = "lib/node_modules/@delacour/warden/node_modules/@delacour/warden-darwin-arm64/bin/warden";
const rootOf = (file: string, path: string) => file.slice(0, -(path.length + 1));

describe("newestForChannel", () => {
	const tags = (t: Record<string, string>): Fetch => {
		return async (url) => {
			const version = t[url.slice(url.lastIndexOf("/") + 1)];
			return version ? Response.json({ version }) : new Response("", { status: 404 });
		};
	};

	test("a stable build follows latest only", async () => {
		const got = await newestForChannel(tags({ latest: "0.3.0", alpha: "0.4.0-alpha.1" }), R, "0.2.0");
		expect(got).toEqual({ success: true, data: "0.3.0" });
	});

	test("an alpha build takes the newer of alpha and latest", async () => {
		const now = "0.4.0-alpha.1";
		const next = await newestForChannel(tags({ latest: "0.3.0", alpha: "0.4.0-alpha.2" }), R, now);
		expect(next).toEqual({ success: true, data: "0.4.0-alpha.2" });
		const released = await newestForChannel(tags({ latest: "0.4.0", alpha: "0.4.0-alpha.2" }), R, now);
		expect(released).toEqual({ success: true, data: "0.4.0" });
	});

	test("alphas named by date, as the release workflow does, compare by date and are reported as they are", async () => {
		const now = "0.22.0-alpha.20261228115644";
		const later = "0.22.0-alpha.20261228115645";
		const next = await newestForChannel(tags({ latest: "0.21.0", alpha: later }), R, now);
		expect(next).toEqual({ success: true, data: later });
		expect(compareVersions(later, now)).toBeGreaterThan(0);
		expect(isUpdateVersion(later)).toBe(true);
	});

	test("an alpha lookup that fails is no answer, not an older one", async () => {
		const fetch: Fetch = async (url) =>
			url.endsWith("/alpha") ? new Response("", { status: 503 }) : Response.json({ version: "0.3.0" });
		expect((await newestForChannel(fetch, R, "0.4.0-alpha.1")).success).toBe(false);
	});

	test("an alpha build whose tag is gone falls back to latest", async () => {
		const got = await newestForChannel(tags({ latest: "0.4.0" }), R, "0.4.0-alpha.1");
		expect(got).toEqual({ success: true, data: "0.4.0" });
	});

	test("a tag that is not a version is an error, never passed on to an install", async () => {
		expect((await newestForChannel(tags({ latest: "--registry=x" }), R, "0.2.0")).success).toBe(false);
	});
});

describe("detectSelfInstall", () => {
	test("bun and npm globals name the prefix they live in", () => {
		const bun = installed(BUN);
		expect(detectSelfInstall({ execPath: bun, channel: "release" })).toEqual({ kind: "bun", root: rootOf(bun, BUN) });
		const npm = installed(NPM);
		expect(detectSelfInstall({ execPath: npm, channel: "release" })).toEqual({
			kind: "npm",
			prefix: rootOf(npm, NPM),
		});
	});

	test("a release binary on its own is swapped in place", () => {
		expect(detectSelfInstall({ execPath: installed("bin/warden"), channel: "release" })).toEqual({ kind: "binary" });
	});

	test("pnpm, npx, project and source builds are not updated", () => {
		const unsupported = { kind: "unsupported" as const, reason: "install-kind" as const };
		for (const path of [
			"Library/pnpm/global/5/node_modules/@delacour/warden-darwin-arm64/bin/warden",
			".npm/_npx/ab/node_modules/@delacour/warden-darwin-arm64/bin/warden",
			"app/node_modules/@delacour/warden-darwin-arm64/bin/warden",
		]) {
			expect(detectSelfInstall({ execPath: installed(path), channel: "release" })).toEqual(unsupported);
		}
		expect(detectSelfInstall({ execPath: installed("bin/warden"), channel: "local" })).toEqual(unsupported);
		expect(detectSelfInstall({ execPath: installed("bin/warden"), channel: "dev" })).toEqual(unsupported);
	});

	test("a directory this user cannot write to says so", () => {
		const file = installed("bin/warden");
		chmodSync(dirname(file), 0o555);
		const got = detectSelfInstall({ execPath: file, channel: "release" });
		chmodSync(dirname(file), 0o755);
		expect(got).toEqual({ kind: "unsupported", reason: "not-writable" });
	});
});

type Call = { cmd: readonly string[]; opts: ExecOptions | undefined };
type Rig = { preflight?: number; corrupt?: boolean; manager?: "ok" | "fails" | "wrong-bytes" };

/** A registry serving 0.3.0, and an exec that acts as the new binary and the package managers. */
function rig(execPath: string, o: Rig = {}) {
	const calls: Call[] = [];
	const tgz = makeTgz([{ name: "package/bin/warden", content: "NEW" }]);
	const integrity = `sha512-${createHash("sha512").update(tgz).digest("base64")}`;
	const tarball = `${R}/x.tgz`;
	const fetch: Fetch = async (url) => {
		if (url === `${R}/@delacour/warden-darwin-arm64/0.3.0`) return Response.json({ dist: { tarball, integrity } });
		if (url === tarball) return new Response(o.corrupt ? new Uint8Array([1]) : tgz);
		return new Response("", { status: 404 });
	};
	const exec: Exec = async (cmd, opts) => {
		calls.push({ cmd, opts });
		if (cmd.includes("--preflight")) return { exitCode: o.preflight ?? 0, stdout: "", stderr: "" };
		if (cmd[1] === "version") return { exitCode: 0, stdout: '{"version":"0.3.0"}', stderr: "" };
		if (cmd.includes("-g")) {
			if (o.manager === "fails") return { exitCode: 1, stdout: "", stderr: "EACCES" };
			writeFileSync(execPath, o.manager === "wrong-bytes" ? "OTHER" : "NEW");
		}
		return { exitCode: 0, stdout: "", stderr: "" };
	};
	const deps: SelfUpdateDeps = {
		exec,
		fetch,
		env: { PATH: "/usr/bin", WARDEN_HOME: dirname(execPath) },
		execPath,
		platform: "darwin",
		arch: "arm64",
	};
	return { deps, calls, managerCalls: () => calls.filter((c) => c.cmd.includes("-g")) };
}

const PIN = "@delacour/warden@0.3.0";

describe("installVersion", () => {
	test("a binary: preflighted, then swapped in place", async () => {
		const file = installed("bin/warden");
		const { deps, calls } = rig(file);
		expect((await installVersion(deps, { kind: "binary" }, "0.3.0")).success).toBe(true);
		expect(readFileSync(file, "utf8")).toBe("NEW");
		expect(calls[0]?.cmd.slice(1).join(" ")).toBe("host uplink --preflight");
	});

	test("bun: the exact version, into the root this warden runs from", async () => {
		const file = installed(BUN);
		const root = rootOf(file, BUN);
		const { deps, managerCalls } = rig(file);
		expect((await installVersion(deps, { kind: "bun", root }, "0.3.0")).success).toBe(true);
		const [call] = managerCalls();
		expect(call?.cmd).toEqual(["bun", "add", "-g", "--ignore-scripts", `--registry=${R}`, PIN]);
		expect(call?.opts?.env?.BUN_INSTALL).toBe(root);
	});

	test("npm: the prefix this warden runs from, not the npm on PATH's own (nvm)", async () => {
		const file = installed(NPM);
		const prefix = rootOf(file, NPM);
		const npm = join(prefix, "bin", "npm");
		mkdirSync(dirname(npm));
		writeFileSync(npm, "");
		const { deps, managerCalls } = rig(file);
		expect((await installVersion(deps, { kind: "npm", prefix }, "0.3.0")).success).toBe(true);
		const [call] = managerCalls();
		const flags = ["install", "-g", "--ignore-scripts", "--prefix", prefix, `--registry=${R}`];
		expect(call?.cmd).toEqual([npm, ...flags, PIN]);
		// npm is a node script: its own node must come first
		expect(call?.opts?.env?.PATH).toBe(`${dirname(npm)}:/usr/bin`);
	});

	test("a failed preflight changes nothing", async () => {
		const file = installed(BUN);
		const { deps, managerCalls } = rig(file, { preflight: 1 });
		const got = await installVersion(deps, { kind: "bun", root: "/r" }, "0.3.0");
		expect(got).toMatchObject({ success: false, error: { reason: "preflight" } });
		expect(managerCalls()).toEqual([]);
		expect(readFileSync(file, "utf8")).toBe("OLD");
	});

	test("a tarball that does not match its integrity changes nothing", async () => {
		const file = installed("bin/warden");
		const got = await installVersion(rig(file, { corrupt: true }).deps, { kind: "binary" }, "0.3.0");
		expect(got).toMatchObject({ success: false, error: { reason: "integrity" } });
		expect(readFileSync(file, "utf8")).toBe("OLD");
	});

	test("a package manager that fails, or leaves other bytes than the checked ones, is a failed install", async () => {
		for (const manager of ["fails", "wrong-bytes"] as const) {
			const got = await installVersion(rig(installed(BUN), { manager }).deps, { kind: "bun", root: "/r" }, "0.3.0");
			expect(got).toMatchObject({ success: false, error: { reason: "install" } });
		}
	});

	test("a registry that does not answer", async () => {
		const { deps } = rig(installed("bin/warden"));
		const fetch: Fetch = () => Promise.reject(new Error("offline"));
		const got = await installVersion({ ...deps, fetch }, { kind: "binary" }, "0.3.0");
		expect(got).toMatchObject({ success: false, error: { reason: "registry-unreachable" } });
	});

	test("the downloaded copy is removed", async () => {
		const { deps, calls } = rig(installed("bin/warden"));
		await installVersion(deps, { kind: "binary" }, "0.3.0");
		const staged = calls[0]?.cmd[0] ?? "";
		expect(staged).not.toBe("");
		expect(existsSync(dirname(staged))).toBe(false);
	});
});
