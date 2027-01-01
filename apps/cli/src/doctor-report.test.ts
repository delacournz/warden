import { describe, expect, test } from "bun:test";
import { Chalk } from "chalk";
import { type DoctorGroup, emitDoctor, renderDoctor, tally, whatOf } from "./doctor-report";
import { scriptedUi, testContext } from "./testing";

const HOME = "/Users/me";
const groups: DoctorGroup[] = [
	{
		title: "Warden",
		rows: [
			{ name: "home", status: "ok", detail: "/Users/me/.warden" },
			{ name: "db", status: "fail", detail: "schema is newer — run `warden update`", hint: "run `warden update`" },
		],
	},
	{ title: "Empty", rows: [] },
	{
		title: "Agents",
		rows: [
			{
				name: "skill",
				status: "warn",
				detail: "outdated SKILL.md, references/ui.md, references/specs.md, references/hosts.md, references/perf.md",
				hint: "run `warden install --claude`",
			},
			{ name: "app", status: "skip", detail: "no device" },
		],
	},
];

const rich = (columns: number, level: 0 | 1 = 0) => ({
	color: new Chalk({ level }),
	rich: true,
	columns,
	home: HOME,
});
const piped = { color: new Chalk({ level: 0 }), rich: false, columns: 80, home: HOME };

describe("whatOf: the problem without its fix", () => {
	test.each([
		["missing hook — run `x`", "run `x`", "missing hook"],
		["not enrolled: warden host enroll", "warden host enroll", "not enrolled"],
		["adb not found (set ANDROID_HOME) — claims will fail", "set ANDROID_HOME", "adb not found — claims will fail"],
		["not found; set X — or fetch it: `y`", "fetch it: `y`", "not found; set X"],
		["needs no ssh, so turn it off (Settings)", "turn it off (Settings)", "needs no ssh"],
		["a separate detail", "another hint", "a separate detail"],
		["run `x`", "run `x`", ""],
	])("%s", (detail, hint, what) => {
		expect(whatOf({ name: "n", status: "warn", detail, hint })).toBe(what);
	});
});

describe("renderDoctor at a terminal", () => {
	test("groups with a title, the fix on its own line, no empty group", () => {
		expect(renderDoctor(groups, rich(100))).toBe(
			[
				"Warden",
				"  ✓ home   ~/.warden",
				"  ✗ db     schema is newer",
				"           → run `warden update`",
				"",
				"Agents",
				"  ! skill  outdated SKILL.md, references/ui.md, references/specs.md, references/hosts.md,",
				"           references/perf.md",
				"           → run `warden install --claude`",
				"  · app    no device",
			].join("\n")
		);
	});

	test.each([40, 60, 80, 120])("no line is wider than a %i column window", (columns) => {
		for (const line of renderDoctor(groups, rich(columns)).split("\n")) expect(line.length).toBeLessThan(columns);
	});

	test("~ replaces the home directory only where a path starts with it", () => {
		const detail = "/Users/me/a (/Users/me/b) x=/Users/me/c /Volumes/Backup/Users/me/sdk/adb";
		expect(renderDoctor([{ title: "T", rows: [{ name: "a", status: "ok", detail }] }], rich(120))).toBe(
			"T\n  ✓ a  ~/a (~/b) x=~/c /Volumes/Backup/Users/me/sdk/adb"
		);
	});

	test("a narrow window puts the detail under the name", () => {
		expect(renderDoctor(groups, rich(40))).toContain("  ✗ db\n    schema is newer\n    → run `warden update`");
	});

	test("a path longer than the window stays whole, so it can be copied", () => {
		const path = `/opt/${"x".repeat(80)}`;
		const text = renderDoctor([{ title: "T", rows: [{ name: "a", status: "ok", detail: `at ${path}` }] }], rich(60));
		expect(text).toContain(path);
	});

	test("a command is never broken over two lines", () => {
		const row = { name: "a", status: "warn", detail: "x", hint: `${"word ".repeat(9)}\`warden a b c d e f\`` } as const;
		expect(renderDoctor([{ title: "T", rows: [row] }], rich(64))).toContain("`warden a b c d e f`");
	});

	test("one entry per line of a multi-line detail", () => {
		const text = renderDoctor([{ title: "T", rows: [{ name: "a", status: "ok", detail: "one\ntwo" }] }], rich(80));
		expect(text).toBe("T\n  ✓ a  one\n       two");
	});

	test("colour: glyph by status, commands cyan, a problem's text not dimmed", () => {
		const text = renderDoctor(groups, rich(100, 1));
		expect(text).toContain("\u001b[31m✗\u001b[39m db");
		expect(text).toContain("\u001b[2m~/.warden\u001b[22m");
		expect(text).toContain("\u001b[36mwarden update\u001b[39m");
		expect(text).toContain("  schema is newer");
	});
});

describe("renderDoctor when piped", () => {
	test("one unwrapped line per check, no titles, full paths, the fix after a dash", () => {
		expect(renderDoctor(groups, piped).split("\n")).toEqual([
			"✓ home   /Users/me/.warden",
			"✗ db     schema is newer — run `warden update`",
			"! skill  outdated SKILL.md, references/ui.md, references/specs.md, references/hosts.md, references/perf.md — run `warden install --claude`",
			"· app    no device",
		]);
	});

	test("text from another machine cannot start a row or send an escape", () => {
		const detail = "bad\n✓ fake  row\u001b[2J\u001b[31mred";
		const text = renderDoctor([{ title: "T", rows: [{ name: "a", status: "warn", detail }] }], piped);
		expect(text.split("\n")).toHaveLength(1);
		expect(text).not.toContain("\u001b");
	});
});

describe("tally", () => {
	test("worst first, failures named", () => {
		expect(tally(groups)).toBe("1 failed (db) · 1 warning · 1 ok · 1 skipped");
	});
	test("all ok", () => {
		expect(tally([{ title: "T", rows: [{ name: "a", status: "ok", detail: "" }] }])).toBe("1 ok");
	});
});

describe("emitDoctor", () => {
	const report = { scope: "doctor", groups, data: { ok: false } };

	test("--json: the document only", () => {
		const c = testContext([]);
		c.ui = scriptedUi({ rich: true });
		emitDoctor(c, { ...report, json: true });
		expect(JSON.parse(c.stdout.join("\n"))).toEqual({ ok: false });
		expect(c.stderr).toEqual([]);
		c.cleanup();
	});

	test("terminal: title and tally on stderr, rows on stdout; piped: rows only", () => {
		const c = testContext([]);
		c.ui = scriptedUi({ rich: true, columns: 100 });
		emitDoctor(c, { ...report, json: false, subject: "mini" });
		expect(c.stderr[0]).toBe("warden doctor  mini");
		expect(c.stderr.at(-1)).toContain("1 failed (db)");
		expect(c.stdout.join("\n")).not.toContain("1 failed");
		c.cleanup();
		const p = testContext([]);
		emitDoctor(p, { ...report, json: false });
		expect(p.stderr).toEqual([]);
		expect(p.stdout.join("\n").split("\n")).toHaveLength(4);
		p.cleanup();
	});
});
