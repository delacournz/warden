import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";

/**
 * Static scans over the CLI's non-test source: the conventions that used to live as prose in AGENTS.md.
 * Every allowlist entry names the file, how many hits it may have, and why; a new hit has to be justified here.
 */
const CLI_ROOT = join(import.meta.dir, "..");
const SRC = join(CLI_ROOT, "src");
const SCRIPTS = join(CLI_ROOT, "scripts");

type Source = { rel: string; text: string; code: string };
type Allow = { file: string; count?: number; reason: string };

function walk(dir: string): string[] {
	const out: string[] = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		if (entry.name === "node_modules" || entry.name === "fixtures" || entry.name === "__snapshots__") continue;
		const path = join(dir, entry.name);
		if (entry.isDirectory()) out.push(...walk(path));
		else if (/\.tsx?$/.test(entry.name)) out.push(path);
	}
	return out;
}

const isTest = (rel: string) => /\.test\.tsx?$|\.testing\.tsx?$/.test(rel);

/** Drop whole-line comments (`//`, `/*`, ` *`) so prose that mentions a banned thing is not a hit. */
function stripComments(text: string): string {
	return text
		.split("\n")
		.map((line) => (/^\s*(\/\/|\/\*|\*)/.test(line) ? "" : line))
		.join("\n");
}

function load(dir: string, keep: (rel: string) => boolean = () => true): Source[] {
	return walk(dir)
		.map((path) => relative(CLI_ROOT, path).split(sep).join("/"))
		.filter((rel) => !isTest(rel) && keep(rel))
		.map((rel) => {
			const text = readFileSync(join(CLI_ROOT, rel), "utf8");
			return { rel, text, code: stripComments(text) };
		});
}

const SRC_FILES = load(SRC);
const SCRIPT_FILES = load(SCRIPTS);

