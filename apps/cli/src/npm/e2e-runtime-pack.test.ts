import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { bunExec } from "@delacour/warden-core/exec";
import { ok } from "@delacour/warden-types/result";
import { parseRuntime, stageRuntime } from "../e2e/e2e-runtime";

const SCRIPT = resolve(import.meta.dir, "../../scripts/e2e-runtime.ts");
const REPO = resolve(import.meta.dir, "../../../..");

describe("scripts/e2e-runtime.ts (the real packages/e2e)", () => {
	let out: string;
	beforeEach(() => {
		out = mkdtempSync(join(tmpdir(), "warden-e2e-runtime-pack-"));
	});
	afterEach(() => rmSync(out, { recursive: true, force: true }));

	/** In a child process: `Bun.build` inside `bun test` mis-resolves files the test process already loaded. */
	test("writes a blob with index/preload, zod inlined (only bun:test left external) and the version baked in", async () => {
		const blob = join(out, "e2e-runtime.bin");
		const result = await bunExec(["bun", SCRIPT, REPO, blob, "9.8.7"]);
		if (result.exitCode !== 0) throw new Error(result.stderr || result.stdout);
		const parsed = parseRuntime(readFileSync(blob, "utf8"));
		expect(parsed.success).toBe(true);
		if (!parsed.success) return;
		const files = parsed.data;
		expect(Object.keys(files)).toContain("index.mjs");
		expect(Object.keys(files)).toContain("preload.mjs");
		const all = Object.values(files).join("\n");
		expect(all).not.toMatch(/from\s*"zod"/);
		expect(all).toContain("bun:test");
		expect(all).toContain('"9.8.7"');

		// a spec on the bundled copy is recorded under its own file, never the copy's chunk (one failure then blamed every
		// spec of its shard); skipped when collected, so no device is opened
		const staged = await stageRuntime({
			home: join(out, "home"),
			version: "9.8.7",
			keyed: "release",
			load: async () => ok(files),
		});
		if (!staged.success) throw new Error(staged.error);
		const specs = join(realpathSync(out), "app");
		mkdirSync(specs);
		const spec = join(specs, "login.e2e.ts");
		writeFileSync(
			spec,
			'import { test } from "@delacour/warden-e2e";\ntest("android only", { platforms: ["android"] }, () => {});\n'
		);
		const ran = await bunExec([process.execPath, "test", "--preload", staged.data, spec], {
			cwd: specs,
			env: {
				PATH: process.env.PATH ?? "",
				HOME: join(out, "home"),
				WARDEN_HOME: join(out, "home"),
				WARDEN_UDID: "FAKE-UDID-0123456789",
				WARDEN_BUNDLE_ID: "com.acme.app",
				WARDEN_PLATFORM: "ios",
				WARDEN_E2E_OUT: join(out, "results"),
				WARDEN_E2E_SPECS_DIR: specs,
			},
		});
		if (ran.exitCode !== 0) throw new Error(ran.stderr || ran.stdout);
		const rows = readFileSync(join(out, "results", "results.jsonl"), "utf8")
			.trim()
			.split("\n");
		expect(rows.map((row) => JSON.parse(row).file)).toEqual([spec]);
	}, 60_000);
});
