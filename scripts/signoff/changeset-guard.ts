#!/usr/bin/env bun
/**
 * A diff that changes what `@delacour/warden`
 * ships has to add a changeset, every added changeset names only `@delacour/warden` with a valid bump,
 * and nobody hand-edits a `version` field or a `CHANGELOG.md`.
 *
 * `checkChangesets` is pure; `main` computes its input from git (the merge base with `origin/develop`
 * or `$CHANGESET_BASE`, plus staged, unstaged and untracked work, so an agent sees its own uncommitted
 * changeset). Run it as `bun run changeset:check`; signoff runs it as the `changeset` check.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export type ChangeStatus = "A" | "M" | "D" | "R";
export type ChangedFile = { path: string; status: ChangeStatus };
export type AddedChangeset = { path: string; text: string };

export type ChangesetGuardInput = {
	changed: readonly ChangedFile[];
	addedChangesets: readonly AddedChangeset[];
	/** package.json paths whose `version` field differs from the base. */
	versionBumps: readonly string[];
	branch: string;
};

export type ChangesetGuardResult = { ok: true; reason: string } | { ok: false; problems: string[] };

/** Paths whose contents end up in the `warden` binary or the published spec API. */
export const SHIPPING_GLOBS = [
	"apps/cli/**",
	"packages/e2e/**",
	"packages/core/**",
	"packages/perf/**",
	"packages/warden-api/src/**",
	"packages/warden-api/package.json",
	"packages/types/**",
	"packages/embed/**",
	"skills/warden/**",
] as const;

/** Inside a shipping path, these alone do not ship. */
const NON_SHIPPING_GLOBS = [
	"**/*.test.ts",
	"**/*.test.tsx",
	"**/*.testing.ts",
	"**/fixtures/**",
	"**/__snapshots__/**",
	"packages/warden-api/src/*.generated.ts",
] as const;

const PACKAGE = "@delacour/warden";
const BUMPS = ["patch", "minor", "major"] as const;
const SHIPPING = SHIPPING_GLOBS.map((glob) => new Bun.Glob(glob));
const NON_SHIPPING = NON_SHIPPING_GLOBS.map((glob) => new Bun.Glob(glob));

/** Whether a changed path changes what ships. Markdown ships only as the embedded skill. */
export function isShippingPath(path: string): boolean {
	if (!SHIPPING.some((glob) => glob.match(path))) return false;
	if (NON_SHIPPING.some((glob) => glob.match(path))) return false;
	if (path.endsWith(".md") && !path.startsWith("skills/warden/")) return false;
	return true;
}

/** `.changeset/<slug>.md`, never the folder's README. */
export function isChangesetPath(path: string): boolean {
	return /^\.changeset\/[^/]+\.md$/.test(path) && path !== ".changeset/README.md";
}