function hits(files: Source[], pattern: RegExp): Map<string, number> {
	const found = new Map<string, number>();
	for (const f of files) {
		const n = [
			...f.code.matchAll(new RegExp(pattern.source, pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`)),
		].length;
		if (n > 0) found.set(f.rel, n);
	}
	return found;
}

/** Fail with `advice` for every hit beyond its allowlist entry, and for allowlist entries that no longer hit. */
function expectOnlyAllowed(found: Map<string, number>, allow: readonly Allow[], advice: string): void {
	const problems: string[] = [];
	for (const [file, n] of found) {
		const entry = allow.find((a) => a.file === file);
		if (!entry) problems.push(`${file}: ${n} hit(s). ${advice}`);
		else if (entry.count !== undefined && n > entry.count)
			problems.push(`${file}: ${n} hit(s), allowlist covers ${entry.count} (${entry.reason}). ${advice}`);
	}
	for (const entry of allow) {
		const n = found.get(entry.file) ?? 0;
		if (entry.count !== undefined ? n < entry.count : n === 0)
			problems.push(
				`${entry.file}: allowlisted (${entry.reason}) but only ${n} hit(s) now. Tighten or drop the entry.`
			);
	}
	expect(problems).toEqual([]);
}

/** `import … from ".../contracts/x.schema"` statements that load the module at run time (not `import type`). */
function valueSchemaImports(code: string): string[] {
	const importRe = /import\s+(type\s+)?([^;]*?)from\s+["']([^"']*\.schema)["']/g;
	const typeOnlyNames = /^\{(\s*type\s+[^,}]+,?)+\s*\}$/;
	const out: string[] = [];
	for (const m of code.matchAll(importRe)) {
		const [, typeKeyword, clause = "", spec = ""] = m;
		if (!/(^|\/)contracts\/[^/]+\.schema$/.test(spec)) continue;
		if (typeKeyword || typeOnlyNames.test(clause.trim())) continue;
		out.push(`import ${clause.trim()} from "${spec}"`);
	}
	return out;
}

describe("conventions", () => {
	test("the schema-import scan sees a value import and passes type imports", () => {
		expect(valueSchemaImports('import { X } from "./contracts/a.schema";')).toHaveLength(1);
		expect(valueSchemaImports('import type { X } from "./contracts/a.schema";')).toEqual([]);
		expect(valueSchemaImports('import { type X, type Y } from "../contracts/a.schema";')).toEqual([]);
	});

	test("no `git rev-parse` spawns: ask ctx.git (GitFactsCache) for the top-level, branch and HEAD", () => {
		const allow: Allow[] = [
			{
				file: "src/update/source-build.ts",
				reason:
					"`rev-parse --short HEAD` stamps a source build's version; runs in a checkout, not a command's hot path",
			},
		];
		expectOnlyAllowed(
			hits([...SRC_FILES, ...SCRIPT_FILES], /["'`]rev-parse["'`]/),
			allow,
			"Read git facts through `ctx.git` (packages/core git-facts) instead of spawning `git rev-parse`."
		);
	});

	test("no default import of chalk: colour comes from `ctx.ui.color`", () => {
		expectOnlyAllowed(
			hits([...SRC_FILES, ...SCRIPT_FILES], /import\s+chalk\b[^;]*from\s+["']chalk["']/),
			[],
			"Use `ctx.ui.color` (honours NO_COLOR / FORCE_COLOR / TTY). Only `Chalk` / `ChalkInstance` may be imported (ui.ts builds the instance)."
		);
	});

	test("status lines go through output.ts, not a hand-coloured ctx.err", () => {
		const allow: Allow[] = [
			{
				file: "src/commands/e2e.ts",
				count: 4,
				reason: "per-line pass/fail report, each line coloured on its own meaning",
			},
			{
				file: "src/commands/app.ts",
				count: 1,
				reason: "bracketed `[warden] warning:` line mirrors a child's log format",
			},
			{
				file: "src/commands/batch.ts",
				count: 1,
				reason: "batch's own per-recipe warn callback, line already prefixed",
			},
			{
				file: "src/agent-ui/output.ts",
				count: 2,
				reason: "`warden ui` renders its UiJson envelope's warnings/errors itself",
			},
			{ file: "src/agent-ui/authoring-command.ts", count: 1, reason: "per-test failure list with a `✗` of its own" },
			{
				file: "src/agent-ui/record-sink.ts",
				count: 1,
				reason: "best-effort recording warning inside a sink with no failure state",
			},
			{ file: "src/commands/dev-host.ts", count: 1, reason: "relays a remote host's wait line verbatim, dim" },
			{ file: "src/hosts/session.ts", count: 1, reason: "relays a remote host's wait line verbatim, dim" },
		];
		expectOnlyAllowed(
			hits(SRC_FILES, /\bctx\.err\(\s*(?:ctx\.ui\.|ui\.)?color\.(?:red|yellow|green|dim)\(/),
			allow,
			"Use `reportError` / `warn` / `success` / `note` from src/output.ts (glyph at a terminal, plain when piped, error recorded for --json)."
		);
	});

	test("human output never goes to stdout decorated: `ctx.out(` takes plain text or data", () => {
		expectOnlyAllowed(
			hits(SRC_FILES, /\bctx\.out\(\s*(?:ctx\.ui\.|ui\.)?(?:color\.|SYMBOLS\b)/),
			[],
			"Piped, --json and agent output is plain. Print status via `warn` / `note` / `success` (stderr), or leave stdout as data."
		);
	});

	test("telemetry never writes stdout", () => {
		const files = SRC_FILES.filter((f) => f.rel.startsWith("src/telemetry/"));
		expect(files.length).toBeGreaterThan(0);
		expectOnlyAllowed(
			hits(files, /\bctx\.out\b|process\.stdout|console\.(?:log|info)\b|Bun\.write\(\s*Bun\.stdout/),
			[],
			"The telemetry notice goes to ctx.err; nothing from telemetry may reach stdout (it would corrupt --json and hook output)."
		);
	});

	test("the npm shim is node-only: no `Bun.`", () => {
		const files = SRC_FILES.filter((f) => /^src\/npm\/shim[^/]*\.ts$/.test(f.rel));
		expect(files.length).toBeGreaterThan(0);
		expectOnlyAllowed(
			hits(files, /\bBun\./),
			[],
			"The shim runs under plain node before any warden binary exists. Use node:fs / node:child_process."
		);
	});

	test("`--compile` only in the source-build module (scripts/build.ts goes through its compileArgs)", () => {
		const allow: Allow[] = [
			{ file: "src/update/source-build.ts", reason: "compileArgs: the one `bun build --compile` argv" },
		];
		expectOnlyAllowed(
			hits([...SRC_FILES, ...SCRIPT_FILES], /["'`]--compile["'`]/),
			allow,
			"Build binaries through `compileArgs` in src/update/source-build.ts so flags (bytecode, defines, embeds) stay in one place."
		);
	});

	test("contracts/*.schema modules are imported as `import type` outside contracts/ (zod stays off the cold start)", () => {
		const bad = SRC_FILES.filter((f) => !f.rel.startsWith("src/contracts/")).flatMap((f) =>
			valueSchemaImports(f.code).map((imp) => `${f.rel}: \`${imp}\``)
		);
		expect(bad).toEqual([]);
	});

	test("`deleteLeases(` has a short list of callers; releaseDevices (device-lease.ts) is the one for a lease's end of life", () => {
		const allow: Allow[] = [
			{ file: "src/device-lease.ts", count: 2, reason: "ensureCallerLease expiry takeover + releaseDevices itself" },
			{ file: "src/reclaim.ts", count: 1, reason: "drops a hold whose device is gone, in the reclaim sweep" },
			{ file: "src/warm-pool.ts", count: 1, reason: "pool hold handed to a claimant" },
			{ file: "src/commands/gc.ts", count: 1, reason: "gc drops stale pool holds" },
			{
				file: "src/commands/dev-host.ts",
				count: 1,
				reason: "dev-host release: host leases, after releaseHostLeases ends them on the remote",
			},
			{
				file: "src/hosts/forward-serve.ts",
				count: 1,
				reason: "forward-serve drops its own port lease when the laptop hangs up",
			},
			{
				file: "src/hosts/tunnel-serve.ts",
				count: 1,
				reason: "tunnel-serve drops its own port lease when the tunnel closes",
			},
			{
				file: "src/hosts/claim.ts",
				count: 1,
				reason: "loseHostLeases: a host lease that ended without a release (host_lost event)",
			},
			{ file: "src/hosts/keepalive.ts", count: 1, reason: "keepalive: stale host leases, after releaseHostLeases" },
		];
		expectOnlyAllowed(
			hits(SRC_FILES, /\bdeleteLeases\(/),
			allow,
			"Releasing a lease must also stop its helper / perf session / sim windows: call `releaseDevices` (src/device-lease.ts). Add an allowlist entry here only with a reason it must bypass that."
		);
	});
});
