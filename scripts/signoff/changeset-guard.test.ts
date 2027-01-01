import { describe, expect, test } from "bun:test";
import { type ChangesetGuardInput, checkChangesets, parseNameStatus } from "./changeset-guard";

const GOOD = `---\n"@delacour/warden": minor\n---\n\n- adds a thing\n`;

function input(overrides: Partial<ChangesetGuardInput> = {}): ChangesetGuardInput {
	return { changed: [], addedChangesets: [], versionBumps: [], branch: "feat/x", ...overrides };
}

function problems(result: ReturnType<typeof checkChangesets>): string[] {
	return result.ok ? [] : result.problems;
}

describe("checkChangesets", () => {
	test("no shipping change is ok", () => {
		const result = checkChangesets(input({ changed: [{ path: "apps/docs/src/a.ts", status: "M" }] }));
		expect(result.ok).toBe(true);
	});

	test("a shipping change without a changeset fails and says how to fix it", () => {
		const result = checkChangesets(input({ changed: [{ path: "apps/cli/src/cli.ts", status: "M" }] }));
		expect(result.ok).toBe(false);
		expect(problems(result).join("\n")).toContain('"@delacour/warden"');
	});

	test("the API client's dependencies ship (they are bundled), its contract and scripts don't", () => {
		const changed = (path: string) => checkChangesets(input({ changed: [{ path, status: "M" }] })).ok;
		expect(changed("packages/warden-api/package.json")).toBe(false);
		expect(changed("packages/warden-api/openapi/warden-cli.openapi.json")).toBe(true);
		expect(changed("packages/warden-api/scripts/pull.ts")).toBe(true);
	});

	test("a shipping change with a valid changeset is ok", () => {
		const result = checkChangesets(
			input({
				changed: [
					{ path: "packages/core/src/store.ts", status: "M" },
					{ path: ".changeset/a-thing.md", status: "A" },
				],
				addedChangesets: [{ path: ".changeset/a-thing.md", text: GOOD }],
			})
		);
		expect(result.ok).toBe(true);
	});

	test("test, fixture, snapshot and markdown-only changes in shipping packages are ok", () => {
		const result = checkChangesets(
			input({
				changed: [
					{ path: "apps/cli/src/cli.test.ts", status: "M" },
					{ path: "packages/e2e/src/x.testing.ts", status: "A" },
					{ path: "packages/core/src/fixtures/a.json", status: "A" },
					{ path: "packages/e2e/src/__snapshots__/a.snap", status: "M" },
					{ path: "packages/e2e/AGENTS.md", status: "M" },
				],
			})
		);
		expect(result.ok).toBe(true);
	});

	test("skills/warden markdown ships", () => {
		const result = checkChangesets(input({ changed: [{ path: "skills/warden/SKILL.md", status: "M" }] }));
		expect(result.ok).toBe(false);
	});

	test("a changeset naming @delacour/warden-e2e fails", () => {
		const text = `---\n"@delacour/warden": patch\n"@delacour/warden-e2e": patch\n---\n\n- x\n`;
		const result = checkChangesets(
			input({
				changed: [{ path: ".changeset/a.md", status: "A" }],
				addedChangesets: [{ path: ".changeset/a.md", text }],
			})
		);
		expect(result.ok).toBe(false);
		expect(problems(result).join("\n")).toContain("@delacour/warden-e2e");
	});

	test("a bad bump word fails", () => {
		const text = `---\n"@delacour/warden": huge\n---\n\n- x\n`;
		const result = checkChangesets(
			input({
				changed: [{ path: ".changeset/a.md", status: "A" }],
				addedChangesets: [{ path: ".changeset/a.md", text }],
			})
		);
		expect(result.ok).toBe(false);
		expect(problems(result).join("\n")).toContain("huge");
	});

	test("a changeset without frontmatter or with no package line fails", () => {
		for (const text of ["- just a body\n", "---\n---\n\n- x\n"]) {
			const result = checkChangesets(
				input({
					changed: [{ path: ".changeset/a.md", status: "A" }],
					addedChangesets: [{ path: ".changeset/a.md", text }],
				})
			);
			expect(result.ok).toBe(false);
		}
	});

	test("a hand-edited version field fails", () => {
		const result = checkChangesets(
			input({ changed: [{ path: "apps/cli/package.json", status: "M" }], versionBumps: ["apps/cli/package.json"] })
		);
		expect(result.ok).toBe(false);
		expect(problems(result).join("\n")).toContain("apps/cli/package.json");
	});

	test("a hand-edited CHANGELOG.md fails", () => {
		const result = checkChangesets(input({ changed: [{ path: "apps/cli/CHANGELOG.md", status: "M" }] }));
		expect(result.ok).toBe(false);
	});

	test("the version PR (deleted changesets) may bump versions and edit changelogs", () => {
		const result = checkChangesets(
			input({
				changed: [
					{ path: ".changeset/a.md", status: "D" },
					{ path: "apps/cli/package.json", status: "M" },
					{ path: "apps/cli/CHANGELOG.md", status: "M" },
					{ path: "apps/cli/src/cli.ts", status: "M" },
				],
				versionBumps: ["apps/cli/package.json"],
			})
		);
		expect(result.ok).toBe(true);
	});

	test("deleting a changeset without a version bump is not the version PR: the guard still runs", () => {
		const result = checkChangesets(
			input({
				changed: [
					{ path: ".changeset/a.md", status: "D" },
					{ path: "apps/cli/CHANGELOG.md", status: "M" },
					{ path: "apps/cli/src/cli.ts", status: "M" },
				],
			})
		);
		expect(result.ok).toBe(false);
		expect(problems(result).join("\n")).toContain("CHANGELOG.md edited by hand");
	});

	test("a changeset-release/ branch is the version PR", () => {
		const result = checkChangesets(
			input({
				branch: "changeset-release/develop",
				changed: [{ path: "apps/cli/CHANGELOG.md", status: "M" }],
			})
		);
		expect(result.ok).toBe(true);
	});
});

describe("parseNameStatus", () => {
	test("reads adds, modifies, deletes and renames (old path counts as deleted)", () => {
		expect(parseNameStatus("A\ta.ts\nM\tb.ts\nD\tc.ts\nR090\told.ts\tnew.ts\n")).toEqual([
			{ path: "a.ts", status: "A" },
			{ path: "b.ts", status: "M" },
			{ path: "c.ts", status: "D" },
			{ path: "old.ts", status: "D" },
			{ path: "new.ts", status: "R" },
		]);
	});
});