/** Problems with one added changeset's frontmatter: only `"@delacour/warden": patch|minor|major`. */
function changesetProblems({ path, text }: AddedChangeset): string[] {
	const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
	if (!match) return [`${path}: no frontmatter. Start it with --- / "${PACKAGE}": patch|minor|major / ---.`];
	const found: string[] = [];
	const problems: string[] = [];
	for (const raw of (match[1] ?? "").split(/\r?\n/)) {
		const line = raw.trim();
		if (line === "") continue;
		const entry = /^["']?([^"':]+)["']?\s*:\s*["']?(\w+)["']?$/.exec(line);
		if (!entry) {
			problems.push(`${path}: cannot read frontmatter line \`${line}\`.`);
			continue;
		}
		const name = entry[1] ?? "";
		const bump = entry[2] ?? "";
		found.push(name);
		if (name !== PACKAGE) {
			problems.push(
				`${path}: names ${name}; only "${PACKAGE}" belongs here (@delacour/warden-e2e follows via \`fixed\`).`
			);
		}
		if (!(BUMPS as readonly string[]).includes(bump)) {
			problems.push(`${path}: bump "${bump}" is not patch, minor or major.`);
		}
	}
	if (!found.includes(PACKAGE)) problems.push(`${path}: frontmatter has no "${PACKAGE}": patch|minor|major line.`);
	return problems;
}

const FIX = `add .changeset/<kebab-slug>.md:\n---\n"${PACKAGE}": minor\n---\n\n- user-facing, present-tense bullet naming the command/flag/env var/error code\n(patch = fix, minor = new command/flag/option/API or changed default, major = removed/renamed).`;

/** Whether a diff that changes shipping code carries a valid changeset and no hand-edited release files. */
export function checkChangesets(input: ChangesetGuardInput): ChangesetGuardResult {
	// CI checks out a detached HEAD, so the branch name alone misses the version PR there. Its shape is the other signal:
	// changesets consumed *and* versions bumped. A feature PR that only deletes or merges a changeset is not one.
	const isVersionPr =
		input.branch.startsWith("changeset-release/") ||
		(input.versionBumps.length > 0 && input.changed.some((file) => file.status === "D" && isChangesetPath(file.path)));
	if (isVersionPr) return { ok: true, reason: "version PR (changesets consumed): release files may change" };

	const problems: string[] = [];
	const shipping = input.changed.filter((file) => isShippingPath(file.path));

	for (const changeset of input.addedChangesets) problems.push(...changesetProblems(changeset));
	for (const path of input.versionBumps) {
		problems.push(`${path}: \`version\` changed by hand. Versions belong to changesets; revert it.`);
	}
	for (const file of input.changed) {
		if (file.path.endsWith("CHANGELOG.md") && file.status !== "D") {
			problems.push(`${file.path}: CHANGELOG.md edited by hand. The release PR writes it; revert it.`);
		}
	}
	if (shipping.length > 0 && input.addedChangesets.length === 0) {
		const sample = shipping
			.slice(0, 3)
			.map((file) => file.path)
			.join(", ");
		problems.push(`${shipping.length} shipping file(s) changed (${sample}) but no changeset was added: ${FIX}`);
	}

	if (problems.length > 0) return { ok: false, problems };
	if (shipping.length === 0) return { ok: true, reason: "no shipping paths changed, no changeset needed" };
	return { ok: true, reason: `${input.addedChangesets.length} changeset(s) cover ${shipping.length} shipping file(s)` };
}

/** The changed files one `git diff --name-status -M` line stands for. */
function parseNameStatusLine(line: string): ChangedFile[] {
	const [code = "", first = "", second] = line.split("\t");
	const kind = code.charAt(0);
	if (kind === "R") {
		return [
			{ path: first, status: "D" },
			{ path: second ?? first, status: "R" },
		];
	}
	if (kind === "C") return [{ path: second ?? first, status: "A" }];
	if (kind === "A" || kind === "M" || kind === "D") return [{ path: first, status: kind }];
	if (kind === "T" || kind === "U") return [{ path: first, status: "M" }];
	return [];
}

/** Parse `git diff --name-status -M` output. A rename counts as the old path deleted and the new one renamed. */
export function parseNameStatus(output: string): ChangedFile[] {
	return output
		.split("\n")
		.filter((line) => line.trim() !== "")
		.flatMap(parseNameStatusLine);
}

type GitResult = { code: number; out: string };

function git(root: string, ...args: string[]): GitResult {
	const child = Bun.spawnSync(["git", ...args], { cwd: root, stdout: "pipe", stderr: "pipe" });
	return { code: child.exitCode, out: child.stdout.toString() };
}

/** `$CHANGESET_BASE`, else the merge base with `origin/develop` (then `develop`). Null when neither resolves. */
function resolveBase(root: string): string | null {
	const env = process.env.CHANGESET_BASE?.trim();
	if (env) return env;
	for (const ref of ["origin/develop", "develop"]) {
		const result = git(root, "merge-base", ref, "HEAD");
		if (result.code === 0 && result.out.trim() !== "") return result.out.trim();
	}
	return null;
}

function versionOf(text: string | null): string | null {
	if (text === null) return null;
	try {
		const parsed: unknown = JSON.parse(text);
		if (typeof parsed === "object" && parsed !== null && "version" in parsed) {
			const version = (parsed as { version: unknown }).version;
			return typeof version === "string" ? version : null;
		}
	} catch {
		return null;
	}
	return null;
}

/**
 * The diff against `base`: committed, staged, unstaged and untracked; with `committed` (the pre-push hook) only what
 * HEAD holds, since that is what is pushed. Null when git cannot diff.
 */
function changedSince(root: string, base: string, committed: boolean): ChangedFile[] | null {
	const diff = committed
		? git(root, "diff", "--name-status", "-M", base, "HEAD")
		: git(root, "diff", "--name-status", "-M", base);
	if (diff.code !== 0) return null;
	const changed = parseNameStatus(diff.out);
	if (committed) return changed;
	const known = new Set(changed.map((file) => file.path));
	for (const path of git(root, "ls-files", "--others", "--exclude-standard").out.split("\n")) {
		if (path !== "" && !known.has(path)) changed.push({ path, status: "A" });
	}
	return changed;
}

/** `path` as HEAD holds it (`committed`), else as the working tree does; null when it is not there. */
function readCurrent(root: string, path: string, committed: boolean): string | null {
	if (committed) {
		const shown = git(root, "show", `HEAD:${path}`);
		return shown.code === 0 ? shown.out : null;
	}
	const abs = join(root, path);
	return existsSync(abs) ? readFileSync(abs, "utf8") : null;
}

function readAddedChangesets(root: string, changed: readonly ChangedFile[], committed: boolean): AddedChangeset[] {
	const added: AddedChangeset[] = [];
	for (const file of changed) {
		if ((file.status !== "A" && file.status !== "R") || !isChangesetPath(file.path)) continue;
		const text = readCurrent(root, file.path, committed);
		if (text !== null) added.push({ path: file.path, text });
	}
	return added;
}

function findVersionBumps(root: string, base: string, changed: readonly ChangedFile[], committed: boolean): string[] {
	const bumps: string[] = [];
	for (const file of changed) {
		if (file.status !== "M" || !/(^|\/)package\.json$/.test(file.path)) continue;
		const before = git(root, "show", `${base}:${file.path}`);
		const after = readCurrent(root, file.path, committed);
		if (before.code !== 0 || after === null) continue;
		if (versionOf(before.out) !== versionOf(after)) bumps.push(file.path);
	}
	return bumps;
}

function main(): number {
	const root = git(process.cwd(), "rev-parse", "--show-toplevel").out.trim();
	if (root === "") {
		console.error("changeset-guard: not inside a git checkout.");
		return 1;
	}
	const base = resolveBase(root);
	if (base === null) {
		console.error(
			"changeset-guard: no base to diff against. Fetch it (`git fetch origin develop`) or set CHANGESET_BASE to a commit."
		);
		return 1;
	}
	const committed = process.argv.includes("--committed");
	const changed = changedSince(root, base, committed);
	if (changed === null) {
		console.error(`changeset-guard: git diff against ${base} failed.`);
		return 1;
	}

	const result = checkChangesets({
		changed,
		addedChangesets: readAddedChangesets(root, changed, committed),
		versionBumps: findVersionBumps(root, base, changed, committed),
		branch: git(root, "rev-parse", "--abbrev-ref", "HEAD").out.trim(),
	});
	if (result.ok) {
		console.log(`changeset-guard: ok. ${result.reason}`);
		return 0;
	}
	console.error(`changeset-guard: ${result.problems.length} problem(s) against ${base.slice(0, 9)}:`);
	for (const problem of result.problems) console.error(`\n- ${problem}`);
	return 1;
}

if (import.meta.main) process.exit(main());
